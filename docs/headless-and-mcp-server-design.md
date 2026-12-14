# 設計書: ヘッドレス実行モード & Stdio MCP サーバー

> **作成日**: 2026-12-12
> **ステータス**: `implemented`（実装・検証完了）
> **関連ドキュメント**: [external_design.md](external_design.md) / [internal_design.md](internal_design.md) / [model-registry.md](model-registry.md) / [model-orchestration.md](model-orchestration.md) / [mcp-tool-permission-design.md](mcp-tool-permission-design.md) / [sequential-execution.md](sequential-execution.md) / [AGENTS.md](../AGENTS.md)
> **ToDo**: [todo-headless-and-mcp-server.md](todo-headless-and-mcp-server.md)
> **引き継ぎ書**: [handover-headless-and-mcp-server.md](handover-headless-and-mcp-server.md)

---

## §1 背景と目的

Antigravity 上のオーケストレーター（Claude / Gemini 等の外部 AI エージェント）、CI パイプライン、シェルスクリプトなどから、`localllm`（ローカル LLM および登録済みモデル群）を外部ワーカー／ツールとして安全かつ構造化して呼び出せるようにする。

既存の `localllm` は対話型 REPL、Discord（`--background`）、Slack（`--slack`）を中心とした設計であり、以下の課題があった。

1. **単発ヘッドレス実行手段の不在**: `claude -p` のように「1 回の指示を実行し、構造化 JSON と終了コードだけを返す」CLI 入口がなく、ウェルカム表示や ANSI 装飾が混入して機械処理しづらい。
2. **非TTY権限確認の停止・拒否**: 要確認ツール（`file_write`, `file_edit`, `bash` 等）を非対話で動かそうとすると、`PermissionManager` が stdin 読み取り待ち（`nonTTYReader.readLine()`）に入り停止または拒否される。
3. **MCP サーバー機能の不在**: `src/mcp/` は外部 MCP サーバーを使うクライアント機能のみを持ち、外部オーケストレーターから `localllm` 自身をツールとして常駐呼び出しする手段がない。

本設計では、**提案B（ヘッドレス CLI: `localllm ask` / `localllm exec`）** と **提案A（Stdio MCP サーバー: `localllm mcp serve`）** を、共通の実行コア（`src/headless/`）の上に構築する。

---

## §2 設計原則（非交渉条件）

1. **フェイルファスト（暗黙代替なし）**
   - 設定ファイル未作成、メインモデル未設定、暗号化 `apiKey` の合言葉未設定、指定モデル参照（`--model` / `model`）の解決不可、未許可ツール呼び出し、LLM サーバー不通、レート制限到達はいずれも対話プロンプトを出さず、別モデルや別モードへ暗黙フォールバックせず、原因と回復手順を明示して失敗する。
2. **逐次実行（並列ファンアウト禁止）**
   - `AGENTS.md` の方針に従い、同一プロセス内（特に常駐 MCP サーバー）ではグローバル FIFO 逐次キュー（`SerialExecutionQueue`）を通して LLM 呼び出しを直列化し、同一ローカル LLM サーバーへの並列投入を防ぐ。
   - プロバイダがレート制限エラー（`isRateLimitError`）を返した場合は自動リトライ・別モデル代替を行わず、即座に失敗を返す。
3. **stdout / stderr の厳格分離**
   - `localllm ask` / `localllm exec` / `localllm mcp serve` は `src/index.ts` で `installOutputRouter()` および `screen.start()` より前に分岐し、TUI・バナー・スピナーを起動しない。
   - `localllm mcp serve` および `--output-format json` 実行中は、`console.log` / `console.info` / `console.warn` / `console.debug` を stderr へリダイレクトし、生の stdout（`process.stdout` への直接書き込み）は構造化 JSON または JSON-RPC 2.0 NDJSON フレーム専用とする。
   - stdout を汚さないことと、記録を残さないことは別。ask / exec（MCP の `localllm_ask` / `localllm_delegate` を含む）は対話と同じ LLM I/O ログ `~/.localllm/logs/sessions/<sid>_headless.jsonl` に request / response / tool_result / run_result を書く（`surface` = `headless` または `mcp`、 `cwd` つき。docs/llm-logging.md「ヘッドレス実行のログ」）。記録が残らない実行経路は作らない。
