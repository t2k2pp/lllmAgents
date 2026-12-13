import * as fs from "node:fs";
import type { ToolHandler, ToolResult } from "../tool-registry.js";
import { createSharedWorkspace, resolveWorkspacePath } from "../../agent/workspace-context.js";
import { applyLineEnding, describeLineEnding, detectLineEnding, toLF } from "../line-endings.js";

export const fileEditTool: ToolHandler = {
  name: "file_edit",
  definition: {
    type: "function",
    function: {
      name: "file_edit",
      description:
        "ファイル内の文字列を置換して部分編集する。old_string がファイル内で一意であることが前提。\n" +
        "[使うべき場面] 数行〜数十行の修正。Read で確認した直後の編集。\n" +
        "[使うべきでない] (1) ファイル全体の置換 → file_write の方が確実。 " +
        "(2) Read していないファイル → 内容を知らずに old_string を当てるのは無理。先に file_read。\n" +
        "[よくある誤用] (a) 空白・タブの違いで old_string が一致しない → file_read の表示をそのままコピーして指定 (改行は LF で書けばよい。 CRLF のファイルも CRLF を保って書き込む)。 " +
        "(b) 同じ文字列が複数箇所 → replace_all=true、または前後を含めて一意化。 " +
        "[副次情報] 失敗時はファイル現状を添付。同ファイルで連続失敗時は file_write 推奨に切り替えて。",
      parameters: {
        type: "object",
        properties: {
          file_path: {
            type: "string",
            description: "編集するファイルの絶対パス",
          },
          old_string: {
            type: "string",
            description: "置換する元のテキスト（ファイル内で一意であること）",
          },
          new_string: {
            type: "string",
            description: "置換後のテキスト",
          },
          replace_all: {
            type: "boolean",
            description: "全ての出現箇所を置換する場合true（デフォルト: false）",
          },
        },
        required: ["file_path", "old_string", "new_string"],
      },
    },
  },
  async execute(params: Record<string, unknown>, context): Promise<ToolResult> {
    const filePath = resolveWorkspacePath(context?.workspace ?? createSharedWorkspace(), params.file_path as string);
    if (params.edits !== undefined) {
      return executeBatchEdit(filePath, params);
    }
    // 照合は LF に揃えて行い、 書き戻しでファイルの改行コードに戻す (docs/file-tools-line-endings.md)。
    // モデルには \r が見えないので、 CRLF のファイルでは複数行の old_string が一致しなかった
    // (2026-10-18 myppt: git checkout で CRLF 化した main.js への file_edit が連続失敗)
    const oldString = toLF(params.old_string as string);
    const newString = toLF(params.new_string as string);
    const replaceAll = (params.replace_all as boolean) ?? false;

    if (!fs.existsSync(filePath)) {
      return { success: false, output: "", error: `File not found: ${filePath}` };
    }

    const rawContent = fs.readFileSync(filePath, "utf-8");
    const lineEnding = detectLineEnding(rawContent);
    const beforeContent = toLF(rawContent);
    const occurrences = beforeContent.split(oldString).length - 1;

    if (occurrences === 0) {
      // ファイルの現在の内容を添付してモデルの次の判断を助ける
      const lineCount = beforeContent.split("\n").length;
      const preview = beforeContent.length > 1500 ? beforeContent.slice(0, 1500) + "\n...(truncated)" : beforeContent;
      return {
        success: false,
        output: `ファイルの現在の内容 (${lineCount}行):\n${preview}`,
        error:
          "old_string not found in file. 正しい文字列で再試行するか、file_writeでファイル全体を書き直してください。",
      };
    }

    if (!replaceAll && occurrences > 1) {
      // P0-B: 重複箇所の場所を行番号 + ±2 行コンテキストで示し、 一意化を即座に判断できるようにする。
      // T50/T53/T98 のような「同じ duplicate-error を 3 回繰り返す」 失敗パターンの対策。
      const matchPreview = formatDuplicateMatches(beforeContent, oldString);
      return {
        success: false,
        output: matchPreview,
        error: `old_string found ${occurrences} times. Use replace_all=true or provide a more unique string.`,
      };
    }

    const content = replaceAll
      ? beforeContent.split(oldString).join(newString)
      : beforeContent.replace(oldString, newString);

    fs.writeFileSync(filePath, applyLineEnding(content, lineEnding.eol), "utf-8");
    const replacedCount = replaceAll ? occurrences : 1;
    // Phase 5-C1: 副次情報の標準同梱
    const stat = fs.statSync(filePath);
    const totalLines = content.split("\n").length;
    // P0-B: 編集箇所 ±20 行のスニペットを同梱して、 直後の file_read を不要にする。
    // 観測ログでは file_edit 直後に同じファイルを read し直す行動が頻発 (15-15 セッションで app.js を 22 回読込)。
    const editedSnippet = formatEditedSnippet(beforeContent, content, oldString, newString, replaceAll);
    const eolNote = describeLineEnding(lineEnding);
    const meta =
      `[file_edit] replaced ${replacedCount} occurrence(s) in ${filePath} | ${stat.size} bytes | ${totalLines} lines | mtime=${stat.mtime.toISOString()}` +
      `${eolNote ? ` | ${eolNote}` : ""}\n\n` +
      editedSnippet +
      "\n\n[ハーネス] 編集箇所のコンテキストは上記スニペットに含まれています。 同じファイルを直後に file_read で読み直す必要はありません。 別箇所を見たい時のみ file_read を使ってください。";
    return {
      success: true,
      output: meta,
      userDisplay: {
        type: "edit-diff",
        filePath,
        oldString,
        newString,
        occurrences: replacedCount,
      },
    };
  },
};

