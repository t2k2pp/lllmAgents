/**
 * ヘッドレス実行コア (`runHeadlessStatus`, `runHeadlessAsk`, `runHeadlessExec`)。
 * CLI (`localllm ask/exec`) と Stdio MCP サーバー (`localllm mcp serve`) の双方から利用される。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { extendAncestors, ROOT_ANCESTORS } from "../agent/delegation-context.js";
import { createSessionId, LLMLogger } from "../agent/llm-logger.js";
import { createSharedWorkspace, workspacePromptBlock, type WorkspaceContext } from "../agent/workspace-context.js";
import type { LLMEndpoint } from "../config/types.js";
import { WorktreeManager } from "../git/worktree-manager.js";
import { collectResponse, type Message, type TokenUsage } from "../providers/base-provider.js";
import { isRateLimitError } from "../providers/utils/rate-limit.js";
import { PermissionManager } from "../security/permission-manager.js";
import { bashTool } from "../tools/definitions/bash.js";
import { fileEditTool } from "../tools/definitions/file-edit.js";
import { fileReadTool } from "../tools/definitions/file-read.js";
import { fileWriteTool } from "../tools/definitions/file-write.js";
import { globTool } from "../tools/definitions/glob.js";
import { grepTool } from "../tools/definitions/grep.js";
import { ToolExecutor } from "../tools/tool-executor.js";
import { ToolRegistry } from "../tools/tool-registry.js";
import { type HeadlessRuntimeDeps, inspectHeadlessStatus, resolveHeadlessModel } from "./model-runtime.js";
import { buildExpectedConstraintsPrompt, validateExpectedOutput } from "./output-validator.js";
import { globalHeadlessQueue, type SerialExecutionQueue } from "./serial-queue.js";
import type {
  HeadlessAskOptions,
  HeadlessAskResult,
  HeadlessError,
  HeadlessExecOptions,
  HeadlessExecResult,
  HeadlessMode,
  HeadlessStatusOptions,
  HeadlessStatusResult,
  HeadlessToolCallRecord,
  HeadlessUsage,
  HeadlessWorktreeInfo,
} from "./types.js";

const DEFAULT_ASK_TIMEOUT_MS = 300_000;
const DEFAULT_EXEC_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_TURNS = 15;
const MAX_ALLOWED_TURNS = 30;
const MAX_DIFF_CHARS = 65_536;

export interface WorktreeManagerLike {
  create(agentId: string): WorkspaceContext;
  finalize(agentId: string):
    | {
        workspaceId: string;
        worktreePath: string;
        baseCommit: string;
        workspaceState: string;
        changedFiles: string[];
        error?: string;
      }
    | undefined;
  diff(agentId: string): { text: string; changedFiles: string[] };
}

/** ヘッドレス実行のセッションログ。 LLMLogger のうち使う部分だけ (テストで差し替えられるように)。 */
export type HeadlessLogger = Pick<
  LLMLogger,
  "setContext" | "nextTurn" | "logRequest" | "logResponse" | "logToolResult" | "logRunResult"
>;

export interface HeadlessRunnerDeps {
  queue?: SerialExecutionQueue;
  /**
   * セッションログの作り方。 省略時は通常の対話と同じ `~/.localllm/logs/sessions/<sid>_headless.jsonl` に書く。
   * ヘッドレス (ask/exec, MCP) だけ記録が残らない経路を作らないため、 既定で必ず記録する。
   */
  createLogger?: () => HeadlessLogger;
  runtimeDeps?: Partial<HeadlessRuntimeDeps>;
  createWorktreeManager?: (mainRoot: string) => WorktreeManagerLike;
}

function buildSamplingParams(endpoint: LLMEndpoint) {
  return {
    ...(endpoint.temperature !== undefined ? { temperature: endpoint.temperature } : {}),
    ...(endpoint.top_p !== undefined ? { top_p: endpoint.top_p } : {}),
    ...(endpoint.top_k !== undefined ? { top_k: endpoint.top_k } : {}),
    ...(endpoint.repetition_penalty !== undefined ? { repetition_penalty: endpoint.repetition_penalty } : {}),
  };
}

const DEFAULT_SURFACE = "headless";

