import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseContextFileSpec } from "../../src/headless/context-files.js";
import {
  runVerifyCommand,
  summarizeVerifyOutput,
  VERIFY_OUTPUT_HEAD_CHARS,
  VERIFY_OUTPUT_TAIL_CHARS,
} from "../../src/headless/verify-command.js";

// docs/headless-worker-efficiency-design.md §4.2 / §4.4
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("検証コマンドの実行器", () => {
  it("作業フォルダで実行し、 終了コードと stdout/stderr を返す", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-"));
    dirs.push(dir);
    const ok = await runVerifyCommand(
      `node -e "process.stdout.write(process.cwd()); process.stderr.write(' ERR')"`,
      dir,
      30_000,
    );
    expect(ok.exitCode).toBe(0);
    expect(ok.timedOut).toBe(false);
    expect(ok.output.toLowerCase()).toContain(fs.realpathSync(dir).toLowerCase());
    expect(ok.output).toContain("ERR");
    const ng = await runVerifyCommand(`node -e "process.exit(3)"`, dir, 30_000);
    expect(ng.exitCode).toBe(3);
  });

  it("タイムアウトしたら止めて timedOut を返す", async () => {
    const res = await runVerifyCommand(`node -e "setTimeout(() => {}, 60000)"`, os.tmpdir(), 300);
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).toBeNull();
    expect(res.output).toContain("止めました");
  });

  it("長い出力は先頭と末尾を残して中略する", () => {
    const text = `HEAD${"x".repeat(50_000)}TAIL`;
    const s = summarizeVerifyOutput(text);
    expect(s.startsWith("HEAD")).toBe(true);
    expect(s.endsWith("TAIL")).toBe(true);
    expect(s).toContain("中略");
    expect(s.length).toBeLessThan(VERIFY_OUTPUT_HEAD_CHARS + VERIFY_OUTPUT_TAIL_CHARS + 100);
    expect(summarizeVerifyOutput("short")).toBe("short");
  });
});

describe("事前読込の指定の解釈", () => {
  it("行範囲を分け、 Windows のドライブ文字は行範囲と見なさない", () => {
    expect(parseContextFileSpec("src/a.rs:10-20")).toMatchObject({ filePath: "src/a.rs", startLine: 10, endLine: 20 });
    expect(parseContextFileSpec("C:\\repo\\a.rs")).toMatchObject({ filePath: "C:\\repo\\a.rs" });
    expect(parseContextFileSpec("C:\\repo\\a.rs:1-2")).toMatchObject({ filePath: "C:\\repo\\a.rs", startLine: 1 });
    expect(typeof parseContextFileSpec("a.rs:5-2")).toBe("string");
    expect(typeof parseContextFileSpec("  ")).toBe("string");
  });
});
