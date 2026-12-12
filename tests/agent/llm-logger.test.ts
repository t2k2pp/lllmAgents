import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LLMLogger } from "../../src/agent/llm-logger.js";

// docs/async-surface-permission-delivery-design.md 5.5 — jsonl レコードに roomId/surface が
// 書き込み時に注入されることを検証する。 os.homedir() を一時ディレクトリへ隔離して実ホームを汚さない。
const realHome = process.env.HOME;
const realUserProfile = process.env.USERPROFILE;
let tmpHome: string;

beforeAll(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "llmlog-home-"));
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
});

afterAll(() => {
  if (realHome !== undefined) process.env.HOME = realHome;
  else delete process.env.HOME;
  if (realUserProfile !== undefined) process.env.USERPROFILE = realUserProfile;
  else delete process.env.USERPROFILE;
  try {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function readEntries(logger: LLMLogger): Array<Record<string, unknown>> {
  const raw = fs.readFileSync(logger.getFilePath(), "utf-8").trim();
  return raw ? raw.split("\n").map((l) => JSON.parse(l)) : [];
}

describe("LLMLogger 文脈タグ (roomId/surface)", () => {
  it("setContext した値が request/response/tool_result の全レコードに入る", () => {
    const sid = "ctx-" + Math.random().toString(36).slice(2);
    const logger = new LLMLogger("main", sid);
    logger.setContext(() => ({ roomId: "B", surface: "discord" }));

    logger.nextTurn();
    logger.logRequest([{ role: "user", content: "hi" }], "m", []);
    logger.logResponse({ model: "m", text: "yo" });
    logger.logToolResult({
      toolCallId: "t1",
      toolName: "file_write",
      rawArguments: "{}",
      output: "",
      success: true,
      durationMs: 1,
    });

    const entries = readEntries(logger);
    expect(entries.map((e) => e.type)).toEqual(["request", "response", "tool_result"]);
    for (const e of entries) {
      expect(e.roomId).toBe("B");
      expect(e.surface).toBe("discord");
    }
  });

  it("Room C / slack も同じ経路で記録される (3面に分岐なし)", () => {
    const sid = "ctxC-" + Math.random().toString(36).slice(2);
    const logger = new LLMLogger("main", sid);
    logger.setContext(() => ({ roomId: "C", surface: "slack" }));
    logger.nextTurn();
    logger.logRequest([], "m");
    logger.logToolResult({
      toolCallId: "t1",
      toolName: "bash",
      rawArguments: "{}",
      output: "",
      success: true,
      durationMs: 1,
    });
    for (const e of readEntries(logger)) {
      expect(e.roomId).toBe("C");
      expect(e.surface).toBe("slack");
    }
  });

  it("プロバイダは書き込み時に評価される (run 中の Room/surface 変化を追従)", () => {
    const sid = "ctx2-" + Math.random().toString(36).slice(2);
    const logger = new LLMLogger("main", sid);
    let cur = { roomId: "A", surface: "cli" };
    logger.setContext(() => cur);

    logger.nextTurn();
    logger.logRequest([], "m");
    cur = { roomId: "B", surface: "discord" }; // 次の書き込み前に切り替え
    logger.logResponse({ model: "m" });

    const [req, res] = readEntries(logger);
    expect(req.roomId).toBe("A");
    expect(req.surface).toBe("cli");
    expect(res.roomId).toBe("B");
    expect(res.surface).toBe("discord");
  });

  it("setContext 無し / 未タグ Room では roomId・surface を出さない (後方互換)", () => {
    const sid = "ctx3-" + Math.random().toString(36).slice(2);
    const logger = new LLMLogger("main", sid);
    logger.nextTurn();
    logger.logRequest([], "m");
    // setContext しても roomId 未設定なら省かれる
    logger.setContext(() => ({ surface: "cli" }));
    logger.logResponse({ model: "m" });

    const [req, res] = readEntries(logger);
    expect("roomId" in req).toBe(false);
    expect("surface" in req).toBe(false);
    expect("roomId" in res).toBe(false); // undefined は JSON に出ない
    expect(res.surface).toBe("cli");
  });
});

describe("LLMLogger privacy / capacity", () => {
  it("機密キーと既知のtoken形式をマスクする", () => {
    const logger = new LLMLogger("privacy", "redact", { logsDir: tmpHome });
    logger.nextTurn();
    logger.logRequest([{ role: "user", content: "Bearer abc.def.ghi", apiKey: "plain-secret" }], "m", [
      { headers: { authorization: "Bearer another-secret" } },
    ]);
    const raw = fs.readFileSync(logger.getFilePath(), "utf-8");
    expect(raw).not.toContain("abc.def.ghi");
    expect(raw).not.toContain("plain-secret");
    expect(raw).not.toContain("another-secret");
    expect(raw).toContain("[REDACTED]");
    logger.logResponse({ model: "m", tokensIn: 12, tokensOut: 7 });
    const response = readEntries(logger).at(-1);
    expect(response?.tokensIn).toBe(12);
    expect(response?.tokensOut).toBe(7);
  });

  it("連続requestではmessagesとtoolsの重複を保存しない", () => {
    const logger = new LLMLogger("delta", "delta", { logsDir: tmpHome });
    const first = [{ role: "user", content: "one" }];
    const tools = [{ name: "read" }];
    logger.logRequest(first, "m", tools);
    logger.logRequest([...first, { role: "assistant", content: "two" }], "m", tools);
    const [a, b] = readEntries(logger);
    expect(a.messages).toHaveLength(1);
    expect(a.messageOffset).toBe(0);
    expect(a.tools).toEqual(tools);
    expect(b.messages).toHaveLength(1);
    expect(b.messageOffset).toBe(1);
    expect("tools" in b).toBe(false);
  });

  it("既存メッセージが書き換わったら、 最初に食い違った位置から記録する (キャッシュ破壊の可視化)", () => {
    const logger = new LLMLogger("rewrite", "rewrite", { logsDir: tmpHome });
    const sys = { role: "system", content: "S" };
    logger.logRequest([sys, { role: "user", content: "one" }, { role: "tool", content: "R1" }], "m");
    // 件数は増えたが、 index 2 が書き換わっている (忘却のトゥームストーン化など)
    logger.logRequest(
      [
        sys,
        { role: "user", content: "one" },
        { role: "tool", content: "[忘却済み]" },
        { role: "user", content: "two" },
      ],
      "m",
    );
    const [, b] = readEntries(logger);
    expect(b.messageOffset).toBe(2);
    expect(b.messages).toEqual([
      { role: "tool", content: "[忘却済み]" },
      { role: "user", content: "two" },
    ]);
  });

  it("サーバが報告したキャッシュ再利用数を response に記録する", () => {
    const logger = new LLMLogger("cached", "cached", { logsDir: tmpHome });
    logger.logResponse({ model: "m", tokensIn: 1000, tokensCached: 900 });
    const [r] = readEntries(logger);
    expect(r.tokensCached).toBe(900);
  });

  it("末尾に足しただけなら prefix_break を記録しない", () => {
    const logger = new LLMLogger("pb-ok", "pb-ok", { logsDir: tmpHome });
    const sys = { role: "system", content: "S" };
    logger.logRequest([sys, { role: "user", content: "one" }], "m", [{ name: "t" }]);
    const info = logger.logRequest([sys, { role: "user", content: "one" }, { role: "tool", content: "R" }], "m", [
      { name: "t" },
    ]);
    expect(logger.logPrefixBreak(info, [])).toBe(false);
    expect(readEntries(logger).some((e) => e.type === "prefix_break")).toBe(false);
  });

  it("理由の無い前方の書き換えは unexpected として記録し true を返す", () => {
    const logger = new LLMLogger("pb-bad", "pb-bad", { logsDir: tmpHome });
    logger.logRequest(
      [
        { role: "system", content: "S 10:00:00" },
        { role: "user", content: "one" },
      ],
      "m",
    );
    const info = logger.logRequest(
      [
        { role: "system", content: "S 10:00:05" },
        { role: "user", content: "one" },
        { role: "tool", content: "R" },
      ],
      "m",
    );
    expect(logger.logPrefixBreak(info, [])).toBe(true);
    const pb = readEntries(logger).find((e) => e.type === "prefix_break");
    expect(pb).toMatchObject({ messageOffset: 0, previousTotal: 2, unexpected: true, reasons: [] });
  });

  it("忘却・圧縮など理由の申告がある書き換えは記録するが unexpected にしない", () => {
    const logger = new LLMLogger("pb-known", "pb-known", { logsDir: tmpHome });
    const sys = { role: "system", content: "S" };
    logger.logRequest([sys, { role: "tool", content: "long result" }], "m");
    const info = logger.logRequest([sys, { role: "tool", content: "[忘却済み]" }], "m");
    expect(logger.logPrefixBreak(info, ["replace"])).toBe(false);
    const pb = readEntries(logger).find((e) => e.type === "prefix_break");
    expect(pb).toMatchObject({ messageOffset: 1, unexpected: false, reasons: ["replace"] });
  });

  it("tools 定義の変化も prefix_break として記録する", () => {
    const logger = new LLMLogger("pb-tools", "pb-tools", { logsDir: tmpHome });
    const msgs = [{ role: "system", content: "S" }];
    logger.logRequest(msgs, "m", [{ name: "a" }]);
    const info = logger.logRequest(msgs, "m", [{ name: "a" }, { name: "b" }]);
    expect(info.toolsChanged).toBe(true);
    logger.logPrefixBreak(info, []);
    expect(readEntries(logger).find((e) => e.type === "prefix_break")).toMatchObject({ toolsChanged: true });
  });

  it("単一ファイル上限に達したら log_limit に行き先を残して続きのファイルへ書く", () => {
    const logger = new LLMLogger("cap", "cap", { logsDir: tmpHome, maxFileBytes: 600 });
    const first = logger.getFilePath();
    logger.logResponse({ model: "m", text: "x".repeat(300) });
    logger.logResponse({ model: "m", text: "y".repeat(300) });
    logger.logResponse({ model: "m", text: "z".repeat(300) });
    const raw = fs.readFileSync(first, "utf-8");
    expect(Buffer.byteLength(raw, "utf-8")).toBeLessThanOrEqual(600);
    expect(raw).toContain('"type":"log_limit"');
    expect(raw).toContain('"continuedIn":"cap_cap.2.jsonl"');
    expect(raw).not.toContain("yyy");
    // 捨てずに続きのファイルへ
    const second = path.join(tmpHome, "cap_cap.2.jsonl");
    expect(fs.readFileSync(second, "utf-8")).toContain("yyy");
    expect(fs.readFileSync(second, "utf-8")).toContain('"continuedIn":"cap_cap.3.jsonl"');
    expect(path.basename(logger.getFilePath())).toBe("cap_cap.3.jsonl");
    expect(fs.readFileSync(logger.getFilePath(), "utf-8")).toContain("zzz");
  });

  it("上限を超える 1 行でも空のファイルには書き、続きのファイルを増やし続けない", () => {
    const logger = new LLMLogger("big", "big", { logsDir: tmpHome, maxFileBytes: 100 });
    logger.logResponse({ model: "m", text: "q".repeat(500) });
    expect(path.basename(logger.getFilePath())).toBe("big_big.jsonl");
    expect(fs.readFileSync(logger.getFilePath(), "utf-8")).toContain("qqq");
  });

  it("同じ sid で作り直したときは最後の続きのファイルから書く", () => {
    const a = new LLMLogger("re", "re", { logsDir: tmpHome, maxFileBytes: 400 });
    a.logResponse({ model: "m", text: "a".repeat(300) });
    a.logResponse({ model: "m", text: "b".repeat(300) });
    const b = new LLMLogger("re", "re", { logsDir: tmpHome, maxFileBytes: 400 });
    expect(path.basename(b.getFilePath())).toBe("re_re.2.jsonl");
  });

  it("文脈の cwd を各行に入れる", () => {
    const logger = new LLMLogger("ctx", "ctx", { logsDir: tmpHome });
    logger.setContext(() => ({ surface: "mcp", cwd: "C:/work" }));
    logger.logRunResult({ command: "ask", ok: true, durationMs: 1 });
    const line = JSON.parse(fs.readFileSync(logger.getFilePath(), "utf-8").trim());
    expect(line).toMatchObject({ type: "run_result", surface: "mcp", cwd: "C:/work", ok: true });
  });
});
