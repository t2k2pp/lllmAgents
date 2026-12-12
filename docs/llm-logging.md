# LLM対話ログ設計

## 背景と問題

現状 `~/.localllm/logs/sessions/<sid>_<agent>.jsonl` には LLM の `request` と `response` の2種類しか記録されない。これが原因で:

- HTTP エラー本文 (500 等) が一切残らない (`http-client.ts:134` で throw 後、捕捉ログ無し)
- プロバイダ層のストリーム error chunk も残らない (`azure-anthropic.ts:204` で error chunk yield → `second-llm-manager.ts:137` で throw)
- 接続リトライの履歴が残らない (`agent-loop.ts:500-514`)
- ツール実行結果がログ記録されない (history にしか残らない)
- `tokensIn/tokensOut` は型上は定義されているが `agent-loop.ts:486` で渡されていないため常に undefined

「Azure Claude 4.5 が Mac で 500 を返す」のような事象を後追いするための情報が壊滅的に不足している。

## 設計原則: ログを2系統に分離する

ログには **目的が異なる2系統** がある。これを1ファイルに同居させると、片方のために情報が削られて、もう片方が困る。

| 系統 | 目的 | 内容の決まり方 | レベル概念 |
|---|---|---|---|
| **LLM I/O JSONL** | モデル入出力とツール往復の診断・集計 | 調査に必要な差分を、機密値と容量を制限して保存 | なし |
| **運用ログ** | 人間が **トレースする** (エラー調査・性能・警告) | レベルで取捨選択 | TRACE/DEBUG/INFO/WARN/ERROR |

**重要な不変条件**: どちらのログも壊れても作業は止めない。`/resume` の正典は `~/.localllm/sessions/*.json` であり、LLM I/O JSONLを完全会話履歴として扱わない。

## セッションJSONL (`~/.localllm/logs/sessions/<sid>_<agent>.jsonl`)

### event types

診断とループ分析に使うイベント:

| type | 内容 | 必須性 |
|---|---|---|
| `request` | 前回requestと最初に食い違った位置以降のmessages、変更時だけtools、messageOffset / messageTotal (messageOffset が前回の messageTotal より小さい = 既存メッセージが書き換わった) | ✅ |
| `response` | text + thinking + toolCalls + finishReason + tokensIn + tokensOut + tokensCached (サーバ報告時のみ) | ✅ |
| `tool_result` | toolCallId + toolName + input + output + success + durationMs | ✅ |
| `prefix_break` | 送信済みの部分が変わった記録 (messageOffset / previousTotal / toolsChanged / reasons / unexpected)。docs/prompt-prefix-stability.md §7.3 | ✅ |
| `log_limit` | 単一ファイル上限へ到達し、続きのファイルへ切り替えた事実 (`continuedIn` = 続きのファイル名) | 上限到達時 |
| `run_result` | ヘッドレス実行 (ask/exec, MCP) 1 回の結末 (command / ok / mode / turns / changedFiles / errorCode / answer) | ヘッドレス実行時 |

すべての値は書込み前に機密キーと既知token形式をマスクする。極端に長い文字列は切り詰める。単一ファイルは既定32 MiBで区切り、続きは `<sid>_<agent>.2.jsonl`、 `.3.jsonl` … へ書く (以前は上限で追記を止めていたため、長いセッションの後半が丸ごと残らなかった。2026-12-13 変更)。古いファイルは `logging.retention` で消える。

各行には書き込み時に文脈タグ `roomId` / `surface` / `cwd` を入れる。 `surface` は `cli` / `discord` / `slack` のほか、ヘッドレス実行では `headless` (CLI の `localllm ask/exec`) / `mcp` (`localllm mcp serve` 経由)。ヘッドレス実行は Room を持たないため `cwd` (exec は作業フォルダ、 ask はプロセスの作業フォルダ) でどのプロジェクトの記録かを残す。

### ヘッドレス実行のログ

