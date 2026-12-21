/**
 * E2E — 計画 (ToDo の用途) に沿ったモデルの切り替え。 docs/model-selector-integration.md §2
 *
 * モック LLM を 2 台 (ホームと design 用) と、 モックの管理サーバー (mcp_model_selector) を立て、
 * アプリ全体を非 TTY パイプモードで起動する。 次の順に呼ばれることを確かめる:
 *   1. ホーム: 依頼を受けて、 用途 design の ToDo を in_progress で作る
 *   2. design 用: ハーネスが切り替える。 ToDo を完了にする
 *   3. ホーム: 項目が終わったので戻る。 完了を報告する
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ChatMessage, MockLLMServer } from "./mock-llm.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TSX_CLI = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const ENTRY = path.join(ROOT, "src", "index.ts");
const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

const text = (m: ChatMessage | undefined): string =>
  typeof m?.content === "string" ? m.content : JSON.stringify(m?.content ?? "");

let tmpHome: string;
let workspace: string;
let home: MockLLMServer;
let design: MockLLMServer;
let selector: http.Server;
const selectorCalls: string[] = [];

function homeReply(messages: ChatMessage[]) {
  const last = messages[messages.length - 1];
  if (last?.role === "tool" && /completed/.test(text(last))) {
    return { text: "HOME-FINAL", toolCalls: [{ name: "response_complete", args: { summary: "設計まで終えました" } }] };
  }
  if (last?.role === "user" && text(last).includes("ROUTE-E2E")) {
    return {
      toolCalls: [
        { name: "todo_append", args: { items: [{ content: "設計する", status: "in_progress", purpose: "design" }] } },
      ],
    };
  }
  return { text: "MOCK-FALLBACK-HOME" };
}

function designReply(messages: ChatMessage[]) {
  const id = /id: (t_[a-z0-9_]+)/.exec(text(messages[messages.length - 1]))?.[1];
  if (!id) return { text: "MOCK-FALLBACK-DESIGN" };
  return { text: "DESIGN-DONE", toolCalls: [{ name: "todo_mark", args: { id, status: "completed" } }] };
}

function runApp(lines: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [TSX_CLI, ENTRY, "--no-mcp"], {
      cwd: workspace,
      env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    const killer = setTimeout(() => child.kill("SIGKILL"), 150_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(killer);
      resolve({ code, out: stripAnsi(out) });
    });
    child.stdin.end(`${lines.join("\n")}\n`);
  });
}

beforeAll(async () => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-mms-home-"));
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-mms-work-"));
  home = new MockLLMServer(homeReply);
  design = new MockLLMServer(designReply);
  const homeUrl = await home.listen();
  const designUrl = await design.listen();
  const designPort = Number(new URL(designUrl).port);
  const instance = {
    id: "design-model",
    preset: "design-model",
    label: "設計用のモデル",
    purposes: ["design"],
    state: "ready",
    managed: true,
    engine: "llamacpp",
    baseUrl: designUrl,
    port: designPort,
    model: "mock-model",
    contextPerSlot: 262_144,
    parallel: 2,
    busy: false,
    lastUsedAt: null,
    gpuGiB: 1,
    error: null,
  };
  selector = http.createServer((req, res) => {
    selectorCalls.push(`${req.method} ${req.url}`);
    res.writeHead(req.headers.authorization === "Bearer test-token" ? 200 : 401, {
      "content-type": "application/json",
    });
    const purposes = { chat: "home-model", design: "design-model" };
    if (req.url === "/api/v1/purposes") return res.end(JSON.stringify({ purposes }));
    if (req.url === "/api/v1/instances" && req.method === "POST")
      return res.end(JSON.stringify({ alreadyRunning: true, stopped: [], instance }));
    res.end(JSON.stringify({ purposes, instances: [instance], presets: [] }));
  });
  await new Promise<void>((r) => selector.listen(0, "127.0.0.1", r));
  fs.mkdirSync(path.join(tmpHome, ".localllm"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpHome, ".localllm", "config.json"),
    JSON.stringify({
      mainLLM: { providerType: "vllm", baseUrl: homeUrl, model: "mock-model", contextWindow: 262_144 },
      modelCapabilities: { "mock-model": { tier: "T2", contextWindow: 262_144 } },
      modelSelector: { url: `http://127.0.0.1:${(selector.address() as AddressInfo).port}`, token: "test-token" },
    }),
  );
});

afterAll(async () => {
  await home.close();
  await design.close();
  selector.closeAllConnections();
  selector.close();
  for (const dir of [tmpHome, workspace]) fs.rmSync(dir, { recursive: true, force: true });
});

describe("E2E — 計画に沿ったモデルの切り替え", () => {
  it("用途付きの ToDo の間だけ design 用のモデルで進め、終わればホームへ戻る", async () => {
    const r = await runApp(["ROUTE-E2E 設計して", "/quit"]);
    const diag = `exit=${r.code}\n${r.out}\nselector: ${selectorCalls.join(", ")}`;
    expect(r.code, diag).toBe(0);
    expect(r.out, diag).toContain("HOME-FINAL");
    expect(r.out, diag).not.toContain("MOCK-FALLBACK");
    // ホーム → design → ホームの順
    expect(design.chatRequests.length, diag).toBe(1);
    // ホームには本体の呼び出し 2 回のほか、 依頼の終わりの脇の呼び出し (引き継ぎ文書の更新) も届く。 戻った後なのでホームでよい
    expect(home.chatRequests.length, diag).toBeGreaterThanOrEqual(2);
    expect(r.out.indexOf("DESIGN-DONE"), diag).toBeLessThan(r.out.indexOf("ホームのモデルへ戻りました"));
    expect(r.out.indexOf("ホームのモデルへ戻りました"), diag).toBeLessThan(r.out.indexOf("HOME-FINAL"));
    expect(r.out, diag).toContain("「設計する」を design のモデル (設計用のモデル) で進めます");
    expect(r.out, diag).toContain("ホームのモデルへ戻りました");
    expect(selectorCalls, diag).toContain("POST /api/v1/instances");
    // 切り替え先のモデルにも、 同じ system prompt と履歴の前方が送られている (前方一致を保つ)
    expect(design.chatRequests[0]?.messages[0], diag).toEqual(home.chatRequests[0]?.messages[0]);
  }, 180_000);
});