/** 1 回の実行ごとに別セッションとして記録する (同じ秒に続けて呼ばれても混ざらないよう短い乱数を付ける)。 */
function createHeadlessLogger(deps: HeadlessRunnerDeps): HeadlessLogger | null {
  try {
    if (deps.createLogger) return deps.createLogger();
    const sid = `${createSessionId()}-${Math.random().toString(36).slice(2, 6)}`;
    return new LLMLogger("headless", sid);
  } catch {
    return null; // 記録の失敗で本体の実行を止めない
  }
}

function usageLogFields(usage?: TokenUsage) {
  return {
    ...(usage ? { tokensIn: usage.promptTokens, tokensOut: usage.completionTokens } : {}),
    ...(usage?.cachedTokens !== undefined ? { tokensCached: usage.cachedTokens } : {}),
  };
}

/** 結果を run_result として残し、 そのまま返す。 */
function recordResult<T extends HeadlessAskResult | HeadlessExecResult>(logger: HeadlessLogger | null, result: T): T {
  if (!logger) return result;
  try {
    logger.logRunResult({
      command: result.command,
      ok: result.ok,
      ...(result.command === "exec"
        ? { mode: result.mode, turns: result.turns, changedFiles: result.changedFiles }
        : {}),
      model: result.model,
      provider: result.provider,
      durationMs: result.durationMs,
      ...(result.error ? { errorCode: result.error.code, errorMessage: result.error.message } : {}),
      ...(result.answer ? { answer: result.answer } : {}),
    });
  } catch {
    // 記録の失敗は無視
  }
  return result;
}

function accumulateUsage(acc: HeadlessUsage | null, next?: TokenUsage): HeadlessUsage | null {
  if (!next) return acc;
  const base: HeadlessUsage = acc ?? { promptTokens: 0, completionTokens: 0 };
  base.promptTokens += next.promptTokens;
  base.completionTokens += next.completionTokens;
  if (next.cachedTokens !== undefined) {
    base.cachedTokens = (base.cachedTokens ?? 0) + next.cachedTokens;
  }
  return base;
}

