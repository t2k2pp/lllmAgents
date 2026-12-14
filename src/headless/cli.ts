/**
 * ヘッドレス CLI サブコマンド (`localllm ask` / `localllm exec`)。
 * 設計: docs/headless-and-mcp-server-design.md §5
 */

import * as fs from "node:fs";
import { type HeadlessRunnerDeps, runHeadlessAsk, runHeadlessExec } from "./runner.js";
import { withStdoutGuard } from "./stdio-guard.js";
import type {
  ExpectedOutputSpec,
  HeadlessAskOptions,
  HeadlessAskResult,
  HeadlessError,
  HeadlessExecOptions,
  HeadlessExecResult,
  HeadlessMode,
} from "./types.js";

export type OutputFormat = "text" | "json";

export interface HeadlessCliIO {
  isStdinTTY?: boolean;
  readStdin?: () => Promise<string>;
  writeStdout?: (chunk: string) => void;
  writeStderr?: (chunk: string) => void;
  runnerDeps?: HeadlessRunnerDeps;
}

export type ParsedAskArgs =
  | { ok: true; help: true; outputFormat: OutputFormat }
  | {
      ok: true;
      help: false;
      outputFormat: OutputFormat;
      options: Omit<HeadlessAskOptions, "prompt"> & { prompt?: string };
    }
  | { ok: false; error: string; outputFormat: OutputFormat };

export type ParsedExecArgs =
  | { ok: true; help: true; outputFormat: OutputFormat }
  | {
      ok: true;
      help: false;
      outputFormat: OutputFormat;
      options: Omit<HeadlessExecOptions, "task"> & { task?: string };
    }
  | { ok: false; error: string; outputFormat: OutputFormat };

export const ASK_HELP_TEXT = `LocalLLM Agent - Headless Ask

Usage:
  localllm ask [options]

Options:
  -p, --prompt <text>       Prompt text (reads stdin if omitted in non-TTY)
      --model <ref>         Model reference (slot / id:<id> / name:<name>)
      --system <text>       Override system prompt
      --max-tokens <N>      Maximum completion tokens
      --no-thinking         Disable thinking/reasoning output if supported
      --output-format <fmt> text | json (default: text)
      --timeout <sec>       Stop after this many seconds (default: no limit)
  -h, --help                Show this help and exit
`;

export const EXEC_HELP_TEXT = `LocalLLM Agent - Headless Exec

Usage:
  localllm exec [options]

Options:
  -p, --prompt <text>                  Task instruction (reads stdin if omitted in non-TTY)
      --mode <mode>                    read-only | edit | worktree (default: read-only)
      --allow-bash                     Allow bash tool in edit / worktree mode
      --model <ref>                    Model reference (slot / id:<id> / name:<name>)
      --max-turns <N>                  Maximum agent turns 1..30 (default: 15)
      --cwd <path>                     Working directory (default: current directory)
      --system <text>                  Append system instruction
      --system-file <path>             Append system instruction read from a UTF-8 file (avoids shell quoting
                                       and command-line length limits; cannot be combined with --system)
      --expected-file <path>           Expected output file path for validation
      --expected-contains <regex>      Required regex inside expected file
      --expected-response-contains <regex>  Required regex in final answer
      --expected-min-bytes <N>         Minimum byte size for expected file
      --verify-cmd <command>           Command the harness runs when the worker finishes (edit / worktree).
                                       On failure its output is given back to the worker (uses remaining turns)
      --verify-timeout <sec>           Timeout for one --verify-cmd run in seconds (default: 1800)
      --context-file <path[:a-b]|path#heading>
                                       Preload a file, a line range, or a Markdown section into the first
                                       prompt (repeatable). An out-of-range line range is rejected
      --resume <sessionId>             Continue a previous exec conversation (read-only / edit)
      --output-format <fmt>            text | json (default: text)
      --timeout <sec>                  Stop the run after this many seconds (default: no limit; local models are
                                       slow, and a hung server is detected by the transport). Harness
                                       verification time is not counted
  -h, --help                           Show this help and exit
`;

