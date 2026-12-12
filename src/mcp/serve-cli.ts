/**
 * `localllm mcp serve` CLI エントリーポイント。
 * 設計: docs/headless-and-mcp-server-design.md §6.1
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { HeadlessRunnerDeps } from "../headless/runner.js";
import { installStdoutGuard } from "../headless/stdio-guard.js";
import type { HeadlessMode } from "../headless/types.js";
import { LocalllmMcpServer } from "./mcp-server.js";

export const MCP_HELP_TEXT = `LocalLLM Agent - Stdio MCP Server

Usage:
  localllm mcp serve [options]

Options:
  --cwd <path>            Default working directory for localllm_delegate (default: current directory)
  --default-mode <mode>   Default mode for localllm_delegate: read-only | edit | worktree (default: read-only)
  -h, --help              Show this help and exit
`;

export type ParsedMcpCliArgs =
  | { ok: true; help: true }
  | { ok: true; help: false; cwd: string; defaultMode: HeadlessMode }
  | { ok: false; error: string };

export interface McpCliIO {
  input?: NodeJS.ReadableStream;
  writeStdout?: (chunk: string) => void;
  writeStderr?: (chunk: string) => void;
  runnerDeps?: HeadlessRunnerDeps;
  registerSignalHandlers?: boolean;
}

function readFlagValue(
  args: string[],
  index: number,
  flag: string,
): { value: string; nextIndex: number } | { error: string } {
  const current = args[index];
  if (current.startsWith(`${flag}=`)) {
    return { value: current.slice(flag.length + 1), nextIndex: index };
  }
  if (index + 1 >= args.length) {
    return { error: `オプション ${flag} には値が必要です。` };
  }
  return { value: args[index + 1], nextIndex: index + 1 };
}

/** `localllm mcp ...` の引数をパースして検証する。 */
export function parseMcpCliArgs(args: string[], fallbackCwd = process.cwd()): ParsedMcpCliArgs {
  if (args.includes("-h") || args.includes("--help")) {
    return { ok: true, help: true };
  }

  const subcommand = args[0];
  if (subcommand !== "serve") {
    return {
      ok: false,
      error: subcommand
        ? `不明な mcp サブコマンドです: ${subcommand}`
        : "mcp サブコマンド ('serve') を指定してください。",
    };
  }

  let cwd = path.resolve(fallbackCwd);
  let defaultMode: HeadlessMode = "read-only";

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--cwd" || arg.startsWith("--cwd=")) {
      const val = readFlagValue(args, i, "--cwd");
      if ("error" in val) return { ok: false, error: val.error };
      cwd = path.resolve(val.value);
      i = val.nextIndex;
      continue;
    }
    if (arg === "--default-mode" || arg.startsWith("--default-mode=")) {
      const val = readFlagValue(args, i, "--default-mode");
      if ("error" in val) return { ok: false, error: val.error };
      if (val.value !== "read-only" && val.value !== "edit" && val.value !== "worktree") {
        return {
          ok: false,
          error: `--default-mode は read-only / edit / worktree のいずれかを指定してください: ${val.value}`,
        };
      }
      defaultMode = val.value;
      i = val.nextIndex;
      continue;
    }
    return { ok: false, error: `不明な引数です: ${arg}` };
  }

  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    return { ok: false, error: `指定された --cwd が存在しないかディレクトリではありません: ${cwd}` };
  }

  return { ok: true, help: false, cwd, defaultMode };
}

/** `localllm mcp serve` を実行し終了コードを返す。 */
export async function runMcpCli(args: string[], io: McpCliIO = {}): Promise<number> {
  const writeStdout = io.writeStdout ?? ((chunk: string) => process.stdout.write(chunk));
  const writeStderr = io.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
  const parsed = parseMcpCliArgs(args);

  if (parsed.ok && parsed.help) {
    writeStdout(MCP_HELP_TEXT);
    return 0;
  }

  if (!parsed.ok) {
    writeStderr(`Error: ${parsed.error}\nRun 'localllm mcp --help' for usage.\n`);
    return 2;
  }

  const input = io.input ?? process.stdin;
  const registerSignals = io.registerSignalHandlers ?? input === process.stdin;
  const guard = installStdoutGuard({ stdoutWrite: writeStdout, stderrWrite: writeStderr });
  const server = new LocalllmMcpServer({
    defaultCwd: parsed.cwd,
    defaultMode: parsed.defaultMode,
    runnerDeps: io.runnerDeps,
  });

  const onSignal = (): void => {
    if ("pause" in input && typeof input.pause === "function") {
      input.pause();
    }
    if ("destroy" in input && typeof input.destroy === "function") {
      input.destroy();
    }
  };

  if (registerSignals) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }

  try {
    await server.serveStream(input, guard.writeRawStdout);
    return 0;
  } finally {
    if (registerSignals) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    guard.restore();
  }
}