4. **ランタイム依存追加なし**
   - MCP サーバーは既存 `src/mcp/mcp-client.ts` / `src/mcp/types.ts` と対になる自前の JSON-RPC 2.0 over NDJSON stdio 実装とし、新規 npm 依存を追加しない（`npm audit`・Windows SEA exe 配布との完全互換を維持する）。
5. **既存機能・実データへの無影響**
   - 既存の対話 REPL / Discord / Slack の挙動は変えない。
   - 自動テストは `tests/setup/isolate-home.ts` または一時 `HOME` / `USERPROFILE` ＋ モック HTTP LLM サーバーで完結させ、利用者の実データ（`~/.localllm`）を参照・変更しない。

---

## §3 アーキテクチャ全体像

共通ヘッドレス実行コア（`src/headless/`）を中心に、CLI 入口と MCP サーバー入口を薄いアダプタとして接続する。

```text
  [CLI: localllm ask / exec]        [MCP: localllm mcp serve]
      (src/headless/cli.ts)            (src/mcp/serve-cli.ts)
                \                               /
                 \                             /
                  v                           v
        +-----------------------------------------------+
        |      src/mcp/mcp-server.ts (JSON-RPC 2.0)     |
        +-----------------------------------------------+
                                |
                                v
        +-----------------------------------------------+
        |   src/headless/runner.ts (共通実行コア)        |
        |   - runHeadlessStatus()                       |
        |   - runHeadlessAsk()                          |
        |   - runHeadlessExec()                         |
        +-----------------------------------------------+
          |           |                |             |
          v           v                v             v
   serial-queue  model-runtime  output-validator  stdio-guard
                      |
          +-----------+-----------+
          v                       v
  PermissionManager         WorktreeManager
  (nonInteractive: true)    (mode: "worktree")
```

### 配置予定ファイル・変更対象

| ファイル | 役割 |
|---|---|
| `src/headless/types.ts` | 入力オプション・構造化出力型（`HeadlessAskResult`, `HeadlessExecResult`, `HeadlessStatusResult`, `HeadlessError`, `HeadlessMode`, `ExpectedOutputSpec`, `ValidationReport`） |
| `src/headless/serial-queue.ts` | プロセス内グローバル FIFO 逐次実行キュー（待機数・Abort/キャンセル対応） |
| `src/headless/stdio-guard.ts` | 生 stdout ライター保持と `console.*` の stderr リダイレクト（復元関数付き） |
| `src/headless/model-runtime.ts` | 非対話モデル解決（`loadConfig` + `reconcileSlotsFromConfig` + `resolveModelRef`、暗号化キー・未設定の fail-fast 検査、プロバイダ生成、モデル/スロット一覧取得） |
| `src/headless/output-validator.ts` | 期待出力検証（`expected_file_path`, `expected_file_contains`, `expected_response_contains`, `expected_min_bytes`）。既存 `src/tools/definitions/federated-delegate.ts` と仕様を統一（可能な範囲で共通化） |
| `src/headless/runner.ts` | `runHeadlessStatus()`, `runHeadlessAsk()`, `runHeadlessExec()` の実装（軽量ツールセット、非対話権限、worktree 隔離、反復ループ、トークン集計、エラー分類） |
| `src/headless/cli.ts` | `localllm ask` / `localllm exec` の引数パース、stdin 読み取り、text/json 出力、終了コード変換 |
| `src/mcp/mcp-server.ts` | Stdio MCP サーバー本体（JSON-RPC 2.0 over NDJSON、`initialize` / `notifications/initialized` / `ping` / `tools/list` / `tools/call`） |
| `src/mcp/serve-cli.ts` | `localllm mcp serve` の引数パースと起動処理 |
| `src/security/permission-manager.ts` | `nonInteractive` オプション追加（`askUserWithScope` / `askUserComputerUse` で stdin 待ちせず即 fail-closed 拒否） |
| `src/index.ts` | `ask` / `exec` / `mcp` サブコマンド分岐（`unity` 分岐直後、`installOutputRouter()` より前）と `HELP_TEXT` 更新 |

