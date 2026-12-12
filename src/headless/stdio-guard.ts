/**
 * stdout / stderr 厳格分離ガード。
 * JSON 出力モードおよび Stdio MCP サーバー実行中に、内部ログやライブラリ出力が
 * stdout を汚さないよう console.* を stderr へリダイレクトする。
 */

import * as util from "node:util";

export interface StdoutGuardOptions {
  stdoutWrite?: (chunk: string) => void;
  stderrWrite?: (chunk: string) => void;
}

export interface StdoutGuardHandle {
  writeRawStdout: (chunk: string) => void;
  restore: () => void;
}

/**
 * 生 stdout ライターを確保し、console.log/info/warn/debug を stderr へ差し替える。
 * 戻し漏れを防ぐため、必ず restore() を呼ぶか withStdoutGuard() を使用すること。
 */
export function installStdoutGuard(options: StdoutGuardOptions = {}): StdoutGuardHandle {
  const writeRawStdout =
    options.stdoutWrite ??
    ((chunk: string): void => {
      process.stdout.write(chunk);
    });
  const writeStderr =
    options.stderrWrite ??
    ((chunk: string): void => {
      process.stderr.write(chunk);
    });

  const originalLog = console.log;
  const originalInfo = console.info;
  const originalWarn = console.warn;
  const originalDebug = console.debug;

  const forwardToStderr = (...args: unknown[]): void => {
    writeStderr(`${util.format(...args)}\n`);
  };

  console.log = forwardToStderr;
  console.info = forwardToStderr;
  console.warn = forwardToStderr;
  console.debug = forwardToStderr;

  let restored = false;
  const restore = (): void => {
    if (restored) return;
    restored = true;
    console.log = originalLog;
    console.info = originalInfo;
    console.warn = originalWarn;
    console.debug = originalDebug;
  };

  return { writeRawStdout, restore };
}

/** stdout ガード有効下で非同期処理を実行し、完了・例外を問わず確実に復元する。 */
export async function withStdoutGuard<T>(
  fn: (writeRawStdout: (chunk: string) => void) => Promise<T>,
  options: StdoutGuardOptions = {},
): Promise<T> {
  const guard = installStdoutGuard(options);
  try {
    return await fn(guard.writeRawStdout);
  } finally {
    guard.restore();
  }
}