function detectOutputFormat(args: string[]): OutputFormat {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--output-format" && args[i + 1] === "json") return "json";
    if (arg === "--output-format=json") return "json";
  }
  return "text";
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

function parsePositiveInt(raw: string, flag: string): number | string {
  if (!/^\d+$/.test(raw.trim())) {
    return `${flag} は正の整数である必要があります: ${raw}`;
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    return `${flag} は 1 以上の整数である必要があります: ${raw}`;
  }
  return n;
}

function parseNonNegativeInt(raw: string, flag: string): number | string {
  if (!/^\d+$/.test(raw.trim())) {
    return `${flag} は 0 以上の整数である必要があります: ${raw}`;
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) {
    return `${flag} は 0 以上の整数である必要があります: ${raw}`;
  }
  return n;
}

function parsePositiveSecondsToMs(raw: string, flag: string): number | string {
  const n = Number(raw);
  if (!raw.trim() || !Number.isFinite(n) || n <= 0) {
    return `${flag} は正の秒数である必要があります: ${raw}`;
  }
  return Math.round(n * 1000);
}

/** `localllm ask` の引数をパースする。 */
export function parseAskArgs(args: string[]): ParsedAskArgs {
  const detectedFormat = detectOutputFormat(args);
  let outputFormat: OutputFormat = "text";
  const options: Omit<HeadlessAskOptions, "prompt"> & { prompt?: string } = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      return { ok: true, help: true, outputFormat: detectedFormat };
    }

    if (arg === "-p" || arg === "--prompt" || arg.startsWith("--prompt=")) {
      const flag = arg === "-p" ? "-p" : "--prompt";
      const val = readFlagValue(args, i, flag);
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      options.prompt = val.value;
      i = val.nextIndex;
      continue;
    }

    if (arg === "--model" || arg.startsWith("--model=")) {
      const val = readFlagValue(args, i, "--model");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      options.model = val.value;
      i = val.nextIndex;
      continue;
    }

    if (arg === "--system" || arg.startsWith("--system=")) {
      const val = readFlagValue(args, i, "--system");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      options.system = val.value;
      i = val.nextIndex;
      continue;
    }

    if (arg === "--max-tokens" || arg.startsWith("--max-tokens=")) {
      const val = readFlagValue(args, i, "--max-tokens");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      const parsed = parsePositiveInt(val.value, "--max-tokens");
      if (typeof parsed === "string") return { ok: false, error: parsed, outputFormat: detectedFormat };
      options.maxTokens = parsed;
      i = val.nextIndex;
      continue;
    }

    if (arg === "--no-thinking") {
      options.disableThinking = true;
      continue;
    }

    if (arg === "--output-format" || arg.startsWith("--output-format=")) {
      const val = readFlagValue(args, i, "--output-format");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      if (val.value !== "text" && val.value !== "json") {
        return {
          ok: false,
          error: `--output-format は text または json を指定してください: ${val.value}`,
          outputFormat: detectedFormat,
        };
      }
      outputFormat = val.value;
      i = val.nextIndex;
      continue;
    }

    if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      const val = readFlagValue(args, i, "--timeout");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      const parsed = parsePositiveSecondsToMs(val.value, "--timeout");
      if (typeof parsed === "string") return { ok: false, error: parsed, outputFormat: detectedFormat };
      options.timeoutMs = parsed;
      i = val.nextIndex;
      continue;
    }

    return { ok: false, error: `不明な引数です: ${arg}`, outputFormat: detectedFormat };
  }

  return { ok: true, help: false, outputFormat, options };
}