---

## §4 権限・安全性モデル（非対話モード）

ヘッドレス実行および MCP 経由の委譲は常に非対話であるため、`PermissionManager` に `nonInteractive?: boolean` オプションを導入する。`nonInteractive: true` の場合、確認ダイアログや `nonTTYReader.readLine()` には進まず即座に `{ allowed: false, reason: "非対話モードのため確認が必要な操作は拒否されました (fail-closed)" }` を返す。

### 実行モード（`HeadlessMode`）

| モード | 登録ツール | 権限設定 | 用途と挙動 |
|---|---|---|---|
| `read-only`（既定） | `file_read`, `glob`, `grep` | `autorunMode: false`, `nonInteractive: true` | コード調査・読み取り専用タスク。書き込み・`bash`・外部通信ツールは一切登録しない。 |
| `edit` | `file_read`, `file_write`, `file_edit`, `glob`, `grep`（`allowBash: true` 指定時のみ `bash` 追加） | `autorunMode: true`, `nonInteractive: true` | サンドボックス内の非破壊編集のみ自動許可。サンドボックス外パス、破壊的コマンド（`isDestructiveCommand`）、`ask`/`deny` ルール、CoT 不整合は即拒否。 |
| `worktree` | `edit` と同等（ただし Native Windows では既存仕様どおり `bash` を実行前ブロック/除外） | `autorunMode: true`, `nonInteractive: true` + `WorktreeManager` | 隔離 detached worktree を作成して実行し、変更ファイル一覧と diff を返却。変更があれば worktree を保持して ID/パスを返し、変更なしなら自動削除。 |

### 軽量ワーカープロファイル
- ヘッドレス実行では起動オーバーヘッドとローカル LLM のコンテキスト消費を抑えるため、以下を登録しない。
  - `computer_*`, `browser_*`, `game_smoke`, `ask_user`, `enter_plan_mode`, `exit_plan_mode`, `schedule_*`, `task`, `second_llm_agent`, `federated_delegate`
  - 外部 MCP サーバー接続（再帰呼び出し・起動遅延防止）
  - REPL 用のウェルカム表示・セッション自動復元・スラッシュコマンド機構
- **再帰委譲の防止**: `ToolExecutor` に `ROOT_ANCESTORS` ではなく委譲コンテキストを渡し、サブエージェント／セカンド LLM への無限連鎖を防ぐ。

---

## §5 CLI 仕様（提案B: `localllm ask` / `localllm exec`）

### §5.1 `localllm ask`（ツールなし単発推論）

テキスト要約・分類・変換・雛形生成・コード説明など、ツール呼び出しを伴わない軽量推論向けコマンド。

```text
localllm ask [options]
  -p, --prompt <text>           プロンプト文字列（省略時は非TTY stdin から全文読み込み）
      --model <ref>             使用モデル参照 (slot名 / id:<id> / name:<名前>)。既定: main
      --system <text>           システムプロンプト上書き
      --max-tokens <N>          最大生成トークン数
      --no-thinking             思考出力を抑制 (disableThinking: true)
      --output-format <fmt>     text | json (既定: text)
      --timeout <sec>           時間上限の秒数 (既定: なし)
  -h, --help                    ヘルプ表示
```

### §5.2 `localllm exec`（ツール付き自律実行）

ファイル調査・編集・テスト検証などのマルチターン作業を実行するコマンド。

