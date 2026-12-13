/**
 * 事前読込 (`--context-file` / `context_files`)。 指定ファイルを最初の依頼に行番号付きで載せ、 冒頭の探索ターンを省く。
 * 設計: docs/headless-worker-efficiency-design.md §4.4
 */

import * as fs from "node:fs";
import * as path from "node:path";

export const CONTEXT_FILE_MAX_CHARS = 120_000;
export const CONTEXT_TOTAL_MAX_CHARS = 400_000;

export interface ContextFileSpec {
  /** 指定どおりの文字列 (見出しに使う) */
  raw: string;
  filePath: string;
  startLine?: number;
  endLine?: number;
}

/** `path` または `path:開始-終了` を分ける。 Windows のドライブ文字 (`C:\...`) は行範囲と見なさない。 */
export function parseContextFileSpec(raw: string): ContextFileSpec | string {
  const trimmed = raw.trim();
  if (!trimmed) return "context file の指定が空です。";
  const m = /^(.*):(\d+)-(\d+)$/.exec(trimmed);
  if (m?.[1]) {
    const startLine = Number(m[2]);
    const endLine = Number(m[3]);
    if (startLine < 1 || endLine < startLine) {
      return `context file の行範囲が不正です: ${trimmed}（開始は 1 以上、終了は開始以上）`;
    }
    return { raw: trimmed, filePath: m[1], startLine, endLine };
  }
  return { raw: trimmed, filePath: trimmed };
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * 指定ファイルを読み、 最初の依頼の前に置く文章を返す。 作業フォルダの外・存在しないものはエラー文を返す。
 */
export function buildContextFilesBlock(specs: string[], root: string): { text: string } | { error: string } {
  if (specs.length === 0) return { text: "" };
  const sections: string[] = [];
  let total = 0;
  for (const rawSpec of specs) {
    const spec = parseContextFileSpec(rawSpec);
    if (typeof spec === "string") return { error: spec };
    const abs = path.isAbsolute(spec.filePath) ? spec.filePath : path.resolve(root, spec.filePath);
    if (!isInside(root, abs)) {
      return { error: `context file が作業フォルダの外です: ${spec.raw}（作業フォルダ: ${root}）` };
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return { error: `context file が見つかりません: ${spec.raw}` };
    }
    const lines = fs.readFileSync(abs, "utf-8").replace(/\r\n/g, "\n").split("\n");
    const from = spec.startLine ?? 1;
    const to = Math.min(spec.endLine ?? lines.length, lines.length);
    let body = lines
      .slice(from - 1, to)
      .map((ln, i) => `${String(from + i).padStart(5, " ")}\t${ln}`)
      .join("\n");
    const notes: string[] = [];
    if (body.length > CONTEXT_FILE_MAX_CHARS) {
      body = body.slice(0, CONTEXT_FILE_MAX_CHARS);
      notes.push(
        `1 ファイルの上限 ${CONTEXT_FILE_MAX_CHARS} 字で切りました。続きが要るときは file_read で読んでください`,
      );
    }
    if (total + body.length > CONTEXT_TOTAL_MAX_CHARS) {
      body = body.slice(0, Math.max(0, CONTEXT_TOTAL_MAX_CHARS - total));
      notes.push(
        `事前読込の合計上限 ${CONTEXT_TOTAL_MAX_CHARS} 字で切りました。続きが要るときは file_read で読んでください`,
      );
    }
    total += body.length;
    const range = spec.startLine ? ` L${from}-L${to}` : ` (${lines.length} lines)`;
    sections.push(
      `### ${abs}${range}\n\`\`\`\n${body}\n\`\`\`${notes.length > 0 ? `\n(注: ${notes.join("。 ")})` : ""}`,
    );
  }
  return {
    text:
      "## 事前に読み込んだファイル（ハーネスが file_read と同じ行番号形式で載せた内容。読み直す必要はない）\n\n" +
      `${sections.join("\n\n")}\n\n---\n\n`,
  };
}
