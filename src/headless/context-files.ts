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
  /** `path#見出し`: Markdown の見出しを含む節だけを載せる */
  heading?: string;
}

/**
 * `path`・`path:開始-終了`・`path#見出し` を分ける。 Windows のドライブ文字 (`C:\...`) は行範囲と見なさない。
 * 見出し指定は、 オーケストレーターが設計書の行番号を推測して外す (2026-12-14 実運用で 4/5 回) のを防ぐため。
 */
export function parseContextFileSpec(raw: string): ContextFileSpec | string {
  const trimmed = raw.trim();
  if (!trimmed) return "context file の指定が空です。";
  const hashAt = trimmed.lastIndexOf("#");
  if (hashAt > 0) {
    const heading = trimmed.slice(hashAt + 1).trim();
    if (!heading) return `context file の見出し指定が空です: ${trimmed}`;
    return { raw: trimmed, filePath: trimmed.slice(0, hashAt), heading };
  }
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

/** Markdown の見出し行を探し、 次の同じ高さ以上の見出しの手前までを返す (1 始まりの行番号)。 */
export function findHeadingSection(
  lines: string[],
  query: string,
): { from: number; to: number } | { headings: string[] } {
  const q = query.toLowerCase();
  const headingRe = /^(#{1,6})\s+(.*)$/;
  let inFence = false;
  const heads: Array<{ line: number; level: number; text: string }> = [];
  lines.forEach((ln, i) => {
    if (/^\s*```/.test(ln)) inFence = !inFence;
    if (inFence) return;
    const m = headingRe.exec(ln);
    if (m) heads.push({ line: i + 1, level: (m[1] as string).length, text: (m[2] as string).trim() });
  });
  const hit = heads.find((h) => h.text.toLowerCase().includes(q));
  if (!hit) return { headings: heads.map((h) => `${"#".repeat(h.level)} ${h.text}`) };
  const next = heads.find((h) => h.line > hit.line && h.level <= hit.level);
  return { from: hit.line, to: next ? next.line - 1 : lines.length };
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
    let spec = parseContextFileSpec(rawSpec);
    if (typeof spec === "string") return { error: spec };
    // `#` を含むファイル名そのものが実在するなら、 見出し指定ではなくファイル名として扱う
    if (spec.heading !== undefined) {
      const whole = path.isAbsolute(spec.raw) ? spec.raw : path.resolve(root, spec.raw);
      if (fs.existsSync(whole) && fs.statSync(whole).isFile()) spec = { raw: spec.raw, filePath: spec.raw };
    }
    const abs = path.isAbsolute(spec.filePath) ? spec.filePath : path.resolve(root, spec.filePath);
    if (!isInside(root, abs)) {
      return { error: `context file が作業フォルダの外です: ${spec.raw}（作業フォルダ: ${root}）` };
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return { error: `context file が見つかりません: ${spec.raw}` };
    }
    const lines = fs.readFileSync(abs, "utf-8").replace(/\r\n/g, "\n").split("\n");
    const notes: string[] = [];
    let from = spec.startLine ?? 1;
    let to = Math.min(spec.endLine ?? lines.length, lines.length);
    if (spec.heading !== undefined) {
      const found = findHeadingSection(lines, spec.heading);
      if ("headings" in found) {
        const list = found.headings.slice(0, 40).join(" / ");
        return {
          error: `context file に見出し「${spec.heading}」がありません: ${spec.raw}（あるのは: ${list || "見出しなし"}）`,
        };
      }
      from = found.from;
      to = found.to;
    } else if (spec.startLine !== undefined) {
      // 行番号の推測外れで空の範囲を黙って渡さない (2026-12-14: 228 行の設計書に L235- を指定し、仕様が空のまま渡った)
      if (spec.startLine > lines.length) {
        return {
          error: `context file の行範囲 ${spec.raw} がファイルの行数 (${lines.length} 行) を超えています。実際の行番号を確かめるか、Markdown なら path#見出し で指定してください。`,
        };
      }
      if ((spec.endLine ?? 0) > lines.length) {
        notes.push(`指定の終わり L${spec.endLine} がファイルの最終行を超えたため L${lines.length} までにしました`);
      }
    }
    let body = lines
      .slice(from - 1, to)
      .map((ln, i) => `${String(from + i).padStart(5, " ")}\t${ln}`)
      .join("\n");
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
    const range =
      spec.heading !== undefined
        ? ` #${spec.heading} L${from}-L${to}`
        : spec.startLine
          ? ` L${from}-L${to}`
          : ` (${lines.length} lines)`;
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
