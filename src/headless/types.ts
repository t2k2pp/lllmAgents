/**
 * ヘッドレス実行コアおよび Stdio MCP サーバーの共通型定義。
 * 設計: docs/headless-and-mcp-server-design.md §3, §5, §6
 */

export type HeadlessMode = "read-only" | "edit" | "worktree";

export type HeadlessErrorCode =
  | "INVALID_ARGUMENT"
  | "CONFIG_MISSING"
  | "MODEL_UNAVAILABLE"
  | "RATE_LIMITED"
  | "TIMEOUT"
  | "VALIDATION_FAILED"
  | "MAX_TURNS_REACHED"
  | "VERIFY_FAILED"
  | "EXECUTION_ERROR";

export interface HeadlessError {
  code: HeadlessErrorCode;
  message: string;
  recovery?: string;
}

export interface ExpectedOutputSpec {
  expectedFilePath?: string;
  expectedFileContains?: string;
  expectedResponseContains?: string;
  expectedMinBytes?: number;
}

export interface ValidationReport {
  checked: boolean;
  passed: boolean;
  reasons: string[];
}

/** ハーネスが実行した検証コマンドの結果 (docs/headless-worker-efficiency-design.md §4.2) */
export interface VerificationReport {
  command: string;
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  /** 実行した回数 (失敗→修正→再実行で増える) */
  attempts: number;
  /** 全回の合計時間 */
  durationMs: number;
  /** 最後の実行の出力 (長ければ先頭と末尾だけ) */
  output: string;
}

export interface HeadlessToolCallRecord {
  name: string;
  success: boolean;
  error?: string;
}

export interface HeadlessWorktreeInfo {
  workspaceId: string;
  worktreePath: string;
  baseCommit: string;
  workspaceState: string;
  changedFiles: string[];
  diff?: string;
}

export interface HeadlessUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
}

export interface HeadlessAskOptions {
  prompt: string;
  system?: string;
  model?: string;
  maxTokens?: number;
  disableThinking?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** セッションログに残す呼び出し元 (`headless` = CLI の ask/exec, `mcp` = MCP サーバー経由)。 省略時は `headless`。 */
  surface?: string;
}

export interface HeadlessExecOptions {
  task: string;
  mode?: HeadlessMode;
  allowBash?: boolean;
  model?: string;
  maxTurns?: number;
  cwd?: string;
  system?: string;
  expected?: ExpectedOutputSpec;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** セッションログに残す呼び出し元 (`headless` = CLI の ask/exec, `mcp` = MCP サーバー経由)。 省略時は `headless`。 */
  surface?: string;
  /** 完了時にハーネスが作業フォルダで実行する検証コマンド (edit / worktree のみ) */
  verifyCommand?: string;
  /** 検証コマンドのタイムアウト (既定 600 秒) */
  verifyTimeoutMs?: number;
  /** 最初の依頼に行番号付きで載せるファイル (`path` または `path:開始-終了`) */
  contextFiles?: string[];
  /** 前回の exec の sessionId。 保存した会話の続きとして実行する (read-only / edit のみ) */
  resumeSessionId?: string;
}

export interface HeadlessStatusOptions {
  probe?: boolean;
}

export interface HeadlessAskResult {
  schemaVersion: 1;
  command: "ask";
  ok: boolean;
  model: string | null;
  provider: string | null;
  answer: string;
  usage: HeadlessUsage | null;
  durationMs: number;
  error: HeadlessError | null;
}

export interface HeadlessExecResult {
  schemaVersion: 1;
  command: "exec";
  ok: boolean;
  mode: HeadlessMode;
  model: string | null;
  provider: string | null;
  answer: string;
  turns: number;
  toolCalls: HeadlessToolCallRecord[];
  changedFiles: string[];
  worktree: HeadlessWorktreeInfo | null;
  validation: ValidationReport;
  usage: HeadlessUsage | null;
  durationMs: number;
  error: HeadlessError | null;
  /** 続き実行 (`--resume`) に使う ID。 会話を保存できなかったときは null */
  sessionId?: string | null;
  /** 続き実行のとき、 元の sessionId */
  resumedFrom?: string;
  /** `--verify-cmd` を指定したときの検証結果。 指定しなければ null */
  verification?: VerificationReport | null;
}

export interface HeadlessModelSlotInfo {
  slot: string;
  entryId: string;
  name: string;
  providerType: string;
  model: string;
  contextWindow?: number;
}

export interface HeadlessStatusResult {
  schemaVersion: 1;
  command: "status";
  ok: boolean;
  configured: boolean;
  defaultModel: {
    providerType: string;
    model: string;
    contextWindow?: number;
  } | null;
  slots: HeadlessModelSlotInfo[];
  registeredModelsCount: number;
  supportedModes: HeadlessMode[];
  queue: {
    running: boolean;
    pending: number;
  };
  probe?: {
    ok: boolean;
    error?: string;
  };
  error: HeadlessError | null;
}