```text
localllm exec [options]
  -p, --prompt <text>                  タスク指示（省略時は非TTY stdin から全文読み込み）
      --mode <mode>                    read-only | edit | worktree (既定: read-only)
      --allow-bash                     edit / worktree モードで bash ツールを許可
      --model <ref>                    使用モデル参照 (既定: main)
      --max-turns <N>                  最大ターン数 1..30 (既定: 15)
      --cwd <path>                     作業ディレクトリ (既定: process.cwd())
      --expected-file <path>           検証: 期待ファイルのパス
      --expected-contains <regex>      検証: 期待ファイル内の必須パターン
      --expected-response-contains <regex>  検証: 最終回答内の必須パターン
      --expected-min-bytes <N>         検証: 期待ファイルの最小バイト数
      --verify-cmd <command>           完了時にハーネスが作業フォルダで実行する検証コマンド (edit / worktree)。
                                       失敗したら出力をワーカーへ渡し、残りターンで直させる
      --verify-timeout <sec>           検証コマンド 1 回の上限秒数 (既定: 1800)
      --context-file <path[:a-b]|path#見出し>
                                       最初の依頼に行番号付きで載せるファイル・行範囲・Markdown の節
                                       (複数指定可、作業フォルダ内のみ。ファイルの外を指す行範囲は拒否)
      --resume <sessionId>             前回の exec の会話の続きとして実行 (read-only / edit)。-p は空でもよい
      --system-file <path>             追加の system 指示をファイルから読む (--system と同時指定不可)
      --output-format <fmt>            text | json (既定: text)
      --timeout <sec>                  時間上限の秒数 (既定: なし。ローカル LLM の遅さで打ち切らない。
                                       固まりは通信層が検出。ハーネスの検証時間は数えない)
  -h, --help                           ヘルプ表示
```

`--verify-cmd` / `--context-file` / `--resume`、ターン上限での最終報告（`MAX_TURNS_REACHED`）、`file_edit` の `edits` 配列の詳細は [headless-worker-efficiency-design.md](headless-worker-efficiency-design.md) を正とする。

### §5.3 終了コード規約

| 終了コード | 意味 |
|---|---|
| `0` | 正常終了（`exec` で検証条件が指定された場合は validation 通過を含む） |
| `1` | 実行時エラー（LLM 接続失敗、レート制限、最大ターン到達、validation 失敗、権限拒否による中断等） |
| `2` | 入力・設定エラー（不正オプション、プロンプト空、モデル未設定、暗号化キーの合言葉不足、存在しない `cwd`） |

### §5.4 構造化 JSON 出力スキーマ（`schemaVersion: 1`）

`--output-format json` の場合、成功時も失敗時も stdout に 1 つの JSON オブジェクトを出力する。

```json
{
  "schemaVersion": 1,
  "command": "exec",
  "ok": true,
  "mode": "read-only",
  "model": "qwen3.5:27b",
  "provider": "ollama",
  "answer": "最終応答テキスト",
  "turns": 3,
  "toolCalls": [
    { "name": "file_read", "success": true }
  ],
  "changedFiles": [],
  "worktree": null,
  "validation": {
    "checked": false,
    "passed": true,
    "reasons": []
  },
  "usage": {
    "promptTokens": 1200,
    "completionTokens": 340,
    "cachedTokens": 800
  },
  "durationMs": 1850,
  "error": null,
  "sessionId": "2026-12-14T01-02-03-abcd",
  "verification": null
}
```

`sessionId`（続き実行用。保存できなければ `null`）、`resumedFrom`（続き実行のときだけ）、`verification`（`--verify-cmd` 指定時の `{ command, passed, exitCode, timedOut, attempts, durationMs, output }`、未指定なら `null`）は [headless-worker-efficiency-design.md](headless-worker-efficiency-design.md) §5 で追加した項目（`schemaVersion` は 1 のまま）。