`localllm ask` / `localllm exec` / `localllm mcp serve` (`localllm_ask` / `localllm_delegate`) も対話と同じ場所に記録する。呼び出し 1 回を 1 セッションとし、ファイルは `~/.localllm/logs/sessions/<sid>-<乱数4桁>_headless.jsonl`。並びは `request` → `response` (→ `tool_result` …) → `run_result`。入力の誤りで実行しなかったときも、依頼 (`request`) と `run_result` (ok=false) は残す。記録の失敗は実行を止めない。

### スキーマ (TypeScript)

```typescript
interface SessionLogBase {
  ts: string;
  turn: number;
  agentId: string;
}

interface SessionRequestLog extends SessionLogBase {
  type: "request";
  model: string;
  messages: Message[];
  messageOffset: number;
  messageTotal: number;
  tools?: ToolDefinition[];
}

interface SessionResponseLog extends SessionLogBase {
  type: "response";
  model: string;
  thinking?: string;
  text?: string;
  toolCalls?: ToolCall[];
  tokensIn?: number;
  tokensOut?: number;
  tokensCached?: number;     // プロンプトキャッシュで再利用された入力トークン数 (サーバ報告時のみ)
  durationMs?: number;
  finishReason?: string;
}

interface SessionToolResultLog extends SessionLogBase {
  type: "tool_result";
  toolCallId: string;
  toolName: string;
  input: unknown;            // パース失敗時は raw string
  output: string;
  success: boolean;
  error?: string;
  durationMs: number;
}

interface SessionPrefixBreakLog extends SessionLogBase {
  type: "prefix_break";
  messageOffset: number;     // 前回 request と最初に食い違った位置
  previousTotal: number;     // 前回 request の件数
  toolsChanged: boolean;     // tools 定義が変わったか
  reasons: string[];         // 申告された書き換え理由 (ephemeral-purge / thinking-clear / replace / compress / system-prompt / clear)
  unexpected: boolean;       // 理由の申告が無い = 予期しない破壊
}
```

### 含めないもの (運用ログの仕事)

- HTTP エラーステータス・本文
- プロバイダ層の error chunk
- 接続リトライ
- 送信ワイヤフォーマット (Anthropic 変換後の body 等)
- 内部状態のデバッグ情報

## 運用ログ (`~/.localllm/logs/ops/<sid>.jsonl`)

人間が `jq` でフィルタしながら読むことを想定し、JSONL 形式に統一。

### レベル定義

| level | 内容 | 例 |
|---|---|---|
| ERROR | 失敗・例外 | HTTP 500、stream error、未捕捉例外 |
| WARN | 異常だが継続できる | 接続リトライ、レート制限、フォールバック発動 |
| INFO | 主要イベント | ターン開始/終了、モデル切替、セッション開始/復元 |
| DEBUG | 調査用詳細 | ツール引数全文、コンテキスト圧縮の判定根拠 |
| TRACE | 全量 | 送信ワイヤ body、SSE 生チャンク |

各レベルは下位レベルを **包含する** (level=DEBUG なら DEBUG/INFO/WARN/ERROR 全部出る)。デフォルト `INFO`。

### スキーマ

```typescript
interface OpsLogEntry {
  ts: string;             // ISO timestamp
  level: "trace" | "debug" | "info" | "warn" | "error";
  agentId: string;        // "main" | "second-llm-consult" | "second-llm-agent" | sub-agent ID
  category: string;       // "http" | "stream" | "retry" | "turn" | "tool" | "session" | ...
  message: string;        // 人間可読メッセージ
  data?: Record<string, unknown>;  // 構造化詳細 (HTTP status, URL, error stack 等)
}
```

### エラーパスごとの記録ポイント

| 場所 | level | category | 内容 |
|---|---|---|---|
| `http-client.ts` `httpPostStream` 非200 | error | http | status, url, body (先頭4KB), method |
| `azure-anthropic.ts` doChat catch | error | stream | provider, url, error message, stack |
| `azure-anthropic.ts` doChat (LLM_DEBUG_HTTP) | trace | http | wire body, headers (キーマスク) |
| `parseAnthropicStream` error chunk | error | stream | error type, message |
| `agent-loop.ts` 接続リトライ | warn | retry | attempt, max, waitMs, error |
| `agent-loop.ts` ターン境界 | info | turn | iteration, msgCount, contextWindow |
| `agent-loop.ts` ツール実行 catch (parallel) | error | tool | toolName, error |
| `second-llm-manager.ts` consult catch | error | second-llm | model, error |