/**
 * `edits` 配列を受け付ける file_edit の定義 (名前は同じ file_edit)。 ヘッドレスのワーカーにだけ見せる。
 * 同じツール名のままにして、 権限・サンドボックス・worktree のパス書き換えなど既存の処理をそのまま通す。
 * docs/headless-worker-efficiency-design.md §4.3
 */
export const fileEditToolWithBatch: ToolHandler = {
  ...fileEditTool,
  definition: {
    type: "function",
    function: {
      name: "file_edit",
      description:
        "ファイル内の文字列を置換して部分編集する。old_string がファイル内で一意であることが前提。\n" +
        "[複数か所] 同じファイルの複数か所を直すときは old_string/new_string の代わりに edits 配列で 1 回にまとめる。 " +
        "前から順に適用し、 1 件でも当てはまらなければファイルは書き換えない (どれが失敗したかを返す)。\n" +
        "[使うべきでない] ファイル全体の置換 → file_write。 Read していないファイル → 先に file_read。\n" +
        "[よくある誤用] 空白・タブの違いで old_string が一致しない → file_read の表示をそのままコピー。 " +
        "同じ文字列が複数箇所 → replace_all=true か前後を含めて一意化。",
      parameters: {
        type: "object",
        properties: {
          file_path: { type: "string", description: "編集するファイルの絶対パス" },
          old_string: { type: "string", description: "置換する元のテキスト (1 か所だけ直すとき。ファイル内で一意)" },
          new_string: { type: "string", description: "置換後のテキスト (1 か所だけ直すとき)" },
          replace_all: { type: "boolean", description: "全ての出現箇所を置換する場合true（デフォルト: false）" },
          edits: {
            type: "array",
            description: "複数か所をまとめて直すときの置換の並び (old_string/new_string とは同時に使わない)",
            items: {
              type: "object",
              properties: {
                old_string: { type: "string" },
                new_string: { type: "string" },
                replace_all: { type: "boolean" },
              },
              required: ["old_string", "new_string"],
            },
          },
        },
        required: ["file_path"],
      },
    },
  },
};

interface BatchEditItem {
  oldString: string;
  newString: string;
  replaceAll: boolean;
}

