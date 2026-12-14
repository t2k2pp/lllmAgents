import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, type Config } from "../../src/config/types.js";
import { LLMLogger } from "../../src/agent/llm-logger.js";
import {
  overlapsVerifyCommand,
  runHeadlessAsk,
  runHeadlessExec,
  runHeadlessStatus,
} from "../../src/headless/runner.js";
import { SerialExecutionQueue } from "../../src/headless/serial-queue.js";
import type { ChatChunk, ChatParams, ChatWithToolsParams, LLMProvider } from "../../src/providers/base-provider.js";
import { nonTTYReader } from "../../src/utils/non-tty-reader.js";
import { safeResolvePath } from "../../src/utils/platform.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localllm-runner-"));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(): Config {
  const cfg = getDefaultConfig();
  cfg.mainLLM = {
    providerType: "ollama",
    baseUrl: "http://127.0.0.1:11434",
    model: "qwen3.5:27b",
    contextWindow: 131072,
  };
  return cfg;
}

function makeDeps(provider: LLMProvider, queue = new SerialExecutionQueue()) {
  const cfg = makeConfig();
  return {
    queue,
    runtimeDeps: {
      configExists: () => true,
      loadConfig: () => cfg,
      reconcileSlotsFromConfig: () => {},
      createProvider: () => provider,
      listEntries: () => [],
      getSlots: () => ({ main: "" }),
    },
  };
}