失敗時は `ok: false` となり、`error` に `{ "code": "MODEL_UNAVAILABLE" | "VALIDATION_FAILED" | "MAX_TURNS_REACHED" | "VERIFY_FAILED" | "RATE_LIMITED" | "EXECUTION_ERROR" | "INVALID_ARGUMENT" | "TIMEOUT", "message": "...", "recovery": "..." }` を格納する。`MAX_TURNS_REACHED` のときも `answer` にはワーカーの最終報告（済んだ変更・残り・最後のエラー・次の一手）が入る。

---

## §6 Stdio MCP サーバー仕様（提案A: `localllm mcp serve`）

### §6.1 起動コマンドとトランスポート

```text
localllm mcp serve [options]
  --cwd <path>                     基準作業ディレクトリ (既定: process.cwd())
  --default-mode <mode>            localllm_delegate の既定モード: read-only | edit | worktree (既定: read-only)
  -h, --help                       ヘルプ表示
```

- トランスポート: JSON-RPC 2.0 over NDJSON（1 行 1 メッセージ、`\n` 区切り、`src/mcp/mcp-client.ts` と完全互換）。
- プロトコルバージョン: `initialize` 時にクライアントが要求したバージョン（`2025-03-26` または `2024-11-05`）へネゴシエート（未知の場合は `2024-11-05` を返却）。
- 対応メソッド:
  - `initialize` → `{ protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "localllm-mcp-server", version } }`
  - `notifications/initialized` → 通知（応答なし）
  - `ping` → `{}`
  - `tools/list` → 公開ツール一覧
  - `tools/call` → ツール実行（`SerialExecutionQueue` により逐次実行）。JSON-RPC レベルの異常は `error`、ツール業務失敗は `result: { content: [...], structuredContent: ..., isError: true }` を返す。

### §6.2 公開ツール一覧

1. **`localllm_status`**（`annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }`）
   - 入力: `{ probe?: boolean }`
   - 出力: 登録済みスロット（`main` / `second` / `vision` / 名前付きスロット）とモデル一覧、既定モデル、対応モード、`SerialExecutionQueue` 状態。`probe: true` のときはモデルプロバイダへ接続確認を行う（失敗時は暗黙代替せず失敗理由を返す）。

2. **`localllm_ask`**（`annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true }`）
   - 入力:
     - `prompt` (string, required)
     - `system` (string, optional)
     - `model` (string, optional)
     - `max_tokens` (integer, optional)
     - `disable_thinking` (boolean, optional)
     - `timeout_ms` (integer, optional)
   - 出力: `HeadlessAskResult` の構造化 JSON（`content: [{ type: "text", text }]` + `structuredContent`）。

3. **`localllm_delegate`**（`annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }`）
   - 入力:
     - `task` (string, required)
     - `mode` (`"read-only" | "edit" | "worktree"`, optional, 既定: サーバー起動時の `--default-mode` = `read-only`)
     - `allow_bash` (boolean, optional, 既定: `false`)
     - `model` (string, optional)
     - `max_turns` (integer, optional, 1..30, 既定: `15`)
     - `cwd` (string, optional)
     - `expected_file_path` (string, optional)
     - `expected_file_contains` (string, optional)
     - `expected_response_contains` (string, optional)
     - `expected_min_bytes` (integer, optional)
     - `timeout_ms` (integer, optional)
     - `verify_cmd` (string, optional) / `verify_timeout_ms` (integer, optional): ハーネスによる検証コマンド
     - `context_files` (string[], optional): 事前読込するファイル（`path` または `path:開始-終了`）
     - `resume_session_id` (string, optional): 前回結果の `sessionId`。続き実行では `mode` / `cwd` を省くと前回の値を使う
   - 出力: `HeadlessExecResult` の構造化 JSON（`content: [{ type: "text", text }]` + `structuredContent`）。validation 失敗や実行失敗時は `isError: true`。

### §6.3 Antigravity 連携設定例とオーケストレーション規約

#### 1. `mcp_config.json` 登録例

`~/.gemini/config/mcp_config.json`（または利用環境の `mcp_config.json`）へ登録する（事前に `npm run build` または `npm run build:deploy` を実行しておく）。