function parseBatchEdits(params: Record<string, unknown>): BatchEditItem[] | string {
  if (params.old_string !== undefined || params.new_string !== undefined) {
    return "edits と old_string/new_string は同時に指定できません。どちらか一方にしてください。";
  }
  const raw = params.edits;
  if (!Array.isArray(raw) || raw.length === 0) {
    return "edits は 1 件以上の配列で指定してください。";
  }
  const items: BatchEditItem[] = [];
  for (let i = 0; i < raw.length; i++) {
    const e = raw[i] as Record<string, unknown> | null;
    if (!e || typeof e.old_string !== "string" || typeof e.new_string !== "string") {
      return `edits[${i}] には文字列の old_string と new_string が必要です。`;
    }
    if (e.old_string === "") {
      return `edits[${i}] の old_string が空です。`;
    }
    items.push({ oldString: toLF(e.old_string), newString: toLF(e.new_string), replaceAll: e.replace_all === true });
  }
  return items;
}

/** edits を前から順にメモリ上で適用し、 全件成功したときだけ書き込む。 */
function executeBatchEdit(filePath: string, params: Record<string, unknown>): ToolResult {
  const parsed = parseBatchEdits(params);
  if (typeof parsed === "string") {
    return { success: false, output: "", error: parsed };
  }
  if (!fs.existsSync(filePath)) {
    return { success: false, output: "", error: `File not found: ${filePath}` };
  }

  const rawContent = fs.readFileSync(filePath, "utf-8");
  const lineEnding = detectLineEnding(rawContent);
  const original = toLF(rawContent);
  let current = original;
  const snippets: string[] = [];

  for (let i = 0; i < parsed.length; i++) {
    const { oldString, newString, replaceAll } = parsed[i];
    const occurrences = current.split(oldString).length - 1;
    const label = `edits[${i}] (${i + 1}/${parsed.length})`;
    if (occurrences === 0) {
      const lineCount = current.split("\n").length;
      const preview = current.length > 1500 ? `${current.slice(0, 1500)}\n...(truncated)` : current;
      return {
        success: false,
        output: `${label} の old_string が見つかりません (先行する edits を適用した後の内容で照合しています)。\nファイルの現在の内容 (${lineCount}行):\n${preview}`,
        error: `${label}: old_string not found in file. ファイルは書き換えていません。 正しい文字列で edits 全体を再試行してください。`,
      };
    }
    if (!replaceAll && occurrences > 1) {
      return {
        success: false,
        output: formatDuplicateMatches(current, oldString),
        error: `${label}: old_string found ${occurrences} times. Use replace_all=true or provide a more unique string. ファイルは書き換えていません。`,
      };
    }
    const next = replaceAll ? current.split(oldString).join(newString) : current.replace(oldString, newString);
    snippets.push(`--- ${label} ---\n${formatEditedSnippet(current, next, oldString, newString, replaceAll, 5)}`);
    current = next;
  }

  fs.writeFileSync(filePath, applyLineEnding(current, lineEnding.eol), "utf-8");
  const stat = fs.statSync(filePath);
  const totalLines = current.split("\n").length;
  const eolNote = describeLineEnding(lineEnding);
  const output =
    `[file_edit] applied ${parsed.length} edit(s) in ${filePath} | ${stat.size} bytes | ${totalLines} lines | mtime=${stat.mtime.toISOString()}` +
    `${eolNote ? ` | ${eolNote}` : ""}\n\n` +
    snippets.join("\n\n") +
    "\n\n[ハーネス] 各編集箇所の前後は上記スニペットのとおりです。 同じファイルを直後に file_read で読み直す必要はありません。";
  return {
    success: true,
    output,
    userDisplay: {
      type: "edit-diff",
      filePath,
      oldString: parsed.map((e) => e.oldString).join("\n…\n"),
      newString: parsed.map((e) => e.newString).join("\n…\n"),
      occurrences: parsed.length,
    },
  };
}