### 機密データの扱い

- API キー (`x-api-key` / `Authorization`) は常にマスク (`***`)
- TRACE で wire body を出すときも、Anthropic では平文だが HTTP ヘッダの認証情報はマスク
- ユーザープロンプト本文も機密情報を含み得る。ローカル保存であっても、機密キー名・Bearer token・主要API token形式は常にマスクする
- request には送った本文 (messages と tools の JSON) のおおよそのバイト数 `requestBytes` を書く (413 の原因を見分けるため)
- 画像の data URL (`data:image/…;base64,…`) は `[image <mime> <bytes>B]` に置き換えて書く (`redactImageDataUrls`。 [in-context-vision-design.md](in-context-vision-design.md) §7)

## 設定

`~/.localllm/config.json`:

```json
{
  "logging": {
    "ops": {
      "enabled": true,
      "level": "info",
      "path": "~/.localllm/logs/ops/<sid>.jsonl"
    },
    "retention": {
      "logMaxAgeDays": 30,
      "logMaxTotalMb": 256,
      "sessionMaxCount": 100
    }
  }
}
```

`<sid>` はセッション開始時に確定。path 内の `~` と `<sid>` を起動時に展開する。

### 動的変更

REPL コマンド `/loglevel [trace|debug|info|warn|error]` を追加:
- 引数なし: 現在の level を表示
- 引数あり: その level に変更 (config には保存しない、当該セッション内のみ)

## 実装範囲

### A. セッションJSONL 拡張 (`src/agent/llm-logger.ts`)
- `LLMToolResultLog` 型と `logToolResult()` メソッド追加
- 既存 `request`/`response` イベントは互換維持
- `agent-loop.ts:486` で tokensIn/tokensOut を渡す

### B. 運用ログ新設 (`src/utils/ops-logger.ts`)
- `OpsLogger` クラス: `trace/debug/info/warn/error` メソッド
- レベル比較・JSONL append
- グローバルインスタンス + `getOpsLogger()` ヘルパー (sub-agent等から共有)
- `setOpsLogLevel()` で動的変更

### C. config 拡張 (`src/config/types.ts`)
- `LoggingConfig` 型追加
- `getDefaultConfig()` にデフォルト追加 (`ops.enabled: true, ops.level: "info"`)

### D. エラーパス配線
- `http-client.ts`: 非200 throw 前に `opsLogger.error("http", ...)`
- `azure-anthropic.ts`: error chunk 生成時に `opsLogger.error("stream", ...)` 、LLM_DEBUG_HTTP 相当を TRACE 出力に統合
- `agent-loop.ts`: 接続リトライで `opsLogger.warn("retry", ...)`、ターン境界で `opsLogger.info("turn", ...)`
- `executeSingleTool` / `executeToolsParallel`: 結果を `llmLogger.logToolResult()` に記録、失敗時は `opsLogger.error("tool", ...)`
- `second-llm-manager.ts`: catch 内で `opsLogger.error("second-llm", ...)`

### E. REPL コマンド (`src/cli/repl.ts`)
- `/loglevel` を `completer.ts` と `renderer.ts` のヘルプにも追加

### F. 動作確認
- 故意に Azure エンドポイントを壊して 500 を発生させ、`~/.localllm/logs/ops/*.jsonl` に `error` 行が出ることを確認
- セッションJSONL は `tool_result` 込みで完結することを確認
- `/loglevel debug` で wire body 等が追加で出ることを確認

## 影響範囲

- 既存セッションJSONL の読み手はリポジトリ内に存在しない (確認済) → 互換性懸念なし
- 既存 console logger (`src/utils/logger.ts`) は残す。ops-logger とは独立 (前者は人間向け表示、後者はファイル永続化)