/** `localllm exec` の引数をパースする。 */
export function parseExecArgs(args: string[]): ParsedExecArgs {
  const detectedFormat = detectOutputFormat(args);
  let outputFormat: OutputFormat = "text";
  const expected: ExpectedOutputSpec = {};
  const options: Omit<HeadlessExecOptions, "task"> & { task?: string } = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      return { ok: true, help: true, outputFormat: detectedFormat };
    }

    if (arg === "-p" || arg === "--prompt" || arg.startsWith("--prompt=")) {
      const flag = arg === "-p" ? "-p" : "--prompt";
      const val = readFlagValue(args, i, flag);
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      options.task = val.value;
      i = val.nextIndex;
      continue;
    }

    if (arg === "--mode" || arg.startsWith("--mode=")) {
      const val = readFlagValue(args, i, "--mode");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      if (val.value !== "read-only" && val.value !== "edit" && val.value !== "worktree") {
        return {
          ok: false,
          error: `--mode は read-only / edit / worktree のいずれかを指定してください: ${val.value}`,
          outputFormat: detectedFormat,
        };
      }
      options.mode = val.value as HeadlessMode;
      i = val.nextIndex;
      continue;
    }

    if (arg === "--allow-bash") {
      options.allowBash = true;
      continue;
    }

    if (arg === "--model" || arg.startsWith("--model=")) {
      const val = readFlagValue(args, i, "--model");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      options.model = val.value;
      i = val.nextIndex;
      continue;
    }

    if (arg === "--max-turns" || arg.startsWith("--max-turns=")) {
      const val = readFlagValue(args, i, "--max-turns");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      const parsed = parsePositiveInt(val.value, "--max-turns");
      if (typeof parsed === "string") return { ok: false, error: parsed, outputFormat: detectedFormat };
      options.maxTurns = parsed;
      i = val.nextIndex;
      continue;
    }

    if (arg === "--cwd" || arg.startsWith("--cwd=")) {
      const val = readFlagValue(args, i, "--cwd");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      options.cwd = val.value;
      i = val.nextIndex;
      continue;
    }

    if (arg === "--system" || arg.startsWith("--system=")) {
      const val = readFlagValue(args, i, "--system");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      if (options.system !== undefined) {
        return { ok: false, error: "--system と --system-file は同時に指定できません。", outputFormat: detectedFormat };
      }
      options.system = val.value;
      i = val.nextIndex;
      continue;
    }

    if (arg === "--system-file" || arg.startsWith("--system-file=")) {
      const val = readFlagValue(args, i, "--system-file");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      if (options.system !== undefined) {
        return { ok: false, error: "--system と --system-file は同時に指定できません。", outputFormat: detectedFormat };
      }
      try {
        options.system = fs.readFileSync(val.value, "utf-8").replace(/^\uFEFF/, "");
      } catch (err) {
        return {
          ok: false,
          error: `--system-file を読めません: ${val.value} (${err instanceof Error ? err.message : String(err)})`,
          outputFormat: detectedFormat,
        };
      }
      i = val.nextIndex;
      continue;
    }

    if (arg === "--expected-file" || arg.startsWith("--expected-file=")) {
      const val = readFlagValue(args, i, "--expected-file");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      expected.expectedFilePath = val.value;
      i = val.nextIndex;
      continue;
    }

    if (arg === "--expected-contains" || arg.startsWith("--expected-contains=")) {
      const val = readFlagValue(args, i, "--expected-contains");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      expected.expectedFileContains = val.value;
      i = val.nextIndex;
      continue;
    }

    if (arg === "--expected-response-contains" || arg.startsWith("--expected-response-contains=")) {
      const val = readFlagValue(args, i, "--expected-response-contains");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      expected.expectedResponseContains = val.value;
      i = val.nextIndex;
      continue;
    }

    if (arg === "--expected-min-bytes" || arg.startsWith("--expected-min-bytes=")) {
      const val = readFlagValue(args, i, "--expected-min-bytes");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      const parsed = parseNonNegativeInt(val.value, "--expected-min-bytes");
      if (typeof parsed === "string") return { ok: false, error: parsed, outputFormat: detectedFormat };
      expected.expectedMinBytes = parsed;
      i = val.nextIndex;
      continue;
    }

    if (arg === "--verify-cmd" || arg.startsWith("--verify-cmd=")) {
      const val = readFlagValue(args, i, "--verify-cmd");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      if (!val.value.trim()) return { ok: false, error: "--verify-cmd が空です。", outputFormat: detectedFormat };
      options.verifyCommand = val.value;
      i = val.nextIndex;
      continue;
    }

    if (arg === "--verify-timeout" || arg.startsWith("--verify-timeout=")) {
      const val = readFlagValue(args, i, "--verify-timeout");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      const parsed = parsePositiveSecondsToMs(val.value, "--verify-timeout");
      if (typeof parsed === "string") return { ok: false, error: parsed, outputFormat: detectedFormat };
      options.verifyTimeoutMs = parsed;
      i = val.nextIndex;
      continue;
    }

    if (arg === "--context-file" || arg.startsWith("--context-file=")) {
      const val = readFlagValue(args, i, "--context-file");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      options.contextFiles = [...(options.contextFiles ?? []), val.value];
      i = val.nextIndex;
      continue;
    }

    if (arg === "--resume" || arg.startsWith("--resume=")) {
      const val = readFlagValue(args, i, "--resume");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      options.resumeSessionId = val.value.trim();
      i = val.nextIndex;
      continue;
    }

    if (arg === "--output-format" || arg.startsWith("--output-format=")) {
      const val = readFlagValue(args, i, "--output-format");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      if (val.value !== "text" && val.value !== "json") {
        return {
          ok: false,
          error: `--output-format は text または json を指定してください: ${val.value}`,
          outputFormat: detectedFormat,
        };
      }
      outputFormat = val.value;
      i = val.nextIndex;
      continue;
    }

    if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      const val = readFlagValue(args, i, "--timeout");
      if ("error" in val) return { ok: false, error: val.error, outputFormat: detectedFormat };
      const parsed = parsePositiveSecondsToMs(val.value, "--timeout");
      if (typeof parsed === "string") return { ok: false, error: parsed, outputFormat: detectedFormat };
      options.timeoutMs = parsed;
      i = val.nextIndex;
      continue;
    }

    return { ok: false, error: `不明な引数です: ${arg}`, outputFormat: detectedFormat };
  }

  if (
    expected.expectedFilePath !== undefined ||
    expected.expectedFileContains !== undefined ||
    expected.expectedResponseContains !== undefined ||
    expected.expectedMinBytes !== undefined
  ) {
    options.expected = expected;
  }

  return { ok: true, help: false, outputFormat, options };
}