/**
 * P0-B: 編集箇所 ±20 行のスニペットを返す。 直後の file_read を不要にするため。
 *
 * - 単数置換時: 編集後ファイルの該当箇所 + 前後 20 行
 * - 全件置換時: 最初の出現箇所周辺だけを示す (全部出すと冗長)
 */
function formatEditedSnippet(
  before: string,
  after: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  contextLines = 20,
): string {
  // before content のうち最初の oldString が現れる位置を行番号に変換
  const firstIdx = before.indexOf(oldString);
  if (firstIdx < 0) return "";
  const beforeUpToMatch = before.slice(0, firstIdx);
  const startLineInBefore = beforeUpToMatch.split("\n").length; // 1-indexed
  // after の行数換算では new_string の行数が old_string と異なる可能性
  // 編集後の同じ位置 (= 編集後ファイルでの先頭側 firstIdx 文字) から行番号取得
  const afterHead = after.slice(0, firstIdx);
  const startLineInAfter = afterHead.split("\n").length;
  const newLineCount = newString.split("\n").length;
  const endLineInAfter = startLineInAfter + newLineCount - 1;

  const afterLines = after.split("\n");
  const fromLine = Math.max(1, startLineInAfter - contextLines);
  const toLine = Math.min(afterLines.length, endLineInAfter + contextLines);
  const slice = afterLines.slice(fromLine - 1, toLine);
  const numbered = slice
    .map((ln, i) => {
      const lineNo = fromLine + i;
      const isEdited = lineNo >= startLineInAfter && lineNo <= endLineInAfter;
      const marker = isEdited ? ">" : " ";
      return `${marker} ${String(lineNo).padStart(5, " ")}\t${ln}`;
    })
    .join("\n");
  const header = replaceAll
    ? `[編集箇所スニペット (最初の出現位置周辺)] L${fromLine}-L${toLine} (編集前 L${startLineInBefore}~)`
    : `[編集箇所スニペット] L${fromLine}-L${toLine} (編集箇所: L${startLineInAfter}-L${endLineInAfter})`;
  return `${header}\n${numbered}`;
}

/**
 * P0-B: old_string が複数箇所マッチしたとき、 各マッチの行番号と前後 2 行を返す。
 * モデルが「どの箇所か」 を即座に区別して replace_all か一意化を判断できるようにする。
 */
function formatDuplicateMatches(content: string, oldString: string, contextLines = 2): string {
  const lines = content.split("\n");
  // oldString の各出現位置を文字オフセットで列挙
  const offsets: number[] = [];
  let from = 0;
  while (true) {
    const idx = content.indexOf(oldString, from);
    if (idx < 0) break;
    offsets.push(idx);
    from = idx + Math.max(1, oldString.length);
  }
  // 各オフセットを行番号に変換
  const matches = offsets.map((off) => {
    const head = content.slice(0, off);
    const startLine = head.split("\n").length;
    const oldLineCount = oldString.split("\n").length;
    return { startLine, endLine: startLine + oldLineCount - 1 };
  });
  // 各マッチを ±contextLines で表示 (上限 5 件まで、 残りは件数だけ)
  const shown = matches.slice(0, 5);
  const blocks = shown.map((m, i) => {
    const fromLine = Math.max(1, m.startLine - contextLines);
    const toLine = Math.min(lines.length, m.endLine + contextLines);
    const numbered = lines
      .slice(fromLine - 1, toLine)
      .map((ln, j) => {
        const lineNo = fromLine + j;
        const isMatch = lineNo >= m.startLine && lineNo <= m.endLine;
        const marker = isMatch ? ">" : " ";
        return `${marker} ${String(lineNo).padStart(5, " ")}\t${ln}`;
      })
      .join("\n");
    return `--- match #${i + 1}: L${m.startLine}-L${m.endLine} ---\n${numbered}`;
  });
  const remainder = matches.length > shown.length ? `\n... (and ${matches.length - shown.length} more match(es))` : "";
  return `[duplicate matches found at ${matches.length} location(s)]\n${blocks.join("\n\n")}${remainder}`;
}