function createCombinedAbort(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): {
  signal: AbortSignal;
  isTimedOut: () => boolean;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = (): void => {
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Timeout after ${timeoutMs}ms`));
  }, timeoutMs);

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
  };
}

function classifyExecutionError(err: unknown, timedOut: boolean, externalAborted: boolean): HeadlessError {
  const message = err instanceof Error ? err.message : String(err);
  if (timedOut || externalAborted || (err instanceof Error && err.name === "AbortError")) {
    return {
      code: "TIMEOUT",
      message: timedOut ? `実行がタイムアウトしました: ${message}` : `実行が中断されました: ${message}`,
      recovery: "タイムアウト時間を延ばすか、タスクを小さく分割して再実行してください。",
    };
  }
  if (isRateLimitError(err)) {
    return {
      code: "RATE_LIMITED",
      message: `プロバイダがレート制限を返しました: ${message}`,
      recovery: "自動リトライは行いません。時間をおいてから再実行してください。",
    };
  }
  return {
    code: "EXECUTION_ERROR",
    message,
  };
}

function isValidMode(mode: unknown): mode is HeadlessMode {
  return mode === "read-only" || mode === "edit" || mode === "worktree";
}

function buildWorkerRegistry(mode: HeadlessMode, allowBash: boolean): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(fileReadTool);
  registry.register(globTool);
  registry.register(grepTool);
  if (mode === "edit" || mode === "worktree") {
    registry.register(fileWriteTool);
    registry.register(fileEditTool);
    if (allowBash) {
      registry.register(bashTool);
    }
  }
  return registry;
}

function buildWorkerSystemPrompt(
  mode: HeadlessMode,
  allowBash: boolean,
  workspace: WorkspaceContext,
  custom?: string,
): string {
  const modeDesc =
    mode === "read-only"
      ? "read-only (inspection only; file edits and shell commands are disabled)"
      : allowBash
        ? `${mode} (file edits and non-destructive bash allowed inside sandbox)`
        : `${mode} (file edits allowed inside sandbox; bash disabled)`;

  const sections = [
    "You are a headless non-interactive worker agent executed by an orchestrator.",
    `Mode: ${modeDesc}`,
    `Working directory: ${workspace.root}`,
    "Rules:",
    "- Never ask the user interactive questions; complete the task autonomously or report the exact blocker.",
    "- Prefer targeted file reads/searches and concise final responses with concrete file paths and verified facts.",
    "- Do not fabricate outputs or claim checks passed unless actually observed.",
  ];

  const wsBlock = workspacePromptBlock(workspace);
  if (wsBlock) {
    sections.push(wsBlock);
  }
  if (custom?.trim()) {
    sections.push(custom.trim());
  }
  return sections.join("\n\n");
}

/** shared モードかつ cwd 指定時は、相対パス引数を workspace.root 基準の絶対パスへ正規化する。 */
function normalizeSharedToolCallArgs(
  toolName: string,
  rawArgs: string | undefined,
  workspace: WorkspaceContext,
): { argumentsJson: string; parsedArgs: Record<string, unknown> | null } {
  let parsed: Record<string, unknown>;
  try {
    const trimmed = rawArgs?.trim();
    parsed = trimmed ? (JSON.parse(trimmed) as Record<string, unknown>) : {};
  } catch {
    return { argumentsJson: rawArgs ?? "{}", parsedArgs: null };
  }

  if (workspace.mode !== "shared") {
    return { argumentsJson: JSON.stringify(parsed), parsedArgs: parsed };
  }

  const next = { ...parsed };
  if (
    ["file_read", "file_write", "file_edit"].includes(toolName) &&
    typeof next.file_path === "string" &&
    next.file_path
  ) {
    if (!path.isAbsolute(next.file_path)) {
      next.file_path = path.resolve(workspace.root, next.file_path);
    }
  }
  if (toolName === "glob" || toolName === "grep") {
    if (typeof next.path === "string" && next.path) {
      if (!path.isAbsolute(next.path)) {
        next.path = path.resolve(workspace.root, next.path);
      }
    } else {
      next.path = workspace.root;
    }
  }
  return { argumentsJson: JSON.stringify(next), parsedArgs: next };
}

/** 現在のヘッドレス設定・スロット・キュー状態を確認する。 */
export async function runHeadlessStatus(
  options: HeadlessStatusOptions = {},
  deps: HeadlessRunnerDeps = {},
): Promise<HeadlessStatusResult> {
  const queue = deps.queue ?? globalHeadlessQueue;
  return inspectHeadlessStatus(options, queue.getStatus(), deps.runtimeDeps);
}

/** ツールなしの単発推論を逐次キュー経由で実行する。 */
export async function runHeadlessAsk(
  options: HeadlessAskOptions,
  deps: HeadlessRunnerDeps = {},
): Promise<HeadlessAskResult> {
  const startedAt = Date.now();
  const logger = createHeadlessLogger(deps);
  logger?.setContext(() => ({ surface: options.surface ?? DEFAULT_SURFACE, cwd: process.cwd() }));
  const record = (r: HeadlessAskResult): HeadlessAskResult => recordResult(logger, r);
  const prompt = (options.prompt ?? "").trim();
  if (!prompt) {
    return record({
      schemaVersion: 1,
      command: "ask",
      ok: false,
      model: null,
      provider: null,
      answer: "",
      usage: null,
      durationMs: Date.now() - startedAt,
      error: {
        code: "INVALID_ARGUMENT",
        message: "prompt が空です。",
        recovery: "-p / --prompt または標準入力からプロンプトを指定してください。",
      },
    });
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return record({
      schemaVersion: 1,
      command: "ask",
      ok: false,
      model: null,
      provider: null,
      answer: "",
      usage: null,
      durationMs: Date.now() - startedAt,
      error: {
        code: "INVALID_ARGUMENT",
        message: `timeoutMs は正の数である必要があります: ${String(options.timeoutMs)}`,
      },
    });
  }

  const queue = deps.queue ?? globalHeadlessQueue;
  try {
    return await queue.enqueue(async () => {
      const resolved = resolveHeadlessModel(options.model, deps.runtimeDeps);
      if (!resolved.ok) {
        return record({
          schemaVersion: 1,
          command: "ask",
          ok: false,
          model: null,
          provider: null,
          answer: "",
          usage: null,
          durationMs: Date.now() - startedAt,
          error: resolved.error,
        });
      }

      const abort = createCombinedAbort(timeoutMs, options.signal);
      try {
        const messages: Message[] = [];
        if (options.system?.trim()) {
          messages.push({ role: "system", content: options.system.trim() });
        }
        messages.push({ role: "user", content: prompt });

        logger?.nextTurn();
        logger?.logRequest(messages, resolved.model);
        const response = await collectResponse(
          resolved.provider.chat({
            model: resolved.model,
            messages,
            stream: true,
            ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
            ...(options.disableThinking !== undefined ? { disableThinking: options.disableThinking } : {}),
            signal: abort.signal,
            ...buildSamplingParams(resolved.endpoint),
          }),
        );
        logger?.logResponse({
          model: resolved.model,
          text: response.content || undefined,
          ...usageLogFields(response.usage),
          finishReason: response.finishReason,
        });

        return record({
          schemaVersion: 1,
          command: "ask",
          ok: true,
          model: resolved.model,
          provider: resolved.endpoint.providerType,
          answer: response.content,
          usage: accumulateUsage(null, response.usage),
          durationMs: Date.now() - startedAt,
          error: null,
        });
      } catch (err) {
        return record({
          schemaVersion: 1,
          command: "ask",
          ok: false,
          model: resolved.model,
          provider: resolved.endpoint.providerType,
          answer: "",
          usage: null,
          durationMs: Date.now() - startedAt,
          error: classifyExecutionError(err, abort.isTimedOut(), Boolean(options.signal?.aborted)),
        });
      } finally {
        abort.cleanup();
      }
    }, options.signal);
  } catch (err) {
    return record({
      schemaVersion: 1,
      command: "ask",
      ok: false,
      model: null,
      provider: null,
      answer: "",
      usage: null,
      durationMs: Date.now() - startedAt,
      error: classifyExecutionError(err, false, Boolean(options.signal?.aborted)),
    });
  }
}

/** ツール付き自律ワーカータスクを逐次キュー経由で実行する。 */
export async function runHeadlessExec(
  options: HeadlessExecOptions,
  deps: HeadlessRunnerDeps = {},
): Promise<HeadlessExecResult> {
  const startedAt = Date.now();
  const modeInput = options.mode ?? "read-only";
  const logger = createHeadlessLogger(deps);
  const requestedCwd = path.resolve(options.cwd ?? process.cwd());
  logger?.setContext(() => ({ surface: options.surface ?? DEFAULT_SURFACE, cwd: requestedCwd }));
  const record = (r: HeadlessExecResult): HeadlessExecResult => recordResult(logger, r);

  const makeInvalid = (message: string, recovery?: string): HeadlessExecResult =>
    record({
      schemaVersion: 1,
      command: "exec",
      ok: false,
      mode: isValidMode(modeInput) ? modeInput : "read-only",
      model: null,
      provider: null,
      answer: "",
      turns: 0,
      toolCalls: [],
      changedFiles: [],
      worktree: null,
      validation: { checked: false, passed: true, reasons: [] },
      usage: null,
      durationMs: Date.now() - startedAt,
      error: { code: "INVALID_ARGUMENT", message, ...(recovery ? { recovery } : {}) },
    });
  // 入力の誤りでも依頼の中身は残す (何を頼まれて断ったのかを後から追えるように)
  const logTaskOnly = (): void => {
    if (!logger || !options.task?.trim()) return;
    logger.nextTurn();
    logger.logRequest([{ role: "user", content: options.task.trim() }], options.model ?? "");
  };

  if (!isValidMode(modeInput)) {
    logTaskOnly();
    return makeInvalid(
      `不正な mode です: ${String(modeInput)}`,
      "read-only | edit | worktree のいずれかを指定してください。",
    );
  }
  const mode: HeadlessMode = modeInput;
  const allowBash = options.allowBash ?? false;

  const task = (options.task ?? "").trim();
  if (!task) {
    return makeInvalid("task が空です。", "-p / --prompt または標準入力からタスク指示を指定してください。");
  }

  if (mode === "read-only" && allowBash) {
    logTaskOnly();
    return makeInvalid(
      "read-only モードでは bash ツールを許可できません。",
      "シェル実行が必要な場合は --mode edit --allow-bash または --mode worktree --allow-bash を指定してください。",
    );
  }

  const rawMaxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
  if (!Number.isFinite(rawMaxTurns) || rawMaxTurns < 1) {
    logTaskOnly();
    return makeInvalid(`maxTurns は 1 以上の数値である必要があります: ${String(options.maxTurns)}`);
  }
  const maxTurns = Math.min(MAX_ALLOWED_TURNS, Math.floor(rawMaxTurns));

  const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    logTaskOnly();
    return makeInvalid(`timeoutMs は正の数である必要があります: ${String(options.timeoutMs)}`);
  }

  const effectiveCwd = requestedCwd;
  if (!fs.existsSync(effectiveCwd) || !fs.statSync(effectiveCwd).isDirectory()) {
    logTaskOnly();
    return makeInvalid(`作業ディレクトリが存在しないかディレクトリではありません: ${effectiveCwd}`);
  }

  const queue = deps.queue ?? globalHeadlessQueue;
  try {
    return await queue.enqueue(async () => {
      const resolved = resolveHeadlessModel(options.model, deps.runtimeDeps);
      if (!resolved.ok) {
        logTaskOnly();
        return record({
          schemaVersion: 1,
          command: "exec",
          ok: false,
          mode,
          model: null,
          provider: null,
          answer: "",
          turns: 0,
          toolCalls: [],
          changedFiles: [],
          worktree: null,
          validation: { checked: false, passed: true, reasons: [] },
          usage: null,
          durationMs: Date.now() - startedAt,
          error: resolved.error,
        });
      }

      const agentId = `headless-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
      let worktreeManager: WorktreeManagerLike | null = null;
      let workspace: WorkspaceContext;
      let worktreeCreated = false;

      if (mode === "worktree") {
        try {
          worktreeManager = deps.createWorktreeManager
            ? deps.createWorktreeManager(effectiveCwd)
            : new WorktreeManager({ mainRoot: effectiveCwd });
          workspace = worktreeManager.create(agentId);
          worktreeCreated = true;
        } catch (err) {
          logTaskOnly();
          return record({
            schemaVersion: 1,
            command: "exec",
            ok: false,
            mode,
            model: resolved.model,
            provider: resolved.endpoint.providerType,
            answer: "",
            turns: 0,
            toolCalls: [],
            changedFiles: [],
            worktree: null,
            validation: { checked: false, passed: true, reasons: [] },
            usage: null,
            durationMs: Date.now() - startedAt,
            error: {
              code: "EXECUTION_ERROR",
              message: `隔離 worktree の作成に失敗しました: ${err instanceof Error ? err.message : String(err)}`,
              recovery:
                "Git リポジトリ状態（clean かどうか・HEAD の有無）を確認してください。shared モードへの自動切替は行いません。",
            },
          });
        }
      } else {
        workspace = createSharedWorkspace(effectiveCwd);
      }

      const registry = buildWorkerRegistry(mode, allowBash);
      const permissions = new PermissionManager(resolved.config.security, undefined, { nonInteractive: true });
      permissions.addAllowedDir(workspace.root);
      permissions.setAutorunMode(mode !== "read-only");

      const executor = new ToolExecutor(
        registry,
        permissions,
        undefined,
        extendAncestors(ROOT_ANCESTORS, "sub"),
        undefined,
        workspace,
      );

      const toolCalls: HeadlessToolCallRecord[] = [];
      const changedFilesSet = new Set<string>();
      let usage: HeadlessUsage | null = null;
      let turns = 0;
      let answer = "";
      let loopError: HeadlessError | null = null;
      let completedLoop = false;

      const abort = createCombinedAbort(timeoutMs, options.signal);
      try {
        const messages: Message[] = [
          { role: "system", content: buildWorkerSystemPrompt(mode, allowBash, workspace, options.system) },
          { role: "user", content: `${task}${buildExpectedConstraintsPrompt(options.expected)}` },
        ];
        const toolDefs = registry.getDefinitions();
        const samplingParams = buildSamplingParams(resolved.endpoint);

        for (let turn = 0; turn < maxTurns; turn++) {
          turns = turn + 1;
          logger?.nextTurn();
          logger?.logRequest(messages, resolved.model, turn === 0 ? toolDefs : undefined);
          const response = await collectResponse(
            resolved.provider.chatWithTools({
              model: resolved.model,
              messages,
              tools: toolDefs,
              stream: true,
              signal: abort.signal,
              ...samplingParams,
            }),
          );
          usage = accumulateUsage(usage, response.usage);
          logger?.logResponse({
            model: resolved.model,
            text: response.content || undefined,
            toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined,
            ...usageLogFields(response.usage),
            finishReason: response.finishReason,
          });

          if (response.toolCalls.length === 0) {
            answer = response.content;
            completedLoop = true;
            break;
          }

          messages.push({
            role: "assistant",
            content: response.content,
            tool_calls: response.toolCalls,
          });

          for (const rawTc of response.toolCalls) {
            const normalized = normalizeSharedToolCallArgs(rawTc.function.name, rawTc.function.arguments, workspace);
            const tc = {
              ...rawTc,
              function: {
                ...rawTc.function,
                arguments: normalized.argumentsJson,
              },
            };
            const toolStartedAt = Date.now();
            const result = await executor.execute(tc, "cli");
            logger?.logToolResult({
              toolCallId: tc.id,
              toolName: tc.function.name,
              rawArguments: tc.function.arguments ?? "{}",
              output: result.output ?? "",
              success: result.success,
              ...(result.error ? { error: result.error } : {}),
              durationMs: Date.now() - toolStartedAt,
            });
            toolCalls.push({
              name: tc.function.name,
              success: result.success,
              ...(result.error ? { error: result.error } : {}),
            });

            if (result.success && (tc.function.name === "file_write" || tc.function.name === "file_edit")) {
              const targetPath = normalized.parsedArgs?.file_path ?? normalized.parsedArgs?.path;
              if (typeof targetPath === "string" && targetPath) {
                changedFilesSet.add(targetPath);
              }
            }

            const toolContent = result.success
              ? result.output
              : `Error: ${result.error ?? "Tool execution failed"}${result.output ? `\n${result.output}` : ""}`;
            messages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: toolContent,
            });

            if (result.abortExecution) {
              loopError = isRateLimitError(result.error)
                ? {
                    code: "RATE_LIMITED",
                    message: result.error ?? "レート制限により中断しました。",
                    recovery: "自動リトライは行いません。時間をおいてから再実行してください。",
                  }
                : {
                    code: "EXECUTION_ERROR",
                    message: result.error ?? "ツール実行により中断されました。",
                  };
              break;
            }
          }

          if (loopError) {
            break;
          }
        }

        if (!completedLoop && !loopError) {
          loopError = {
            code: "EXECUTION_ERROR",
            message: `最大ターン数 (${maxTurns}) に達しましたが最終応答が完了しませんでした。`,
            recovery: "--max-turns を増やすか、タスクをより具体的に分割してください。",
          };
        }
      } catch (err) {
        loopError = classifyExecutionError(err, abort.isTimedOut(), Boolean(options.signal?.aborted));
      } finally {
        abort.cleanup();
      }

      let worktreeInfo: HeadlessWorktreeInfo | null = null;
      if (worktreeManager && worktreeCreated) {
        const finalized = worktreeManager.finalize(agentId);
        if (finalized) {
          let diffText: string | undefined;
          if (finalized.workspaceState === "changed") {
            try {
              const collected = worktreeManager.diff(agentId);
              diffText =
                collected.text.length > MAX_DIFF_CHARS
                  ? `${collected.text.slice(0, MAX_DIFF_CHARS)}\n...(truncated)`
                  : collected.text;
            } catch {
              // diff 収集失敗はメタ情報欠落に留め、記録自体は返す
            }
            for (const f of finalized.changedFiles) {
              changedFilesSet.add(f);
            }
          }
          worktreeInfo = {
            workspaceId: finalized.workspaceId,
            worktreePath: finalized.worktreePath,
            baseCommit: finalized.baseCommit,
            workspaceState: finalized.workspaceState,
            changedFiles: finalized.changedFiles,
            ...(diffText !== undefined ? { diff: diffText } : {}),
          };
        }
      }

      const validation =
        !loopError && completedLoop
          ? validateExpectedOutput(answer, options.expected, workspace.root)
          : { checked: false, passed: true, reasons: [] };

      let finalError = loopError;
      if (!finalError && validation.checked && !validation.passed) {
        finalError = {
          code: "VALIDATION_FAILED",
          message: `期待出力の検証に失敗しました: ${validation.reasons.join("; ")}`,
          recovery: "期待出力の条件またはタスク指示を見直して再実行してください。",
        };
      }

      return record({
        schemaVersion: 1,
        command: "exec",
        ok: finalError === null,
        mode,
        model: resolved.model,
        provider: resolved.endpoint.providerType,
        answer,
        turns,
        toolCalls,
        changedFiles: [...changedFilesSet],
        worktree: worktreeInfo,
        validation,
        usage,
        durationMs: Date.now() - startedAt,
        error: finalError,
      });
    }, options.signal);
  } catch (err) {
    return record({
      schemaVersion: 1,
      command: "exec",
      ok: false,
      mode,
      model: null,
      provider: null,
      answer: "",
      turns: 0,
      toolCalls: [],
      changedFiles: [],
      worktree: null,
      validation: { checked: false, passed: true, reasons: [] },
      usage: null,
      durationMs: Date.now() - startedAt,
      error: classifyExecutionError(err, false, Boolean(options.signal?.aborted)),
    });
  }
}
