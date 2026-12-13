/**
 * ハーネスによる検証コマンドの実行 (`--verify-cmd`)。 ワーカーが完了したと答えた後に、 オーケストレーターが
 * 指定したコマンドを作業フォルダで実行し、 結果を返す。 モデルはコマンドを変えられない。
 * 設計: docs/headless-worker-efficiency-design.md §4.2
 */

import { execFileSync, spawn } from "node:child_process";

export const VERIFY_OUTPUT_HEAD_CHARS = 4_000;
export const VERIFY_OUTPUT_TAIL_CHARS = 8_000;

export interface VerifyRunResult {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** stdout と stderr をまとめ、 長ければ先頭と末尾だけ残した文字列 */
  output: string;
}

export type VerifyCommandRunner = (
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<VerifyRunResult>;

/** 長い出力は先頭 (最初のコンパイルエラーが出る) と末尾 (テストの集計が出る) を残す。 */
export function summarizeVerifyOutput(text: string): string {
  const limit = VERIFY_OUTPUT_HEAD_CHARS + VERIFY_OUTPUT_TAIL_CHARS;
  if (text.length <= limit) return text;
  const omitted = text.length - limit;
  return `${text.slice(0, VERIFY_OUTPUT_HEAD_CHARS)}\n...(中略 ${omitted} 字)...\n${text.slice(-VERIFY_OUTPUT_TAIL_CHARS)}`;
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", timeout: 5000 });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    // 既に終わっている
  }
}

/** 既定の実行器。 シェル経由で実行し、 タイムアウト・中断ではプロセスツリーごと止める。 */
export const runVerifyCommand: VerifyCommandRunner = (command, cwd, timeoutMs, signal) =>
  new Promise((resolve) => {
    const startedAt = Date.now();
    const chunks: string[] = [];
    let timedOut = false;
    let settled = false;
    const proc = spawn(command, {
      cwd,
      shell: true,
      env: process.env,
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    proc.stdout?.on("data", (d: Buffer) => chunks.push(d.toString("utf-8")));
    proc.stderr?.on("data", (d: Buffer) => chunks.push(d.toString("utf-8")));

    const finish = (exitCode: number | null, extra?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const text = chunks.join("") + (extra ? `\n${extra}` : "");
      resolve({ exitCode, timedOut, durationMs: Date.now() - startedAt, output: summarizeVerifyOutput(text) });
    };
    const onAbort = (): void => {
      killTree(proc.pid);
      finish(null, "[ハーネス] 実行全体の中断・タイムアウトにより検証コマンドを止めました。");
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(proc.pid);
      finish(null, `[ハーネス] 検証コマンドが ${Math.round(timeoutMs / 1000)} 秒で終わらなかったため止めました。`);
    }, timeoutMs);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    proc.on("error", (err) => finish(null, `[ハーネス] 検証コマンドを起動できませんでした: ${err.message}`));
    proc.on("close", (code) => finish(code));
  });