function makeMockProvider(handlers: {
  chat?: (params: ChatParams) => AsyncGenerator<ChatChunk>;
  chatWithTools?: (params: ChatWithToolsParams) => AsyncGenerator<ChatChunk>;
  testConnection?: () => Promise<boolean>;
}): LLMProvider {
  return {
    providerType: "ollama",
    testConnection: handlers.testConnection ?? (async () => true),
    listModels: async () => [],
    getModelInfo: async () => ({ name: "qwen3.5:27b", contextLength: 131072 }),
    chat:
      handlers.chat ??
      async function* () {
        yield { type: "done" };
      },
    chatWithTools:
      handlers.chatWithTools ??
      async function* () {
        yield { type: "done" };
      },
    supportsVision: async () => false,
    chatWithVision: async function* () {
      yield { type: "done" };
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("headless runner", () => {
  it("runHeadlessAsk: 正常応答・usage・disableThinking を返し、空入力は INVALID_ARGUMENT にする", async () => {
    let seenDisableThinking: boolean | undefined;
    const provider = makeMockProvider({
      chat: async function* (params) {
        seenDisableThinking = params.disableThinking;
        yield { type: "text", text: "Hello " };
        yield { type: "text", text: "World" };
        yield { type: "done", usage: { promptTokens: 12, completionTokens: 4, cachedTokens: 8 } };
      },
    });

    const emptyRes = await runHeadlessAsk({ prompt: "   " }, makeDeps(provider));
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.error?.code).toBe("INVALID_ARGUMENT");

    const okRes = await runHeadlessAsk(
      { prompt: "Say hello", system: "Be concise", disableThinking: true },
      makeDeps(provider),
    );
    expect(okRes.ok).toBe(true);
    expect(okRes.answer).toBe("Hello World");
    expect(okRes.model).toBe("qwen3.5:27b");
    expect(okRes.provider).toBe("ollama");
    expect(okRes.usage).toEqual({ promptTokens: 12, completionTokens: 4, cachedTokens: 8 });
    expect(seenDisableThinking).toBe(true);
  });

  it("runHeadlessAsk: レート制限エラー時は自動リトライせず RATE_LIMITED で即失敗する", async () => {
    const chatSpy = vi.fn(async function* (): AsyncGenerator<ChatChunk> {
      yield { type: "error", error: "HTTP 429: Too Many Requests" };
    });
    const provider = makeMockProvider({ chat: chatSpy });

    const res = await runHeadlessAsk({ prompt: "hello" }, makeDeps(provider));
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("RATE_LIMITED");
    expect(chatSpy).toHaveBeenCalledTimes(1);
  });

  it("runHeadlessAsk: タイムアウト時は TIMEOUT エラーを返す", async () => {
    const provider = makeMockProvider({
      chat: async function* (params) {
        await new Promise<void>((_, reject) => {
          params.signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
        yield { type: "done" };
      },
    });

    const res = await runHeadlessAsk({ prompt: "slow", timeoutMs: 30 }, makeDeps(provider));
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("TIMEOUT");
  });

  it("runHeadlessExec: read-only では検索/読取ツールのみを公開し、書き込み要求や allowBash を拒否する", async () => {
    const workDir = makeTempDir();
    fs.writeFileSync(path.join(workDir, "note.txt"), "alpha\n", "utf-8");

    const badCombo = await runHeadlessExec({ task: "inspect", mode: "read-only", allowBash: true, cwd: workDir });
    expect(badCombo.ok).toBe(false);
    expect(badCombo.error?.code).toBe("INVALID_ARGUMENT");

    let exposedToolNames: string[] = [];
    let turn = 0;
    const provider = makeMockProvider({
      chatWithTools: async function* (params) {
        turn++;
        if (turn === 1) {
          exposedToolNames = params.tools.map((t) => t.function.name);
          yield {
            type: "tool_call",
            toolCall: {
              id: "tc-1",
              type: "function",
              function: { name: "file_write", arguments: JSON.stringify({ file_path: "x.txt", content: "bad" }) },
            },
          };
          yield { type: "done" };
          return;
        }
        yield { type: "text", text: "Read-only respected." };
        yield { type: "done" };
      },
    });

    const res = await runHeadlessExec({ task: "read note", mode: "read-only", cwd: workDir }, makeDeps(provider));
    expect(res.ok).toBe(true);
    expect(exposedToolNames.sort()).toEqual(["file_read", "glob", "grep"]);
    expect(res.toolCalls).toEqual([{ name: "file_write", success: false, error: "Unknown tool: file_write" }]);
    expect(fs.existsSync(path.join(workDir, "x.txt"))).toBe(false);
  });

  it("runHeadlessExec: edit モードでワークスペース内にファイルを作成し、期待出力 validation を通過する", async () => {
    const workDir = makeTempDir();
    const readLineSpy = vi.spyOn(nonTTYReader, "readLine");
    let turn = 0;
    const provider = makeMockProvider({
      chatWithTools: async function* () {
        turn++;
        if (turn === 1) {
          yield {
            type: "tool_call",
            toolCall: {
              id: "tc-write",
              type: "function",
              function: {
                name: "file_write",
                arguments: JSON.stringify({ file_path: "hello.ts", content: "export const greeting = 'hi';\n" }),
              },
            },
          };
          yield { type: "done", usage: { promptTokens: 20, completionTokens: 10 } };
          return;
        }
        yield { type: "text", text: "CREATED hello.ts" };
        yield { type: "done", usage: { promptTokens: 30, completionTokens: 5 } };
      },
    });

    const res = await runHeadlessExec(
      {
        task: "Create hello.ts",
        mode: "edit",
        cwd: workDir,
        expected: {
          expectedFilePath: "hello.ts",
          expectedFileContains: "export const greeting",
          expectedResponseContains: "CREATED",
          expectedMinBytes: 10,
        },
      },
      makeDeps(provider),
    );

    expect(res.ok).toBe(true);
    expect(res.turns).toBe(2);
    expect(res.changedFiles).toEqual([safeResolvePath(path.join(workDir, "hello.ts"))]);
    expect(res.validation).toEqual({ checked: true, passed: true, reasons: [] });
    expect(res.usage).toEqual({ promptTokens: 50, completionTokens: 15 });
    expect(fs.readFileSync(path.join(workDir, "hello.ts"), "utf-8")).toContain("export const greeting");
    expect(readLineSpy).not.toHaveBeenCalled();
  });

  it("runHeadlessExec: サンドボックス外のパス書き込みを非対話で拒否し、期待出力失敗時は VALIDATION_FAILED を返す", async () => {
    const workDir = makeTempDir();
    const outsideDir = makeTempDir();
    const outsideTarget = path.join(outsideDir, "secret.txt");
    const readLineSpy = vi.spyOn(nonTTYReader, "readLine");

    let turn = 0;
    const provider = makeMockProvider({
      chatWithTools: async function* () {
        turn++;
        if (turn === 1) {
          yield {
            type: "tool_call",
            toolCall: {
              id: "tc-out",
              type: "function",
              function: {
                name: "file_write",
                arguments: JSON.stringify({ file_path: outsideTarget, content: "pwned" }),
              },
            },
          };
          yield { type: "done" };
          return;
        }
        yield { type: "text", text: "Blocked outside write." };
        yield { type: "done" };
      },
    });

    const res = await runHeadlessExec(
      {
        task: "Try writing outside",
        mode: "edit",
        cwd: workDir,
        expected: { expectedFilePath: "must-exist.txt" },
      },
      makeDeps(provider),
    );

    expect(res.ok).toBe(false);
    expect(res.toolCalls[0]?.success).toBe(false);
    expect(res.toolCalls[0]?.error).toContain("サンドボックス外");
    expect(res.error?.code).toBe("VALIDATION_FAILED");
    expect(fs.existsSync(outsideTarget)).toBe(false);
    expect(readLineSpy).not.toHaveBeenCalled();
  });

  it("runHeadlessExec: maxTurns 到達時は同じ tools で toolChoice none の最終報告を 1 回求め、 MAX_TURNS_REACHED を返す", async () => {
    const workDir = makeTempDir();
    const seen: ChatWithToolsParams[] = [];
    const provider = makeMockProvider({
      chatWithTools: async function* (params) {
        seen.push({ ...params, messages: [...params.messages] });
        if (params.toolChoice === "none") {
          yield { type: "text", text: "済: なし / 残り: 全部" };
          yield { type: "done" };
          return;
        }
        yield {
          type: "tool_call",
          toolCall: {
            id: `tc-loop-${seen.length}`,
            type: "function",
            function: { name: "glob", arguments: JSON.stringify({ pattern: "*" }) },
          },
        };
        yield { type: "done" };
      },
    });

    const res = await runHeadlessExec(
      { task: "loop forever", mode: "read-only", cwd: workDir, maxTurns: 2 },
      { ...makeDeps(provider), sessionStoreDir: makeTempDir() },
    );
    expect(res.ok).toBe(false);
    expect(res.turns).toBe(2);
    expect(res.error?.code).toBe("MAX_TURNS_REACHED");
    expect(res.error?.recovery).toContain(`--resume ${res.sessionId}`);
    expect(res.answer).toBe("済: なし / 残り: 全部");
    expect(seen).toHaveLength(3);
    const report = seen[2] as ChatWithToolsParams;
    expect(report.toolChoice).toBe("none");
    // 前方一致: 報告の依頼は前回の送信の末尾に足すだけ、 tools も同じ定義
    expect(report.tools).toEqual(seen[1]?.tools);
    expect(report.messages.slice(0, seen[1]?.messages.length)).toEqual(seen[1]?.messages);
    expect(String(report.messages.at(-1)?.content)).toContain("ターン上限 (2)");
  });

  it("runHeadlessExec: worktree モードは作成・finalize・diff 収集を行い、作成失敗時に shared へフォールバックしない", async () => {
    const workDir = makeTempDir();
    const wtDir = makeTempDir();
    const provider = makeMockProvider({
      chatWithTools: async function* () {
        yield { type: "text", text: "worktree done" };
        yield { type: "done" };
      },
    });

    const finalizeSpy = vi.fn(() => ({
      workspaceId: "ws123",
      worktreePath: wtDir,
      baseCommit: "abc1234",
      workspaceState: "changed",
      changedFiles: ["src/demo.ts"],
    }));

    const depsOk = {
      ...makeDeps(provider),
      createWorktreeManager: () => ({
        create: () => ({
          mode: "worktree" as const,
          root: wtDir,
          mainCheckoutRoot: workDir,
          workspaceId: "ws123",
          baseCommit: "abc1234",
        }),
        finalize: finalizeSpy,
        diff: () => ({ text: "diff --git a/src/demo.ts b/src/demo.ts", changedFiles: ["src/demo.ts"] }),
      }),
    };

    const resOk = await runHeadlessExec({ task: "worktree task", mode: "worktree", cwd: workDir }, depsOk);
    expect(resOk.ok).toBe(true);
    expect(finalizeSpy).toHaveBeenCalledOnce();
    expect(resOk.worktree?.workspaceId).toBe("ws123");
    expect(resOk.worktree?.diff).toContain("diff --git");
    expect(resOk.changedFiles).toEqual(["src/demo.ts"]);

    const chatSpy = vi.fn();
    const depsFail = {
      ...makeDeps(makeMockProvider({ chatWithTools: chatSpy })),
      createWorktreeManager: () => {
        throw new Error("main checkout is dirty");
      },
    };
    const resFail = await runHeadlessExec({ task: "worktree fail", mode: "worktree", cwd: workDir }, depsFail);
    expect(resFail.ok).toBe(false);
    expect(resFail.error?.code).toBe("EXECUTION_ERROR");
    expect(resFail.error?.message).toContain("dirty");
    expect(chatSpy).not.toHaveBeenCalled();
  });

  it("同一キュー上の複数実行が必ず直列化される", async () => {
    const queue = new SerialExecutionQueue();
    let inFlight = 0;
    let maxInFlight = 0;

    const provider = makeMockProvider({
      chat: async function* () {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight--;
        yield { type: "text", text: "ok" };
        yield { type: "done" };
      },
    });

    const [a, b] = await Promise.all([
      runHeadlessAsk({ prompt: "q1" }, makeDeps(provider, queue)),
      runHeadlessAsk({ prompt: "q2" }, makeDeps(provider, queue)),
    ]);

    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(maxInFlight).toBe(1);

    const status = await runHeadlessStatus({ probe: false }, makeDeps(provider, queue));
    expect(status.ok).toBe(true);
    expect(status.queue).toEqual({ running: false, pending: 0 });
  });
});

describe("headless runner のセッションログ", () => {
  function readLog(file: string): Record<string, unknown>[] {
    return fs
      .readFileSync(file, "utf-8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  function loggerDeps(provider: LLMProvider, logsDir: string, files: string[]) {
    return {
      ...makeDeps(provider),
      createLogger: () => {
        const logger = new LLMLogger("headless", `s${files.length}`, { logsDir });
        files.push(logger.getFilePath());
        return logger;
      },
    };
  }

  it("ask は依頼・応答・結末を surface と作業フォルダつきで残す", async () => {
    const logsDir = makeTempDir();
    const files: string[] = [];
    const provider = makeMockProvider({
      chat: async function* () {
        yield { type: "text", text: "pong" };
        yield { type: "done", usage: { promptTokens: 7, completionTokens: 2 } };
      },
    });
    const res = await runHeadlessAsk({ prompt: "ping", surface: "mcp" }, loggerDeps(provider, logsDir, files));
    expect(res.ok).toBe(true);
    const entries = readLog(files[0] ?? "");
    expect(entries.map((e) => e.type)).toEqual(["request", "response", "run_result"]);
    expect(entries[0]).toMatchObject({ surface: "mcp", cwd: process.cwd(), model: "qwen3.5:27b" });
    expect(JSON.stringify(entries[0]?.messages)).toContain("ping");
    expect(entries[1]).toMatchObject({ text: "pong", tokensIn: 7, tokensOut: 2 });
    expect(entries[2]).toMatchObject({ command: "ask", ok: true, answer: "pong" });
  });

  it("exec はツール往復と変更ファイルを残し、失敗でも結末を残す", async () => {
    const workDir = makeTempDir();
    const logsDir = makeTempDir();
    const files: string[] = [];
    let turn = 0;
    const provider = makeMockProvider({
      chatWithTools: async function* () {
        turn++;
        if (turn === 1) {
          yield {
            type: "tool_call",
            toolCall: {
              id: "tc-w",
              type: "function",
              function: { name: "file_write", arguments: JSON.stringify({ file_path: "a.txt", content: "x" }) },
            },
          };
          yield { type: "done" };
          return;
        }
        yield { type: "text", text: "done" };
        yield { type: "done" };
      },
    });
    const ok = await runHeadlessExec(
      { task: "write a.txt", mode: "edit", cwd: workDir },
      loggerDeps(provider, logsDir, files),
    );
    expect(ok.ok).toBe(true);
    const entries = readLog(files[0] ?? "");
    expect(entries.map((e) => e.type)).toEqual([
      "request",
      "response",
      "tool_result",
      "request",
      "response",
      "run_result",
    ]);
    expect(entries.every((e) => e.surface === "headless" && e.cwd === path.resolve(workDir))).toBe(true);
    expect(entries[2]).toMatchObject({ toolName: "file_write", success: true });
    expect(entries[5]).toMatchObject({ command: "exec", ok: true, mode: "edit", turns: 2 });

    const bad = await runHeadlessExec(
      { task: "inspect", mode: "read-only", allowBash: true, cwd: workDir },
      loggerDeps(provider, logsDir, files),
    );
    expect(bad.ok).toBe(false);
    const badEntries = readLog(files[1] ?? "");
    expect(badEntries.map((e) => e.type)).toEqual(["request", "run_result"]);
    expect(badEntries[1]).toMatchObject({ ok: false, errorCode: "INVALID_ARGUMENT" });
  });

  it("createLogger を渡さなければ ~/.localllm/logs/sessions に headless のログを書く", async () => {
    const provider = makeMockProvider({
      chat: async function* () {
        yield { type: "text", text: "ok" };
        yield { type: "done" };
      },
    });
    const sessionsDir = path.join(os.homedir(), ".localllm", "logs", "sessions");
    const before = new Set(fs.existsSync(sessionsDir) ? fs.readdirSync(sessionsDir) : []);
    await runHeadlessAsk({ prompt: "default logger" }, makeDeps(provider));
    const created = fs.readdirSync(sessionsDir).filter((f) => !before.has(f));
    expect(created).toHaveLength(1);
    expect(created[0]).toMatch(/_headless\.jsonl$/);
  });
});

// docs/headless-worker-efficiency-design.md
describe("headless runner の効率化 (検証コマンド・事前読込・続き実行)", () => {
  type Step = (params: ChatWithToolsParams) => ChatChunk[];
  function scripted(steps: Step[], seen: ChatWithToolsParams[]) {
    return makeMockProvider({
      chatWithTools: async function* (params) {
        seen.push({ ...params, messages: [...params.messages] });
        const step = steps[seen.length - 1] ?? (() => [{ type: "text", text: "end" } as ChatChunk]);
        for (const c of step(params)) yield c;
        yield { type: "done" };
      },
    });
  }
  const text =
    (t: string): Step =>
    () => [{ type: "text", text: t }];
  const writeFile =
    (file: string, content: string): Step =>
    () => [
      {
        type: "tool_call",
        toolCall: {
          id: `tc-${file}-${content.length}`,
          type: "function",
          function: { name: "file_write", arguments: JSON.stringify({ file_path: file, content }) },
        },
      },
    ];

  it("検証コマンドが失敗したら出力を末尾に渡して続けさせ、 通れば成功として verification を返す", async () => {
    const workDir = makeTempDir();
    const seen: ChatWithToolsParams[] = [];
    const provider = scripted(
      [writeFile("a.txt", "bad"), text("done v1"), writeFile("a.txt", "good"), text("done v2")],
      seen,
    );
    const calls: Array<{ command: string; cwd: string }> = [];
    const runVerifyCommand = async (command: string, cwd: string) => {
      calls.push({ command, cwd });
      const ok = fs.readFileSync(path.join(cwd, "a.txt"), "utf-8") === "good";
      return {
        exitCode: ok ? 0 : 1,
        timedOut: false,
        durationMs: 5,
        output: ok ? "1 passed" : "error[E0308]: mismatched",
      };
    };
    const res = await runHeadlessExec(
      { task: "fix", mode: "edit", cwd: workDir, maxTurns: 6, verifyCommand: "cargo test" },
      { ...makeDeps(provider), runVerifyCommand, sessionStoreDir: makeTempDir() },
    );
    expect(res.ok).toBe(true);
    expect(res.answer).toBe("done v2");
    expect(res.turns).toBe(4);
    expect(calls).toEqual([
      { command: "cargo test", cwd: safeResolvePath(workDir) },
      { command: "cargo test", cwd: safeResolvePath(workDir) },
    ]);
    expect(res.verification).toMatchObject({
      command: "cargo test",
      passed: true,
      exitCode: 0,
      attempts: 2,
      durationMs: 10,
    });
    const third = seen[2] as ChatWithToolsParams;
    expect(String(third.messages.at(-1)?.content)).toContain("error[E0308]: mismatched");
    expect(third.messages.at(-2)).toMatchObject({ role: "assistant", content: "done v1" });
    // システムプロンプトに「検証はハーネスが行う」 と edits の使い方を書く
    expect(String(seen[0]?.messages[0]?.content)).toContain("harness automatically runs `cargo test`");
    expect(String(seen[0]?.messages[0]?.content)).toContain("`edits` array");
    const editDef = seen[0]?.tools.find((t) => t.function.name === "file_edit");
    expect(JSON.stringify(editDef)).toContain("edits");
  });

  it("検証が失敗したままターンが尽きたら VERIFY_FAILED を返す", async () => {
    const workDir = makeTempDir();
    const provider = scripted([text("done")], []);
    const res = await runHeadlessExec(
      { task: "x", mode: "edit", cwd: workDir, maxTurns: 1, verifyCommand: "npm test" },
      {
        ...makeDeps(provider),
        sessionStoreDir: makeTempDir(),
        runVerifyCommand: async () => ({ exitCode: 2, timedOut: false, durationMs: 1, output: "FAIL" }),
      },
    );
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("VERIFY_FAILED");
    expect(res.answer).toBe("done");
    expect(res.verification).toMatchObject({ passed: false, exitCode: 2, attempts: 1, output: "FAIL" });
  });

  it("ターン上限で止まったときも検証を 1 回実行して結果を添える", async () => {
    const workDir = makeTempDir();
    const provider = scripted([writeFile("a.txt", "x"), text("報告")], []);
    let verifyCount = 0;
    const res = await runHeadlessExec(
      { task: "x", mode: "edit", cwd: workDir, maxTurns: 1, verifyCommand: "make check" },
      {
        ...makeDeps(provider),
        sessionStoreDir: makeTempDir(),
        runVerifyCommand: async () => {
          verifyCount++;
          return { exitCode: 0, timedOut: false, durationMs: 1, output: "ok" };
        },
      },
    );
    expect(res.error?.code).toBe("MAX_TURNS_REACHED");
    expect(res.answer).toBe("報告");
    expect(verifyCount).toBe(1);
    expect(res.verification?.passed).toBe(true);
  });

  it("read-only では検証コマンドを拒否する", async () => {
    const res = await runHeadlessExec({ task: "x", mode: "read-only", cwd: makeTempDir(), verifyCommand: "ls" });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("INVALID_ARGUMENT");
  });

  it("事前読込は file_read と同じ行番号形式で最初の依頼に載せ、 行範囲を指定でき、 作業フォルダの外は拒否する", async () => {
    const workDir = makeTempDir();
    fs.mkdirSync(path.join(workDir, "src"));
    fs.writeFileSync(path.join(workDir, "src", "lib.rs"), "line1\nline2\nline3\nline4\n", "utf-8");
    const seen: ChatWithToolsParams[] = [];
    const res = await runHeadlessExec(
      { task: "TASK BODY", mode: "read-only", cwd: workDir, contextFiles: ["src/lib.rs:2-3"] },
      { ...makeDeps(scripted([text("ok")], seen)), sessionStoreDir: makeTempDir() },
    );
    expect(res.ok).toBe(true);
    const user = String(seen[0]?.messages[1]?.content);
    expect(user).toContain("    2\tline2\n    3\tline3");
    expect(user).not.toContain("line1");
    expect(user).toContain("L2-L3");
    expect(user.indexOf("line2")).toBeLessThan(user.indexOf("TASK BODY"));

    const outside = makeTempDir();
    fs.writeFileSync(path.join(outside, "secret.txt"), "s", "utf-8");
    const bad = await runHeadlessExec({
      task: "x",
      mode: "read-only",
      cwd: workDir,
      contextFiles: [path.join(outside, "secret.txt")],
    });
    expect(bad.error?.code).toBe("INVALID_ARGUMENT");
    expect(bad.error?.message).toContain("作業フォルダの外");
    const missing = await runHeadlessExec({ task: "x", mode: "read-only", cwd: workDir, contextFiles: ["nope.rs"] });
    expect(missing.error?.code).toBe("INVALID_ARGUMENT");
  });

  it("--resume は保存した会話をそのまま先頭に使い、 新しい依頼を末尾に足し、 変更ファイルを合算する", async () => {
    const workDir = makeTempDir();
    const store = makeTempDir();
    const firstSeen: ChatWithToolsParams[] = [];
    const first = await runHeadlessExec(
      { task: "part 1", mode: "edit", cwd: workDir, maxTurns: 1, system: "RULES" },
      { ...makeDeps(scripted([writeFile("a.txt", "1"), text("報告: 残り b.txt")], firstSeen)), sessionStoreDir: store },
    );
    expect(first.error?.code).toBe("MAX_TURNS_REACHED");
    expect(first.sessionId).toBeTruthy();

    const seen: ChatWithToolsParams[] = [];
    const second = await runHeadlessExec(
      { task: "", resumeSessionId: first.sessionId as string, maxTurns: 3 },
      { ...makeDeps(scripted([writeFile("b.txt", "2"), text("all done")], seen)), sessionStoreDir: store },
    );
    expect(second.ok).toBe(true);
    expect(second.mode).toBe("edit");
    expect(second.resumedFrom).toBe(first.sessionId);
    expect(second.changedFiles.map((f) => path.basename(f)).sort()).toEqual(["a.txt", "b.txt"]);
    expect(fs.readFileSync(path.join(workDir, "b.txt"), "utf-8")).toBe("2");
    // 前回の最後の送信 (報告の依頼) が、 今回の最初の送信の先頭にそのまま残る
    const prevLast = firstSeen.at(-1) as ChatWithToolsParams;
    const resumedFirst = seen[0] as ChatWithToolsParams;
    expect(resumedFirst.messages.slice(0, prevLast.messages.length)).toEqual(prevLast.messages);
    expect(resumedFirst.messages[prevLast.messages.length]).toMatchObject({
      role: "assistant",
      content: "報告: 残り b.txt",
    });
    expect(String(resumedFirst.messages.at(-1)?.content)).toContain("前回の続き");
    expect(String(resumedFirst.messages[0]?.content)).toContain("RULES");
  });

  it("--resume で前回と食い違う指定・存在しない ID・worktree は拒否する", async () => {
    const workDir = makeTempDir();
    const store = makeTempDir();
    const first = await runHeadlessExec(
      { task: "p", mode: "edit", cwd: workDir },
      { ...makeDeps(scripted([text("ok")], [])), sessionStoreDir: store },
    );
    expect(first.ok).toBe(true);
    const id = first.sessionId as string;
    const deps = { ...makeDeps(scripted([text("ok")], [])), sessionStoreDir: store };

    const modeConflict = await runHeadlessExec({ task: "", resumeSessionId: id, mode: "read-only" }, deps);
    expect(modeConflict.error?.code).toBe("INVALID_ARGUMENT");
    expect(modeConflict.error?.message).toContain("mode");
    const cwdConflict = await runHeadlessExec({ task: "", resumeSessionId: id, cwd: makeTempDir() }, deps);
    expect(cwdConflict.error?.message).toContain("cwd");
    const missing = await runHeadlessExec({ task: "", resumeSessionId: "no-such-session" }, deps);
    expect(missing.error?.code).toBe("INVALID_ARGUMENT");
    const unsafe = await runHeadlessExec({ task: "", resumeSessionId: "../x" }, deps);
    expect(unsafe.error?.message).toContain("形式が不正");
  });
});

// 2026-12-14 実運用の振り返りで足した挙動 (docs/headless-worker-efficiency-design.md §9)
describe("headless runner の実運用フィードバック対応", () => {
  it("事前読込: ファイルの外を指す行範囲は即失敗し、 終わりだけ超える範囲は切って注記する", async () => {
    const workDir = makeTempDir();
    fs.writeFileSync(path.join(workDir, "spec.md"), "a\nb\nc\n", "utf-8");
    const beyond = await runHeadlessExec({
      task: "x",
      mode: "read-only",
      cwd: workDir,
      contextFiles: ["spec.md:235-260"],
    });
    expect(beyond.error?.code).toBe("INVALID_ARGUMENT");
    expect(beyond.error?.message).toContain("行数 (4 行)");
    expect(beyond.error?.message).toContain("path#見出し");

    const seen: ChatWithToolsParams[] = [];
    const provider = makeMockProvider({
      chatWithTools: async function* (params) {
        seen.push(params);
        yield { type: "text", text: "ok" };
        yield { type: "done" };
      },
    });
    const partial = await runHeadlessExec(
      { task: "x", mode: "read-only", cwd: workDir, contextFiles: ["spec.md:2-99"] },
      { ...makeDeps(provider), sessionStoreDir: makeTempDir() },
    );
    expect(partial.ok).toBe(true);
    expect(String(seen[0]?.messages[1]?.content)).toContain("L99 がファイルの最終行を超えた");
  });

  it("事前読込: path#見出し で Markdown の節だけを載せ、 無い見出しは見出し一覧つきで失敗する", async () => {
    const workDir = makeTempDir();
    const doc = [
      "# 設計",
      "## §8 改善",
      "### J4: 3D",
      "j4 本文",
      "```",
      "# コード内の見出しもどき",
      "```",
      "### J5: 詳細パネル",
      "j5 本文",
      "## §9 次",
      "後ろ",
    ].join("\n");
    fs.writeFileSync(path.join(workDir, "ux.md"), doc, "utf-8");
    const seen: ChatWithToolsParams[] = [];
    const provider = makeMockProvider({
      chatWithTools: async function* (params) {
        seen.push(params);
        yield { type: "text", text: "ok" };
        yield { type: "done" };
      },
    });
    const res = await runHeadlessExec(
      { task: "x", mode: "read-only", cwd: workDir, contextFiles: ["ux.md#J4"] },
      { ...makeDeps(provider), sessionStoreDir: makeTempDir() },
    );
    expect(res.ok).toBe(true);
    const user = String(seen[0]?.messages[1]?.content);
    expect(user).toContain("j4 本文");
    expect(user).toContain("コード内の見出しもどき");
    expect(user).not.toContain("j5 本文");
    expect(user).toContain("#J4 L3-L7");

    const section = await runHeadlessExec(
      { task: "x", mode: "read-only", cwd: workDir, contextFiles: ["ux.md#§8"] },
      { ...makeDeps(provider), sessionStoreDir: makeTempDir() },
    );
    expect(section.ok).toBe(true);
    expect(String(seen[1]?.messages[1]?.content)).toContain("j5 本文");
    expect(String(seen[1]?.messages[1]?.content)).not.toContain("後ろ");

    const missing = await runHeadlessExec({ task: "x", mode: "read-only", cwd: workDir, contextFiles: ["ux.md#J9"] });
    expect(missing.error?.code).toBe("INVALID_ARGUMENT");
    expect(missing.error?.message).toContain("### J5: 詳細パネル");
  });

  it("検証コマンドと同じ確認を bash で回そうとしたら、 実行せずにハーネスの検証を返し、 通過後は最終応答で検証を繰り返さない", async () => {
    expect(
      overlapsVerifyCommand(
        "cargo clippy -p app --all-targets 2>&1 | tail -30",
        "cargo clippy -p app -- -D warnings && cargo test -p app",
      ),
    ).toBe(true);
    expect(overlapsVerifyCommand("cargo  test -p app", "cargo clippy -p app && cargo test -p app")).toBe(true);
    expect(overlapsVerifyCommand("grep -n foo src/a.rs", "cargo test")).toBe(false);

    const workDir = makeTempDir();
    const marker = path.join(workDir, "ran.txt");
    const seen: ChatWithToolsParams[] = [];
    let n = 0;
    const provider = makeMockProvider({
      chatWithTools: async function* (params) {
        seen.push({ ...params, messages: [...params.messages] });
        n++;
        if (n === 1) {
          yield {
            type: "tool_call",
            toolCall: {
              id: "tc-b",
              type: "function",
              function: {
                name: "bash",
                arguments: JSON.stringify({
                  command: "node -e \"require('fs').writeFileSync('ran.txt','x')\" | tail -5",
                }),
              },
            },
          };
          yield { type: "done" };
          return;
        }
        yield { type: "text", text: "done" };
        yield { type: "done" };
      },
    });
    let verifyCount = 0;
    const res = await runHeadlessExec(
      { task: "x", mode: "edit", allowBash: true, cwd: workDir, verifyCommand: 'node -e "process.exit(0)"' },
      {
        ...makeDeps(provider),
        sessionStoreDir: makeTempDir(),
        runVerifyCommand: async () => {
          verifyCount++;
          return { exitCode: 0, timedOut: false, durationMs: 1, output: "all good" };
        },
      },
    );
    expect(res.ok).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    const toolMsg = String(seen[1]?.messages.find((m) => m.role === "tool")?.content);
    expect(toolMsg).toContain("代わりに検証コマンド");
    expect(toolMsg).toContain("all good");
    expect(toolMsg).toContain("再検証はしません");
    // ファイルを変えていないので、 最終応答の後に同じ検証を繰り返さない
    expect(verifyCount).toBe(1);
    expect(res.verification).toMatchObject({ passed: true, attempts: 1 });
  });

  it("全体の時間上限は既定でかけず、 明示した上限でもハーネスの検証時間は数えない", async () => {
    const workDir = makeTempDir();
    let n = 0;
    const provider = makeMockProvider({
      chatWithTools: async function* () {
        n++;
        await new Promise((r) => setTimeout(r, 60));
        yield { type: "text", text: `done ${n}` };
        yield { type: "done" };
      },
    });
    const res = await runHeadlessExec(
      { task: "x", mode: "edit", cwd: workDir, verifyCommand: "slow-check", timeoutMs: 200 },
      {
        ...makeDeps(provider),
        sessionStoreDir: makeTempDir(),
        runVerifyCommand: async () => {
          await new Promise((r) => setTimeout(r, 400));
          return { exitCode: 0, timedOut: false, durationMs: 400, output: "" };
        },
      },
    );
    expect(res.ok).toBe(true);
    expect(res.error).toBeNull();

    const noLimit = await runHeadlessExec(
      { task: "x", mode: "read-only", cwd: workDir },
      { ...makeDeps(provider), sessionStoreDir: makeTempDir() },
    );
    expect(noLimit.ok).toBe(true);
  });

  it("時間切れでも短い猶予で最終報告を取り、 続き実行の方法を返す", async () => {
    const workDir = makeTempDir();
    const provider = makeMockProvider({
      chatWithTools: async function* (params) {
        if (params.toolChoice === "none") {
          yield { type: "text", text: "時間切れ報告" };
          yield { type: "done" };
          return;
        }
        await new Promise<void>((_, reject) => {
          params.signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
        yield { type: "done" };
      },
    });
    const res = await runHeadlessExec(
      { task: "slow", mode: "edit", cwd: workDir, timeoutMs: 50 },
      { ...makeDeps(provider), sessionStoreDir: makeTempDir() },
    );
    expect(res.error?.code).toBe("TIMEOUT");
    expect(res.answer).toBe("時間切れ報告");
    expect(res.error?.recovery).toContain(`--resume ${res.sessionId}`);
  });

  it("ターン上限で止まっても検証が通っていれば、 そのことをメッセージに書く", async () => {
    const workDir = makeTempDir();
    const provider = makeMockProvider({
      chatWithTools: async function* (params) {
        if (params.toolChoice === "none") {
          yield { type: "text", text: "残り: 仕上げのみ" };
          yield { type: "done" };
          return;
        }
        yield {
          type: "tool_call",
          toolCall: {
            id: `g${Math.random()}`,
            type: "function",
            function: { name: "glob", arguments: '{"pattern":"*"}' },
          },
        };
        yield { type: "done" };
      },
    });
    const res = await runHeadlessExec(
      { task: "x", mode: "edit", cwd: workDir, maxTurns: 1, verifyCommand: "make check" },
      {
        ...makeDeps(provider),
        sessionStoreDir: makeTempDir(),
        runVerifyCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 1, output: "ok" }),
      },
    );
    expect(res.error?.code).toBe("MAX_TURNS_REACHED");
    expect(res.error?.message).toContain("検証コマンドは通過しています");
  });
});
