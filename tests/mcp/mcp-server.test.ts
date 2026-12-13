import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, type Config } from "../../src/config/types.js";
import { SerialExecutionQueue } from "../../src/headless/serial-queue.js";
import { LocalllmMcpServer } from "../../src/mcp/mcp-server.js";
import { MCP_HELP_TEXT, parseMcpCliArgs, runMcpCli } from "../../src/mcp/serve-cli.js";
import type { ChatChunk, ChatParams, ChatWithToolsParams, LLMProvider } from "../../src/providers/base-provider.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localllm-mcp-srv-"));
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

function makeRunnerDeps(provider: LLMProvider) {
  const cfg = makeConfig();
  return {
    queue: new SerialExecutionQueue(),
    runtimeDeps: {
      configExists: () => true,
      loadConfig: () => cfg,
      reconcileSlotsFromConfig: () => {},
      createProvider: () => provider,
      listEntries: () => [
        {
          id: "e1",
          name: "ollama:qwen3.5:27b",
          endpoint: cfg.mainLLM,
          createdAt: "2026-12-12T00:00:00Z",
          lastUsedAt: "2026-12-12T00:00:00Z",
        },
      ],
      getSlots: () => ({ main: "e1" }),
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("LocalllmMcpServer protocol & tools", () => {
  it("initialize / notifications/initialized / ping / tools/list を正しく処理する", async () => {
    const server = new LocalllmMcpServer({ serverVersion: "0.5.3" });

    const init2025 = await server.handleRawLine(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }),
    );
    expect(init2025?.result).toMatchObject({
      protocolVersion: "2025-03-26",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "localllm-mcp-server", version: "0.5.3" },
    });

    const initUnknown = await server.handleRawLine(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }),
    );
    expect(initUnknown?.result).toMatchObject({ protocolVersion: "2024-11-05" });

    const notif = await server.handleRawLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    expect(notif).toBeNull();

    const ping = await server.handleRawLine(JSON.stringify({ jsonrpc: "2.0", id: "p1", method: "ping" }));
    expect(ping).toEqual({ jsonrpc: "2.0", id: "p1", result: {} });

    const list = await server.handleRawLine(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }));
    const tools = (list?.result as { tools: Array<{ name: string; annotations?: Record<string, unknown> }> }).tools;
    expect(tools.map((t) => t.name)).toEqual(["localllm_status", "localllm_ask", "localllm_delegate"]);
    expect(tools[0].annotations?.readOnlyHint).toBe(true);
    expect(tools[1].annotations?.readOnlyHint).toBe(true);
    expect(tools[2].annotations?.readOnlyHint).toBe(false);
  });

  it("JSON-RPC 異常系 (-32700 / -32600 / -32601 / -32602) を返す", async () => {
    const server = new LocalllmMcpServer();

    expect(await server.handleRawLine("   ")).toBeNull();
    expect(await server.handleRawLine("{broken json")).toMatchObject({ error: { code: -32700 } });
    expect(await server.handleRawLine("[]")).toMatchObject({ error: { code: -32600 } });
    expect(await server.handleRawLine(JSON.stringify({ jsonrpc: "1.0", id: 1, method: "ping" }))).toMatchObject({
      id: 1,
      error: { code: -32600 },
    });
    expect(
      await server.handleRawLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "unknown/method" })),
    ).toMatchObject({
      id: 2,
      error: { code: -32601 },
    });
    expect(
      await server.handleRawLine(
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "no_such_tool" } }),
      ),
    ).toMatchObject({ id: 3, error: { code: -32602 } });
    expect(
      await server.handleRawLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "localllm_ask", arguments: "invalid" },
        }),
      ),
    ).toMatchObject({ id: 4, error: { code: -32602 } });
  });

  it("tools/call: localllm_status / localllm_ask / localllm_delegate が動作し、validation 失敗時は isError: true を返す", async () => {
    const workDir = makeTempDir();
    let turn = 0;
    const provider = makeProvider({
      chat: async function* () {
        yield { type: "text", text: "ASK-MCP-OK" };
        yield { type: "done", usage: { promptTokens: 4, completionTokens: 2 } };
      },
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
                arguments: JSON.stringify({ file_path: "mcp-out.txt", content: "hello mcp\n" }),
              },
            },
          };
          yield { type: "done" };
          return;
        }
        yield { type: "text", text: "DELEGATE-DONE" };
        yield { type: "done" };
      },
    });

    const server = new LocalllmMcpServer({
      defaultCwd: workDir,
      defaultMode: "edit",
      runnerDeps: makeRunnerDeps(provider),
    });

    const statusResp = await server.handleRawLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "localllm_status", arguments: { probe: true } },
      }),
    );
    const statusResult = statusResp?.result as {
      isError: boolean;
      structuredContent: { configured: boolean; probe: { ok: boolean } };
    };
    expect(statusResult.isError).toBe(false);
    expect(statusResult.structuredContent.configured).toBe(true);
    expect(statusResult.structuredContent.probe.ok).toBe(true);

    const askResp = await server.handleRawLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "localllm_ask", arguments: { prompt: "ping" } },
      }),
    );
    const askResult = askResp?.result as { isError: boolean; structuredContent: { ok: boolean; answer: string } };
    expect(askResult.isError).toBe(false);
    expect(askResult.structuredContent.answer).toBe("ASK-MCP-OK");

    const delOkResp = await server.handleRawLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "localllm_delegate",
          arguments: {
            task: "create file",
            expected_file_path: "mcp-out.txt",
            expected_file_contains: "hello mcp",
          },
        },
      }),
    );
    const delOk = delOkResp?.result as {
      isError: boolean;
      structuredContent: { ok: boolean; validation: { passed: boolean } };
    };
    expect(delOk.isError).toBe(false);
    expect(delOk.structuredContent.validation.passed).toBe(true);

    const delFailResp = await server.handleRawLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: {
          name: "localllm_delegate",
          arguments: {
            task: "fail validation",
            mode: "read-only",
            expected_file_path: "does-not-exist.txt",
          },
        },
      }),
    );
    const delFail = delFailResp?.result as {
      isError: boolean;
      structuredContent: { ok: boolean; error: { code: string } };
    };
    expect(delFail.isError).toBe(true);
    expect(delFail.structuredContent.ok).toBe(false);
    expect(delFail.structuredContent.error.code).toBe("VALIDATION_FAILED");
  });

  it("runMcpCli / serveStream: NDJSON 応答と console.log の stderr 隔離を保ち、不正 CLI 引数を exit 2 にする", async () => {
    const workDir = makeTempDir();
    expect(parseMcpCliArgs(["--help"])).toEqual({ ok: true, help: true });
    expect(parseMcpCliArgs([])).toMatchObject({ ok: false });
    expect(parseMcpCliArgs(["unknown"])).toMatchObject({ ok: false });
    expect(parseMcpCliArgs(["serve", "--default-mode", "bad"], workDir)).toMatchObject({ ok: false });
    expect(parseMcpCliArgs(["serve", "--cwd", path.join(workDir, "missing")], workDir)).toMatchObject({ ok: false });

    let helpOut = "";
    expect(
      await runMcpCli(["--help"], {
        writeStdout: (c) => {
          helpOut += c;
        },
        writeStderr: () => {},
      }),
    ).toBe(0);
    expect(helpOut).toBe(MCP_HELP_TEXT);

    let badErr = "";
    expect(
      await runMcpCli(["unknown"], {
        writeStdout: () => {},
        writeStderr: (c) => {
          badErr += c;
        },
      }),
    ).toBe(2);
    expect(badErr).toContain("不明な mcp サブコマンド");

    const input = new PassThrough();
    const stdoutLines: string[] = [];
    let stderrText = "";
    const provider = makeProvider({
      chat: async function* () {
        console.log("mcp noisy stdout attempt");
        yield { type: "text", text: "STREAM-OK" };
        yield { type: "done" };
      },
    });

    const runPromise = runMcpCli(["serve", "--cwd", workDir], {
      input,
      writeStdout: (chunk) => stdoutLines.push(chunk),
      writeStderr: (chunk) => {
        stderrText += chunk;
      },
      runnerDeps: makeRunnerDeps(provider),
      registerSignalHandlers: false,
    });

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "localllm_ask", arguments: { prompt: "hi" } } })}\n`,
    );
    input.end();

    const code = await runPromise;
    expect(code).toBe(0);
    expect(stderrText).toContain("mcp noisy stdout attempt");
    expect(stdoutLines).toHaveLength(2);
    const resp1 = JSON.parse(stdoutLines[0]);
    const resp2 = JSON.parse(stdoutLines[1]);
    expect(resp1.id).toBe(1);
    expect(resp2.id).toBe(2);
    expect(resp2.result.structuredContent.answer).toBe("STREAM-OK");
  });
});

describe("localllm_delegate の効率化パラメータ (docs/headless-worker-efficiency-design.md)", () => {
  it("verify_cmd / context_files / resume_session_id を受け付け、 続き実行では前回の mode / cwd を使う", async () => {
    const workDir = makeTempDir();
    fs.writeFileSync(path.join(workDir, "ctx.txt"), "CONTEXT-LINE\n", "utf-8");
    const sessionStoreDir = makeTempDir();
    const seen: ChatWithToolsParams[] = [];
    const provider = makeProvider({
      chatWithTools: async function* (params) {
        seen.push({ ...params, messages: [...params.messages] });
        yield { type: "text", text: `DONE-${seen.length}` };
        yield { type: "done" };
      },
    });
    const verifyCalls: string[] = [];
    const server = new LocalllmMcpServer({
      defaultCwd: makeTempDir(),
      defaultMode: "read-only",
      runnerDeps: {
        ...makeRunnerDeps(provider),
        sessionStoreDir,
        runVerifyCommand: async (command: string) => {
          verifyCalls.push(command);
          return { exitCode: 0, timedOut: false, durationMs: 1, output: "ok" };
        },
      },
    });
    const call = async (id: number, args: Record<string, unknown>) => {
      const resp = await server.handleRawLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "localllm_delegate", arguments: args },
        }),
      );
      return resp?.result as {
        isError: boolean;
        structuredContent: { ok: boolean; mode: string; sessionId: string; verification: { passed: boolean } | null };
      };
    };

    const first = await call(1, {
      task: "do it",
      mode: "edit",
      cwd: workDir,
      verify_cmd: "npm test",
      context_files: ["ctx.txt"],
    });
    expect(first.isError).toBe(false);
    expect(first.structuredContent.verification?.passed).toBe(true);
    expect(verifyCalls).toEqual(["npm test"]);
    expect(String(seen[0]?.messages[1]?.content)).toContain("CONTEXT-LINE");

    const second = await call(2, { task: "more", resume_session_id: first.structuredContent.sessionId });
    expect(second.isError).toBe(false);
    expect(second.structuredContent.mode).toBe("edit");
    expect(verifyCalls).toEqual(["npm test", "npm test"]);

    const bad = await server.handleRawLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "localllm_delegate", arguments: { task: "x", context_files: "a.txt" } },
      }),
    );
    expect(bad).toMatchObject({ error: { code: -32602 } });
  });
});
