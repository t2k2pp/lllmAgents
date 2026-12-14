import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, type Config } from "../../src/config/types.js";
import {
  ASK_HELP_TEXT,
  EXEC_HELP_TEXT,
  mapHeadlessErrorToExitCode,
  parseAskArgs,
  parseExecArgs,
  runHeadlessCli,
} from "../../src/headless/cli.js";
import { SerialExecutionQueue } from "../../src/headless/serial-queue.js";
import type { ChatChunk, ChatParams, ChatWithToolsParams, LLMProvider } from "../../src/providers/base-provider.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localllm-cli-"));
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

function makeProvider(handlers: {
  chat?: (params: ChatParams) => AsyncGenerator<ChatChunk>;
  chatWithTools?: (params: ChatWithToolsParams) => AsyncGenerator<ChatChunk>;
}): LLMProvider {
  return {
    providerType: "ollama",
    testConnection: async () => true,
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

function makeRunnerDeps(provider: LLMProvider) {
  const cfg = makeConfig();
  return {
    queue: new SerialExecutionQueue(),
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

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("headless CLI arg parsers", () => {
  it("parseAskArgs: 全オプションを正しくパースし、不正入力を拒否する", () => {
    const ok = parseAskArgs([
      "-p",
      "hello",
      "--model",
      "second",
      "--system",
      "sys",
      "--max-tokens",
      "256",
      "--no-thinking",
      "--output-format=json",
      "--timeout",
      "12.5",
    ]);
    expect(ok).toEqual({
      ok: true,
      help: false,
      outputFormat: "json",
      options: {
        prompt: "hello",
        model: "second",
        system: "sys",
        maxTokens: 256,
        disableThinking: true,
        timeoutMs: 12500,
      },
    });

    expect(parseAskArgs(["--help"])).toEqual({ ok: true, help: true, outputFormat: "text" });
    expect(parseAskArgs(["--unknown"])).toMatchObject({ ok: false, outputFormat: "text" });
    expect(parseAskArgs(["--max-tokens", "0", "--output-format", "json"])).toMatchObject({
      ok: false,
      outputFormat: "json",
    });
    expect(parseAskArgs(["--timeout", "abc"])).toMatchObject({ ok: false });
    expect(parseAskArgs(["--output-format", "yaml"])).toMatchObject({ ok: false });
    expect(parseAskArgs(["-p"])).toMatchObject({ ok: false });
  });

  it("parseExecArgs: 全オプションを正しくパースし、不正入力を拒否する", () => {
    const ok = parseExecArgs([
      "--prompt=build",
      "--mode",
      "edit",
      "--allow-bash",
      "--model",
      "main",
      "--max-turns",
      "8",
      "--cwd",
      "/tmp/work",
      "--system",
      "be careful",
      "--expected-file",
      "out.ts",
      "--expected-contains",
      "export",
      "--expected-response-contains",
      "DONE",
      "--expected-min-bytes",
      "0",
      "--output-format",
      "json",
      "--timeout",
      "60",
    ]);
    expect(ok).toEqual({
      ok: true,
      help: false,
      outputFormat: "json",
      options: {
        task: "build",
        mode: "edit",
        allowBash: true,
        model: "main",
        maxTurns: 8,
        cwd: "/tmp/work",
        system: "be careful",
        expected: {
          expectedFilePath: "out.ts",
          expectedFileContains: "export",
          expectedResponseContains: "DONE",
          expectedMinBytes: 0,
        },
        timeoutMs: 60000,
      },
    });

    expect(parseExecArgs(["-h"])).toEqual({ ok: true, help: true, outputFormat: "text" });
    expect(parseExecArgs(["--mode", "invalid"])).toMatchObject({ ok: false });
    expect(parseExecArgs(["--max-turns", "0"])).toMatchObject({ ok: false });
    expect(parseExecArgs(["--expected-min-bytes", "-1"])).toMatchObject({ ok: false });
    expect(parseExecArgs(["positional"])).toMatchObject({ ok: false });
  });

  it("mapHeadlessErrorToExitCode: 0 / 1 / 2 を正しく返す", () => {
    expect(mapHeadlessErrorToExitCode(null)).toBe(0);
    expect(mapHeadlessErrorToExitCode({ code: "INVALID_ARGUMENT", message: "bad" })).toBe(2);
    expect(mapHeadlessErrorToExitCode({ code: "CONFIG_MISSING", message: "missing" })).toBe(2);
    expect(mapHeadlessErrorToExitCode({ code: "MODEL_UNAVAILABLE", message: "down" })).toBe(1);
    expect(mapHeadlessErrorToExitCode({ code: "VALIDATION_FAILED", message: "fail" })).toBe(1);
    expect(mapHeadlessErrorToExitCode({ code: "RATE_LIMITED", message: "429" })).toBe(1);
  });
});

describe("runHeadlessCli", () => {
  it("ask: --help でヘルプを stdout へ出力し exit 0 を返す", async () => {
    let stdout = "";
    let stderr = "";
    const code = await runHeadlessCli("ask", ["--help"], {
      writeStdout: (c) => {
        stdout += c;
      },
      writeStderr: (c) => {
        stderr += c;
      },
    });
    expect(code).toBe(0);
    expect(stdout).toBe(ASK_HELP_TEXT);
    expect(stderr).toBe("");
  });

  it("ask: stdin からの入力と --output-format json で console.log が stderr に隔離され純粋 JSON のみ出力する", async () => {
    let stdout = "";
    let stderr = "";
    const provider = makeProvider({
      chat: async function* () {
        console.log("noisy internal debug line");
        yield { type: "text", text: "JSON-OK" };
        yield { type: "done", usage: { promptTokens: 5, completionTokens: 2 } };
      },
    });

    const code = await runHeadlessCli("ask", ["--output-format", "json"], {
      isStdinTTY: false,
      readStdin: async () => "from stdin",
      writeStdout: (c) => {
        stdout += c;
      },
      writeStderr: (c) => {
        stderr += c;
      },
      runnerDeps: makeRunnerDeps(provider),
    });

    expect(code).toBe(0);
    expect(stderr).toContain("noisy internal debug line");
    const parsed = JSON.parse(stdout);
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.command).toBe("ask");
    expect(parsed.ok).toBe(true);
    expect(parsed.answer).toBe("JSON-OK");
  });

  it("ask: プロンプト空・設定不足は exit 2、レート制限は exit 1 を返す", async () => {
    let stdout = "";
    let stderr = "";
    const emptyCode = await runHeadlessCli("ask", ["--output-format", "json"], {
      isStdinTTY: true,
      writeStdout: (c) => {
        stdout += c;
      },
      writeStderr: (c) => {
        stderr += c;
      },
    });
    expect(emptyCode).toBe(2);
    expect(JSON.parse(stdout).error.code).toBe("INVALID_ARGUMENT");
    expect(stderr).toBe("");

    let missingErr = "";
    const missingCode = await runHeadlessCli("ask", ["-p", "hi"], {
      isStdinTTY: true,
      writeStdout: () => {},
      writeStderr: (c) => {
        missingErr += c;
      },
      runnerDeps: {
        queue: new SerialExecutionQueue(),
        runtimeDeps: { configExists: () => false },
      },
    });
    expect(missingCode).toBe(2);
    expect(missingErr).toContain("CONFIG_MISSING");

    let rateErr = "";
    const rateProvider = makeProvider({
      chat: async function* () {
        yield { type: "error", error: "HTTP 429 Too Many Requests" };
      },
    });
    const rateCode = await runHeadlessCli("ask", ["-p", "hi"], {
      isStdinTTY: true,
      writeStdout: () => {},
      writeStderr: (c) => {
        rateErr += c;
      },
      runnerDeps: makeRunnerDeps(rateProvider),
    });
    expect(rateCode).toBe(1);
    expect(rateErr).toContain("RATE_LIMITED");
  });

  it("exec: --help, edit + validation 成功 (exit 0), validation 失敗 (exit 1), 矛盾オプション (exit 2) を正しく処理する", async () => {
    let helpOut = "";
    expect(
      await runHeadlessCli("exec", ["-h"], {
        writeStdout: (c) => {
          helpOut += c;
        },
        writeStderr: () => {},
      }),
    ).toBe(0);
    expect(helpOut).toBe(EXEC_HELP_TEXT);

    const workDir = makeTempDir();
    let turn = 0;
    const provider = makeProvider({
      chatWithTools: async function* () {
        turn++;
        if (turn === 1) {
          yield {
            type: "tool_call",
            toolCall: {
              id: "tc1",
              type: "function",
              function: {
                name: "file_write",
                arguments: JSON.stringify({ file_path: "result.txt", content: "validated body\n" }),
              },
            },
          };
          yield { type: "done" };
          return;
        }
        yield { type: "text", text: "DONE" };
        yield { type: "done" };
      },
    });

    let okOut = "";
    const okCode = await runHeadlessCli(
      "exec",
      [
        "-p",
        "create file",
        "--mode",
        "edit",
        "--cwd",
        workDir,
        "--expected-file",
        "result.txt",
        "--expected-contains",
        "validated",
        "--output-format",
        "json",
      ],
      {
        isStdinTTY: true,
        writeStdout: (c) => {
          okOut += c;
        },
        writeStderr: () => {},
        runnerDeps: makeRunnerDeps(provider),
      },
    );
    expect(okCode).toBe(0);
    const okJson = JSON.parse(okOut);
    expect(okJson.ok).toBe(true);
    expect(okJson.validation.passed).toBe(true);

    let failOut = "";
    const failCode = await runHeadlessCli(
      "exec",
      [
        "-p",
        "check",
        "--mode",
        "read-only",
        "--cwd",
        workDir,
        "--expected-file",
        "missing.txt",
        "--output-format",
        "json",
      ],
      {
        isStdinTTY: true,
        writeStdout: (c) => {
          failOut += c;
        },
        writeStderr: () => {},
        runnerDeps: makeRunnerDeps(
          makeProvider({
            chatWithTools: async function* () {
              yield { type: "text", text: "finished" };
              yield { type: "done" };
            },
          }),
        ),
      },
    );
    expect(failCode).toBe(1);
    expect(JSON.parse(failOut).error.code).toBe("VALIDATION_FAILED");

    const invalidCode = await runHeadlessCli("exec", ["-p", "bad", "--mode", "read-only", "--allow-bash"], {
      isStdinTTY: true,
      writeStdout: () => {},
      writeStderr: () => {},
      runnerDeps: makeRunnerDeps(provider),
    });
    expect(invalidCode).toBe(2);
  });
});

describe("headless exec の効率化オプション (docs/headless-worker-efficiency-design.md)", () => {
  it("--verify-cmd / --verify-timeout / --context-file (複数) / --resume を解釈する", () => {
    const parsed = parseExecArgs([
      "--mode",
      "edit",
      "--verify-cmd",
      "cargo test -p core",
      "--verify-timeout=90",
      "--context-file",
      "src/a.rs",
      "--context-file=src/b.rs:10-20",
      "--resume",
      "2026-12-14T01-02-03-abcd",
    ]);
    expect(parsed).toMatchObject({
      ok: true,
      help: false,
      options: {
        mode: "edit",
        verifyCommand: "cargo test -p core",
        verifyTimeoutMs: 90_000,
        contextFiles: ["src/a.rs", "src/b.rs:10-20"],
        resumeSessionId: "2026-12-14T01-02-03-abcd",
      },
    });
    expect(parseExecArgs(["--verify-cmd", "  "]).ok).toBe(false);
    expect(parseExecArgs(["--verify-timeout", "0"]).ok).toBe(false);
    expect(EXEC_HELP_TEXT).toContain("--verify-cmd");
    expect(EXEC_HELP_TEXT).toContain("--resume");
  });

  it("--resume なら空の依頼でも引数エラーにせず実行へ進む (保存がなければ INVALID_ARGUMENT)", async () => {
    const out: string[] = [];
    const code = await runHeadlessCli("exec", ["--resume", "missing-id", "--output-format", "json"], {
      isStdinTTY: true,
      writeStdout: (c) => out.push(c),
      writeStderr: () => {},
    });
    expect(code).toBe(2);
    const json = JSON.parse(out.join("")) as { error: { code: string; message: string } };
    expect(json.error.code).toBe("INVALID_ARGUMENT");
    expect(json.error.message).toContain("見つかりません");
  });
});

describe("headless exec の --system-file", () => {
  it("ファイルから system を読み (BOM を除く)、 --system との同時指定と読めないファイルを拒否する", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sysfile-"));
    const file = path.join(dir, "worker-system.md");
    fs.writeFileSync(file, '﻿# Rules\nuse "quotes" freely\n', "utf-8");
    try {
      expect(parseExecArgs(["--system-file", file])).toMatchObject({
        ok: true,
        options: { system: '# Rules\nuse "quotes" freely\n' },
      });
      expect(parseExecArgs(["--system-file", file, "--system", "x"]).ok).toBe(false);
      expect(parseExecArgs(["--system", "x", "--system-file", file]).ok).toBe(false);
      expect(parseExecArgs(["--system-file", path.join(dir, "missing.md")]).ok).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