```json
{
  "mcpServers": {
    "localllm": {
      "command": "node",
      "args": [
        "C:/Users/osia3/GitProjects/claudeclone/lllmAgents/dist/index.js",
        "mcp",
        "serve",
        "--cwd",
        "C:/Users/osia3/GitProjects/claudeclone/lllmAgents"
      ]
    }
  }
}
```

Windows 配布 exe（`deploy/localllm.exe`）を使う場合は `"command": ".../localllm.exe"`, `"args": ["mcp", "serve", "--cwd", "..."]` を指定する。

#### 2. 推奨オーケストレーション Skill テンプレート（`.agents/skills/localllm-worker/SKILL.md`）

Antigravity 側のオーケストレーターが適切な場面だけで `localllm` MCP ツールを使うよう、以下のようなプロジェクト Skill を定義して運用することを推奨する。

```markdown
---
name: localllm-worker
description: Delegate bounded, well-specified tasks or standalone summarization to the local LLM via localllm MCP tools.
---

# LocalLLM Worker Delegation Rules

1. **Pre-flight**: Call `localllm_status` (`probe: true`) before the first delegation if model availability is unknown. Do not retry silently if unavailable; report the blocker or execute the task directly.
2. **Sequential Only**: Never issue parallel `localllm_ask` or `localllm_delegate` calls to the same local server. Wait for each result before sending the next.
3. **Use `localllm_ask` for**:
   - Standalone summarization, classification, translation, or boilerplate generation with no filesystem access needed.
4. **Use `localllm_delegate` for**:
   - Read-only code/log inspection (`mode: "read-only"`).
   - Bounded edits (`mode: "edit"` or `mode: "worktree"`) **only** when expected output can be verified (`expected_file_path` / `expected_file_contains` / `expected_response_contains`).
5. **Failure Ownership**: If validation fails or the local model reaches `max_turns` / `RATE_LIMITED`, inspect the returned diff/error and take over on the orchestrator rather than looping retries blindly.
6. **Let the harness verify**: Pass `verify_cmd` (e.g. the test command) and trust `verification.passed`; do not re-run the same tests yourself. Pass the files the worker must touch via `context_files` instead of pasting their content into `task`.
7. **Resume instead of rewriting**: On `MAX_TURNS_REACHED` / `VERIFY_FAILED`, read `answer` (the worker's final report) and `verification.output`; if the remaining work is sound, call again with `resume_session_id` rather than writing a new fix prompt.
```

---

## §7 検証・評価計画

### §7.1 自動テスト（モック LLM + 一時ホーム隔離）
1. **ユニットテスト（`tests/headless/` および `tests/mcp/`）**:
   - `serial-queue.test.ts`: 複数リクエストの FIFO 直列化、エラー後の後続継続、Abort/タイムアウト処理
   - `stdio-guard.test.ts`: `console.log`/`warn` が stderr へ迂回し、生 stdout が汚れないこと・復元できること
   - `output-validator.test.ts`: 期待ファイル存在・最小バイト数・中身正規表現・応答正規表現・不正正規表現の処理
   - `model-runtime.test.ts`: 未設定・不正 ref・暗号化キー未復号時の fail-fast、正常解決
   - `permission-manager.non-interactive.test.ts`: 非対話モードで stdin を読まずに即拒否すること
   - `runner.test.ts`: `read-only` で書き込みツール非公開、`edit` でサンドボックス内作成可・外パス拒否、レート制限エラー時の即失敗、`maxTurns` 到達
   - `cli.test.ts`: `ask` / `exec` 引数パース・終了コード（0 / 1 / 2）・JSON スキーマ検証
   - `mcp-server.test.ts`: JSON-RPC `initialize` / `ping` / `tools/list` / `tools/call` / 不正 JSON / 未知メソッド / 逐次実行の検証