/** エラー種別を CLI 終了コード (0 / 1 / 2) へ変換する。 */
export function mapHeadlessErrorToExitCode(error: HeadlessError | null): number {
  if (!error) return 0;
  if (error.code === "INVALID_ARGUMENT" || error.code === "CONFIG_MISSING") return 2;
  return 1;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf-8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

function makeArgumentErrorResult(
  command: "ask" | "exec",
  message: string,
  recovery?: string,
): HeadlessAskResult | HeadlessExecResult {
  const error: HeadlessError = { code: "INVALID_ARGUMENT", message, ...(recovery ? { recovery } : {}) };
  if (command === "ask") {
    return {
      schemaVersion: 1,
      command: "ask",
      ok: false,
      model: null,
      provider: null,
      answer: "",
      usage: null,
      durationMs: 0,
      error,
    };
  }
  return {
    schemaVersion: 1,
    command: "exec",
    ok: false,
    mode: "read-only",
    model: null,
    provider: null,
    answer: "",
    turns: 0,
    toolCalls: [],
    changedFiles: [],
    worktree: null,
    validation: { checked: false, passed: true, reasons: [] },
    usage: null,
    durationMs: 0,
    error,
  };
}

function writeCliResult(
  result: HeadlessAskResult | HeadlessExecResult,
  outputFormat: OutputFormat,
  writeRawStdout: (chunk: string) => void,
  writeStderr: (chunk: string) => void,
): void {
  if (outputFormat === "json") {
    writeRawStdout(`${JSON.stringify(result)}\n`);
    return;
  }
  if (result.ok) {
    const out = result.answer.endsWith("\n") ? result.answer : `${result.answer}\n`;
    writeRawStdout(out);
    return;
  }
  const err = result.error;
  if (result.answer) {
    // ターン上限の最終報告など、 失敗でも本文があれば出す
    writeRawStdout(result.answer.endsWith("\n") ? result.answer : `${result.answer}\n`);
  }
  writeStderr(`Error [${err?.code ?? "EXECUTION_ERROR"}]: ${err?.message ?? "Unknown error"}\n`);
  if (err?.recovery) {
    writeStderr(`Recovery: ${err.recovery}\n`);
  }
}

/** `localllm ask` / `localllm exec` を実行して終了コードを返す。 */
export async function runHeadlessCli(command: "ask" | "exec", args: string[], io: HeadlessCliIO = {}): Promise<number> {
  const isStdinTTY = io.isStdinTTY ?? Boolean(process.stdin.isTTY);
  const readStdin = io.readStdin ?? readAllStdin;
  const writeStdout = io.writeStdout ?? ((chunk: string) => process.stdout.write(chunk));
  const writeStderr = io.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));

  const parsed = command === "ask" ? parseAskArgs(args) : parseExecArgs(args);

  if (parsed.ok && parsed.help) {
    writeStdout(command === "ask" ? ASK_HELP_TEXT : EXEC_HELP_TEXT);
    return 0;
  }

  if (!parsed.ok) {
    if (parsed.outputFormat === "json") {
      const errResult = makeArgumentErrorResult(command, parsed.error, `Run 'localllm ${command} --help' for usage.`);
      writeStdout(`${JSON.stringify(errResult)}\n`);
    } else {
      writeStderr(`Error: ${parsed.error}\nRun 'localllm ${command} --help' for usage.\n`);
    }
    return 2;
  }

  let promptOrTask =
    command === "ask"
      ? (parsed as Extract<ParsedAskArgs, { help: false }>).options.prompt
      : (parsed as Extract<ParsedExecArgs, { help: false }>).options.task;

  if (promptOrTask === undefined && !isStdinTTY) {
    promptOrTask = await readStdin();
  }

  const isResume =
    command === "exec" && Boolean((parsed as Extract<ParsedExecArgs, { help: false }>).options.resumeSessionId);
  if (!promptOrTask?.trim() && !isResume) {
    const msg =
      command === "ask"
        ? "プロンプトが空です (-p / --prompt または標準入力を指定してください)。"
        : "タスク指示が空です (-p / --prompt または標準入力を指定してください)。";
    if (parsed.outputFormat === "json") {
      writeStdout(`${JSON.stringify(makeArgumentErrorResult(command, msg))}\n`);
    } else {
      writeStderr(`Error: ${msg}\nRun 'localllm ${command} --help' for usage.\n`);
    }
    return 2;
  }

  const result = await withStdoutGuard(
    async (writeRawStdout) => {
      const execResult =
        command === "ask"
          ? await runHeadlessAsk(
              {
                ...(parsed as Extract<ParsedAskArgs, { help: false }>).options,
                prompt: promptOrTask ?? "",
              },
              io.runnerDeps,
            )
          : await runHeadlessExec(
              {
                ...(parsed as Extract<ParsedExecArgs, { help: false }>).options,
                task: promptOrTask ?? "",
              },
              io.runnerDeps,
            );
      writeCliResult(execResult, parsed.outputFormat, writeRawStdout, writeStderr);
      return execResult;
    },
    { stdoutWrite: writeStdout, stderrWrite: writeStderr },
  );

  return mapHeadlessErrorToExitCode(result.error);
}
