/**
 * ヘッドレス CLI (`localllm ask` / `localllm exec`) の E2E テスト。
 * モック OpenAI 互換 LLM サーバーを起動し、tsx 経由で実子プロセスを実行して検証する。
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MCPClient } from "../../src/mcp/mcp-client.js";
import { type ChatMessage, MockLLMServer } from "./mock-llm.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TSX_CLI = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const ENTRY = path.join(ROOT, "src", "index.ts");

const APP_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 150_000;

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

let tmpHome: string;
let emptyHome: string;
let workspace: string;
let server: MockLLMServer;

function route(messages: ChatMessage[]) {
  const last = messages[messages.length - 1];
  if (last?.role === "tool") {
    return { text: "E2E-EXEC-DONE" };
  }
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const content = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
  if (content.includes("MCP_WRITE_TASK")) {
    return {
      toolCalls: [{ name: "file_write", args: { file_path: "created-via-mcp.txt", content: "mcp-e2e-ok\n" } }],
    };
  }
  if (content.includes("WRITE_TASK")) {
    return {
      toolCalls: [{ name: "file_write", args: { file_path: "created.txt", content: "e2e-ok content\n" } }],
    };
  }
  if (content.includes("READ_TASK")) {
    return { text: "E2E-READ-DONE" };
  }
  if (content.includes("PING")) {
    return { text: "PONG-E2E" };
  }
  return { text: "STDIN-ASK-OK" };
}

function runCli(args: string[], options: { home?: string; cwd?: string; stdinText?: string } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const home = options.home ?? tmpHome;
    const child = spawn(process.execPath, [TSX_CLI, ENTRY, ...args], {
      cwd: options.cwd ?? workspace,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf-8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf-8");
    });
    const killer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, APP_TIMEOUT_MS);
    child.on("error", (err) => {
      clearTimeout(killer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(killer);
      resolve({ code, stdout, stderr, timedOut });
    });
    if (options.stdinText !== undefined) {
      child.stdin.write(options.stdinText);
    }
    child.stdin.end();
  });
}

const diag = (r: RunResult): string =>
  `exit=${r.code} timedOut=${r.timedOut}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;

beforeAll(async () => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-headless-home-"));
  emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-headless-empty-"));
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-headless-work-"));
  server = new MockLLMServer(route);
  const baseUrl = await server.listen();

  fs.mkdirSync(path.join(tmpHome, ".localllm"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpHome, ".localllm", "config.json"),
    JSON.stringify(
      {
        mainLLM: {
          providerType: "vllm",
          baseUrl,
          model: "mock-model",
          contextWindow: 262_144,
        },
        modelCapabilities: {
          "mock-model": { tier: "T2", contextWindow: 262_144 },
        },
      },
      null,
      2,
    ),
    "utf-8",
  );
});

afterAll(async () => {
  await server.close();
  for (const dir of [tmpHome, emptyHome, workspace]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe("E2E headless CLI (ask / exec)", () => {
  it(
    "ask: --output-format json で純粋 JSON を返し、stdin の text 出力も動作する",
    async () => {
      const jsonRes = await runCli(["ask", "-p", "PING", "--output-format", "json"]);
      expect(jsonRes.timedOut, diag(jsonRes)).toBe(false);
      expect(jsonRes.code, diag(jsonRes)).toBe(0);
      const parsed = JSON.parse(jsonRes.stdout);
      expect(parsed.schemaVersion).toBe(1);
      expect(parsed.command).toBe("ask");
      expect(parsed.ok).toBe(true);
      expect(parsed.answer).toContain("PONG-E2E");

      const textRes = await runCli(["ask", "--output-format", "text"], { stdinText: "hello via stdin\n" });
      expect(textRes.timedOut, diag(textRes)).toBe(false);
      expect(textRes.code, diag(textRes)).toBe(0);
      expect(textRes.stdout.trim()).toBe("STDIN-ASK-OK");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "exec: read-only / edit(+validation) / validation失敗 / 未設定エラーを終了コード付きで処理する",
    async () => {
      const roRes = await runCli(["exec", "-p", "READ_TASK", "--mode", "read-only", "--output-format", "json"]);
      expect(roRes.timedOut, diag(roRes)).toBe(false);
      expect(roRes.code, diag(roRes)).toBe(0);
      const roJson = JSON.parse(roRes.stdout);
      expect(roJson.mode).toBe("read-only");
      expect(roJson.ok).toBe(true);
      expect(roJson.answer).toContain("E2E-READ-DONE");

      const editRes = await runCli([
        "exec",
        "-p",
        "WRITE_TASK",
        "--mode",
        "edit",
        "--expected-file",
        "created.txt",
        "--expected-contains",
        "e2e-ok",
        "--output-format",
        "json",
      ]);
      expect(editRes.timedOut, diag(editRes)).toBe(false);
      expect(editRes.code, diag(editRes)).toBe(0);
      const editJson = JSON.parse(editRes.stdout);
      expect(editJson.ok).toBe(true);
      expect(editJson.validation.passed).toBe(true);
      expect(fs.readFileSync(path.join(workspace, "created.txt"), "utf-8")).toContain("e2e-ok content");

      const valFailRes = await runCli([
        "exec",
        "-p",
        "READ_TASK",
        "--mode",
        "read-only",
        "--expected-file",
        "does-not-exist.txt",
        "--output-format",
        "json",
      ]);
      expect(valFailRes.timedOut, diag(valFailRes)).toBe(false);
      expect(valFailRes.code, diag(valFailRes)).toBe(1);
      const valFailJson = JSON.parse(valFailRes.stdout);
      expect(valFailJson.ok).toBe(false);
      expect(valFailJson.error.code).toBe("VALIDATION_FAILED");

      const missingCfgRes = await runCli(["ask", "-p", "hi", "--output-format", "json"], { home: emptyHome });
      expect(missingCfgRes.timedOut, diag(missingCfgRes)).toBe(false);
      expect(missingCfgRes.code, diag(missingCfgRes)).toBe(2);
      const missingJson = JSON.parse(missingCfgRes.stdout);
      expect(missingJson.ok).toBe(false);
      expect(missingJson.error.code).toBe("CONFIG_MISSING");
    },
    TEST_TIMEOUT_MS,
  );
});

describe("E2E Stdio MCP Server (localllm mcp serve + MCPClient)", () => {
  it(
    "既存 MCPClient から localllm mcp serve へ接続し status / ask / delegate を連続実行できる",
    async () => {
      const client = new MCPClient({
        name: "localllm-dogfood",
        transport: "stdio",
        command: process.execPath,
        args: [TSX_CLI, ENTRY, "mcp", "serve", "--cwd", workspace],
        env: { HOME: tmpHome, USERPROFILE: tmpHome },
      });

      try {
        await client.connect();
        expect(client.connected).toBe(true);
        expect(client.tools.map((t) => t.name)).toEqual(["localllm_status", "localllm_ask", "localllm_delegate"]);

        const statusRes = await client.callTool({ name: "localllm_status", arguments: { probe: true } });
        expect(statusRes.isError).toBe(false);
        const statusJson = JSON.parse(statusRes.content[0]?.text ?? "{}");
        expect(statusJson.configured).toBe(true);
        expect(statusJson.probe?.ok).toBe(true);

        const askRes = await client.callTool({ name: "localllm_ask", arguments: { prompt: "PING" } });
        expect(askRes.isError).toBe(false);
        const askJson = JSON.parse(askRes.content[0]?.text ?? "{}");
        expect(askJson.ok).toBe(true);
        expect(askJson.answer).toContain("PONG-E2E");

        const delegateRes = await client.callTool({
          name: "localllm_delegate",
          arguments: {
            task: "MCP_WRITE_TASK",
            mode: "edit",
            expected_file_path: "created-via-mcp.txt",
            expected_file_contains: "mcp-e2e-ok",
          },
        });
        expect(delegateRes.isError).toBe(false);
        const delegateJson = JSON.parse(delegateRes.content[0]?.text ?? "{}");
        expect(delegateJson.ok).toBe(true);
        expect(delegateJson.validation?.passed).toBe(true);
        expect(fs.readFileSync(path.join(workspace, "created-via-mcp.txt"), "utf-8")).toContain("mcp-e2e-ok");
      } finally {
        await client.disconnect();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
