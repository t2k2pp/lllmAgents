import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildExpectedConstraintsPrompt, validateExpectedOutput } from "../../src/headless/output-validator.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localllm-validator-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("validateExpectedOutput", () => {
  it("期待出力が未指定のときは checked: false / passed: true を返す", () => {
    expect(validateExpectedOutput("hello")).toEqual({ checked: false, passed: true, reasons: [] });
    expect(validateExpectedOutput("hello", {})).toEqual({ checked: false, passed: true, reasons: [] });
  });

  it("baseDir 基準の相対パス・最小バイト数・ファイル内正規表現・応答正規表現を検証できる", () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, "out.txt"), "export function main() { return 42; }\n", "utf-8");

    const pass = validateExpectedOutput(
      "COMPLETED: out.txt",
      {
        expectedFilePath: "out.txt",
        expectedFileContains: "function main\\(",
        expectedResponseContains: "^COMPLETED:",
        expectedMinBytes: 10,
      },
      dir,
    );
    expect(pass).toEqual({ checked: true, passed: true, reasons: [] });
  });

  it("ファイル未存在・バイト数不足・正規表現不一致・不正正規表現を安全に fail として返す", () => {
    const dir = makeTempDir();
    const missing = validateExpectedOutput(
      "done",
      { expectedFilePath: "missing.txt", expectedResponseContains: "[unclosed" },
      dir,
    );
    expect(missing.checked).toBe(true);
    expect(missing.passed).toBe(false);
    expect(missing.reasons.some((r) => r.includes("expected_file_path not found"))).toBe(true);
    expect(missing.reasons.some((r) => r.includes("invalid regex for expected_response_contains"))).toBe(true);

    const smallFile = path.join(dir, "small.txt");
    fs.writeFileSync(smallFile, "hi", "utf-8");
    const failedContent = validateExpectedOutput("nope", {
      expectedFilePath: smallFile,
      expectedMinBytes: 100,
      expectedFileContains: "missing_token",
    });
    expect(failedContent.passed).toBe(false);
    expect(failedContent.reasons).toHaveLength(2);
  });

  it("buildExpectedConstraintsPrompt は制約が指定されたときだけプロンプト断片を生成する", () => {
    expect(buildExpectedConstraintsPrompt(undefined)).toBe("");
    const text = buildExpectedConstraintsPrompt({
      expectedFilePath: "a.ts",
      expectedMinBytes: 20,
    });
    expect(text).toContain("Expected Output Constraints");
    expect(text).toContain("a.ts");
    expect(text).toContain("20 bytes");
  });
});
