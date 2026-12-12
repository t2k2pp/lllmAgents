/**
 * 期待出力検証モジュール。
 * 既存 federated_delegate と同じ検証軸（存在・最小バイト数・ファイル内正規表現・応答正規表現）を提供する。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ExpectedOutputSpec, ValidationReport } from "./types.js";

function hasAnyExpectation(expected?: ExpectedOutputSpec): expected is ExpectedOutputSpec {
  if (!expected) return false;
  return Boolean(
    expected.expectedFilePath ||
      expected.expectedFileContains ||
      expected.expectedResponseContains ||
      expected.expectedMinBytes !== undefined,
  );
}

/**
 * ワーカーの応答と成果物ファイルを期待仕様に対して検証する。
 * 相対の expectedFilePath は baseDir（既定は process.cwd()）基準で解決する。
 */
export function validateExpectedOutput(
  workerResponse: string,
  expected?: ExpectedOutputSpec,
  baseDir?: string,
): ValidationReport {
  if (!hasAnyExpectation(expected)) {
    return { checked: false, passed: true, reasons: [] };
  }

  const reasons: string[] = [];
  if (expected.expectedFilePath) {
    const resolved = baseDir
      ? path.resolve(baseDir, expected.expectedFilePath)
      : path.resolve(expected.expectedFilePath);
    if (!fs.existsSync(resolved)) {
      reasons.push(`expected_file_path not found: ${resolved}`);
    } else {
      const stat = fs.statSync(resolved);
      if (expected.expectedMinBytes !== undefined && stat.size < expected.expectedMinBytes) {
        reasons.push(`expected_file is ${stat.size} bytes, less than expected_min_bytes=${expected.expectedMinBytes}`);
      }
      if (expected.expectedFileContains) {
        const content = fs.readFileSync(resolved, "utf-8");
        try {
          const re = new RegExp(expected.expectedFileContains);
          if (!re.test(content)) {
            reasons.push(`expected_file_contains pattern "${expected.expectedFileContains}" not matched`);
          }
        } catch (err) {
          reasons.push(`invalid regex for expected_file_contains: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  } else if (expected.expectedFileContains || expected.expectedMinBytes !== undefined) {
    reasons.push("expected_file_path is required when expected_file_contains or expected_min_bytes is specified");
  }

  if (expected.expectedResponseContains) {
    try {
      const re = new RegExp(expected.expectedResponseContains);
      if (!re.test(workerResponse)) {
        reasons.push(
          `expected_response_contains pattern "${expected.expectedResponseContains}" not in worker response`,
        );
      }
    } catch (err) {
      reasons.push(`invalid regex for expected_response_contains: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    checked: true,
    passed: reasons.length === 0,
    reasons,
  };
}

/** ワーカーへ期待出力の制約を明示するプロンプト断片を生成する。 */
export function buildExpectedConstraintsPrompt(expected?: ExpectedOutputSpec): string {
  if (!expected) return "";
  const constraints: string[] = [];
  if (expected.expectedFilePath) {
    constraints.push(`Create or update the file at: ${expected.expectedFilePath}`);
  }
  if (expected.expectedFileContains) {
    constraints.push(`Ensure the file content matches regex: /${expected.expectedFileContains}/`);
  }
  if (expected.expectedResponseContains) {
    constraints.push(`Include regex match in your final response: /${expected.expectedResponseContains}/`);
  }
  if (expected.expectedMinBytes !== undefined) {
    constraints.push(`Ensure the file size is at least ${expected.expectedMinBytes} bytes`);
  }
  if (constraints.length === 0) return "";
  return `\n\n# Expected Output Constraints\n${constraints.map((c) => `- ${c}`).join("\n")}`;
}