2. **E2E 結合テスト（`tests/e2e/headless-mcp.e2e.test.ts`）**:
   - 一時ディレクトリ（`HOME`/`USERPROFILE` 隔離）＋ モック OpenAI 互換 HTTP サーバーを起動し、ビルド済み/tsx 経由の実子プロセスに対して以下を検証:
     - `localllm ask --output-format json` の stdout 純粋 JSON 出力と終了コード
     - `localllm exec --mode read-only` / `--mode edit` / validation 成否と終了コード
     - 既存 `MCPClient`（`src/mcp/mcp-client.ts`）から `localllm mcp serve` へ実際に接続し、`tools/list` → `localllm_status` → `localllm_ask` → `localllm_delegate` を呼び出す dogfooding 結合テスト
3. **CI・パッケージ検証**:
   - `npm run lint`（`tsc --noEmit && biome check .`）
   - `npm run test:coverage`
   - `npm run test:e2e`
   - `npm run validate:package`
   - GitHub Actions CI（Ubuntu / macOS / Windows + Windows SEA exe smoke）全通過

### §7.2 実機評価手順（一時ホーム隔離）
実データ（`~/.localllm`）を汚さないよう、一時 `HOME` / `USERPROFILE` にローカル LLM（Ollama / llama.cpp 等）向け最小設定を置いて評価を行う:

```powershell
$evalHome = Join-Path $env:TEMP ("localllm-eval-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path (Join-Path $evalHome ".localllm") -Force | Out-Null
# 1. 一時ホームに最小 config.json を配置して疎通確認
$env:HOME = $evalHome; $env:USERPROFILE = $evalHome
node dist/index.js ask -p "1行で応答してください" --output-format json
node dist/index.js exec -p "README.md の見出しを列挙してください" --mode read-only --output-format json
```

1. `localllm ask` 単発推論の応答速度・JSON 出力安定性
2. `localllm exec --mode read-only` と `--mode worktree` でのツール自律実行精度と安全性
3. Antigravity からの MCP 接続（`localllm_status` / `localllm_ask` / `localllm_delegate`）疎通とコンテキスト節約効果

---

## §8 実装・検証実績

| マイルストーン | 内容 | コミット SHA | CI Run / 結果 |
|---|---|---|---|
| M1 | 設計書・ToDo・引き継ぎ書作成＋ランタイム依存脆弱性解消 | `b97a022` / `dc9768e` | `48983172653`（全 5 ジョブ success） |
| M2 | 共通ヘッドレス実行コア（`src/headless/`）＋非対話権限＋単体テスト | `1a7c981` | `48984668356`（全 5 ジョブ success） |
| M3 | ヘッドレス CLI（`localllm ask` / `localllm exec`）＋ E2E テスト | `0d8e3de` | `48985650718`（全 5 ジョブ success） |
| M4 | Stdio MCP サーバー（`localllm mcp serve`）＋ `MCPClient` 結合 E2E | `f930301` | `48986635988`（全 5 ジョブ success） |

### 確認済み評価項目
- **ビルド済み CLI スモーク（`npm run build` 後、`dist/index.js`）**:
  - `node dist/index.js --help` / `ask --help` / `exec --help` / `mcp --help`: すべて終了コード `0` で専用ヘルプを出力。
  - 設定未作成の一時ホームで `node dist/index.js ask -p "hi" --output-format json`: セットアップウィザードに入らず即終了コード `2` と純粋 JSON（`error.code = "CONFIG_MISSING"`）を出力。
- **自動テスト網羅**:
  - 単体テスト: `tests/headless/`（5 ファイル）・`tests/mcp/mcp-server.test.ts`・`tests/security/permission-manager-non-interactive.test.ts`
  - E2E テスト: `tests/e2e/headless-mcp.e2e.test.ts`（`ask` JSON/stdin、`exec` read-only/edit+validation/失敗/未設定、既存 `MCPClient` から `localllm mcp serve` 接続の `status`/`ask`/`delegate` 連続実行の 3 シナリオが全通過）
  - パッケージ検証: `npm run validate:package`（580 files / 9.7 MiB unpacked で通過）
