# 内部設計書 (Internal Design)

> **バージョン**: 統合版 (2026-03-15) / 2026-10-25 docs 整理で実装と照合し直した

本ドキュメントでは、LocalLLM Agent の内部アーキテクチャ、コンポーネント間の連携構造、モジュール設計、データの流れについて定義します。

---

## 1. ソフトウェア・アーキテクチャ

システムは、CLIフロントエンドからLLMプロバイダまで、責務ごとにモジュール化されたレイヤードアーキテクチャを採用しています。

```mermaid
graph TD
    classDef ui fill:#e1f5fe,stroke:#0288d1;
    classDef core fill:#fff3e0,stroke:#f57c00;
    classDef infra fill:#f1f8e9,stroke:#689f38;
    classDef sec fill:#ffebee,stroke:#d32f2f;

    subgraph "Presentation Layer (CLI)"
        REPL[cli/repl.ts]:::ui
        Renderer[cli/renderer.ts]:::ui
    end

    subgraph "Application Core Layer"
        AL[AgentLoop]:::core
        PM[PlanManager]:::core
        SM[SubAgentManager]:::core
        CM[ReductionEvent / ContextBudget]:::core
        Mem[MessageHistory]:::core
    end

    subgraph "Domain / Services Layer"
        TR[ToolRegistry]:::core
        TE[ToolExecutor]:::core
        SR[SkillRegistry]:::core
        HM[HookManager]:::core
        RL[RuleLoader]:::core
    end

    subgraph "Security Layer"
        Perm[PermissionManager]:::sec
        Sand[Sandbox]:::sec
        RE[RuleEngine]:::sec
    end

    subgraph "Infrastructure Layer"
        Prov[Provider Interfaces]:::infra
        Clients[Ollama / LMStudio / vLLM等]:::infra
        Play[PlaywrightManager]:::infra
        MCP[MCPManager]:::infra
    end

    REPL --> |User Input| AL
    AL --> Mem
    AL --> CM
    AL <--> |Status / Events| PM
    AL --> |Delegation| SM
    AL --> |Inference Request| Prov
    Prov --> Clients

    AL --> |Parse Tool Calls| TE
    TE --> |Check Tools| TR
    TE --> |Check Skills| SR
    TE --> |Authorize| Perm
    TE --> |Lifecycle Hooks| HM

    Perm --> Sand
    Perm --> RE

    TE --> |Execute Web| Play

    AL --> RL
    MCP --> TR
```

### 1.1 ディレクトリ構成

```
src/
├── agent/          - AgentLoop, PlanManager, MessageHistory, SystemPrompt, コンテキストの整理 (context-budget / reduction-event / reduction-stages / reduction-summary / prewarm / side-call / cache-miss / tool-result-limit)
├── agents/         - エージェント定義ファイル (.md) とローダー
├── tools/          - ToolRegistry, ToolExecutor, 組み込みツール定義
├── providers/      - LLMプロバイダ (Ollama, LMStudio, llama.cpp, vLLM)
├── cli/            - REPL, レンダラー, 補完 (completer)
├── hooks/          - HookManager (Pre/PostToolUse, Session lifecycle)
├── rules/          - RuleLoader + builtin rules (security, coding-style, git-workflow)
├── skills/         - SkillRegistry + builtin skills (dev-workflow, code-review, research 等)
├── workflow-learning/ - browser/computer tool軌跡のsanitizationとproject skill化
├── security/       - PermissionManager, Sandbox, RuleEngine
├── config/         - ConfigManager, セットアップウィザード
├── browser/        - PlaywrightManager
├── mcp/            - MCPManager, MCPClient
├── plugins/        - PluginLoader（manifest・path検証、component source統合）
├── loop/           - session-scoped LoopManager（/loop + schedule tools）
├── tenacious/      - TenaciousRunner（試行錯誤モード: /try コマンド）
├── second-llm/     - SecondLLMManager (consult / agent / evaluator への委任)、 連続委任ガード
├── goal-loop/      - /goal-loop (決定的な検証コマンドの終了コード 0 まで反復)
├── checkpoint/     - 自動チェックポイント (シャドウ Git)
├── git/            - git 呼び出し、 sub-agent の managed worktree (WorktreeManager)
├── cost/           - トークン・コストの記録と集計 (/cost)、 予算ガード
├── image/          - 画像生成 (Azure GPT Images / SD WebUI / ComfyUI)
├── computer-use/   - Native Computer Use の OS 別ドライバ (Windows / macOS / Linux X11)
├── discord/        - Discord の受信 (Gateway 方式) と /ask の登録
├── slack/          - Slack bot (Socket Mode)
├── unity/          - `localllm unity setup|doctor` (Unity スキル bundle の導入)
├── types/          - 外部ライブラリの型定義の補い
├── utils/          - http-client, discord, slack, non-tty-reader, platform, logger, atomic-file 等
└── index.ts        - エントリポイント・初期化 (起動オプションは docs/external_design.md §2.5)
```

---

## 2. コンポーネント詳細・内部ロジック

### 2.1 AgentLoop の実行フロー

メインとなる思考ループ（推論とツール実行のサイクル）のフローを以下に示します。

**ツールの実行は既定で 1 件ずつ (逐次)**: `maxParallelTools` の既定は 1 で、 1 回の応答に複数のツール呼び出しがあっても順番に実行し、
停止の結果 (中断・レート制限など) が出たら残りは未実行として履歴に残します。 `maxParallelTools` を 2 以上にした場合 (`/parallel <N>`) だけ、
その数まで同時に実行します (`executeToolsParallel`)。 逐次のときはバックグラウンドの `task` 委任も実行前に断ります。 経緯は `docs/sequential-execution.md`。

**作業回数の上限は無い (ループ点検)**: 以前の `MAX_TOOL_ITERATIONS` (固定の上限 100) は 2026-10-14 に廃止しました。
代わりに、 能力ティアごとの `loopCheckInterval` 回 (T1 30 / T2 20 / T3 15) ごとに直近の区間を点検します (`judgeLoopWindow`)。
ToDo の完了やファイルの変更があれば進んでいるとみなし、 進捗が無く呼び出しの半分以上が同じ (名前 + 引数) の繰り返しなら「ループの疑い」 とします。
1 回目はやり方を見直すよう促す揮発メッセージを入れ、 続けて 2 回目も疑いなら、 終わったこと / 残りを並べた報告 (`buildLoopStopReport`) を出して止めます。
止めた後は「続けて」 で再開できます。 経緯は `docs/archive/todo-request-elaboration.md` 第 4 段。

```mermaid
sequenceDiagram
    participant User
    participant Loop as AgentLoop
    participant Context as ReductionEvent
    participant LLM as Provider (LLM)
    participant Exec as ToolExecutor

    User->>Loop: メッセージ入力
    Loop->>Loop: 入力の検査 (入らなければ断る)・新しい依頼の区切り (規則 2)
    Loop->>Loop: Historyに追加

    loop 回数の上限なし (loopCheckInterval 回ごとにループ点検)
        Loop->>Loop: 先読みの終わりを待つ・ToDo/Goal の区切り (規則 2)
        Loop->>Loop: P を測る (直前の usage + その後の推定)
        alt P + R > W (規則 1)
            Loop->>Context: runReductionEvent("forced")
            Context->>Context: 写しに前処理・段階 0〜2
            opt まだ足りない
                Context->>LLM: 今の並び + 要約の指示 (summarize)
                LLM-->>Context: 要約
            end
            Context->>Loop: replaceMessages を 1 回 (失敗なら本体を呼ばずに止める)
        end
        Note over Loop: 🔄 LLM待機スピナー開始
        Loop->>LLM: chatWithTools(History + 末尾に状態通知, maxTokens = O)
        LLM-->>Loop: Stream Response (Text + ToolCalls)
        Note over Loop: ✔ スピナー停止

        alt ToolCallsあり
            Loop->>Exec: execute(ToolCall 1)
            Loop->>Exec: execute(ToolCall 2) (既定は 1 の後。 maxParallelTools ≥ 2 なら同時)
            Exec-->>Loop: 実行結果 1 & 2
            Loop->>Loop: 1 件の上限と合計 T で切って Historyに追加 -> (次ループへ)
        else ToolCallsなし (完了)
            Loop-->>User: 最終回答の出力
            break Loop終了
        end
    end

    Loop->>Loop: 依頼の終わりの区切り (規則 2)。 整理したら先読みを裏で送る
```

### 2.2 サブエージェントのライフサイクル (`SubAgentManager`)

複雑なタスクを分割処理するために、独立した内部エージェントを生成します。

```mermaid
stateDiagram-v2
    state "AgentLoop (Main)" as Main
    state "SubAgentManager" as SAM

    Main --> SAM : taskツール実行

    state SAM {
        [*] --> Initialize: タイプ決定(plan, explore, bash等)
        Initialize --> CreateWorktree: isolation=worktree / clean HEADをdetached checkout
        CreateWorktree --> IsolateContext: identity検証・lock
        Initialize --> IsolateContext: 独自のHistory空間生成
        IsolateContext --> SubLoop: 子AgentLoop実行
        SubLoop --> ToolExec: 限定されたツール群の使用
        ToolExec --> SubLoop
        Main --> SubLoop: task_send / FIFO mailbox
        SubLoop --> SubLoop: LLM abort / 未実行tool skip / 次turn
        SubLoop --> Finalize: タスク完了報告生成
        SubLoop --> Cancelled: task_cancel / AbortSignal
        ToolExec --> Cancelled: tool完了後に中断を検出
        Finalize --> Retain: 変更・独自commitあり / durable metadata
        Finalize --> Cleanup: 変更なし / unlock・remove
        Cancelled --> Retain: 変更ありは保持
    }

    SAM --> Main : 報告/結果をMainのHistoryへ追加
```

background taskは`running / completed / failed / cancelled`を明示追跡します。`task_list`は本文を含まない
metadataだけを返し、`task_cancel`は進行中のproviderへ`AbortSignal`を伝播します。取消後に遅れてproviderが
解決しても状態を上書きしません。`task_output`で終端結果を回収すると管理Mapから除去します。

`task_send`はrunning taskのFIFO mailboxへ親agent由来の追加指示を積みます。LLM生成中は同じ
`AbortSignal`で古い生成を中断し、providerがsignalを無視しても返却されたtool callは実行しません。
tool実行中は強制停止せず、現在の1件を履歴へ反映した後、同じassistant turnに残るtool callへskip結果を
補ってtool pairingを維持します。次turn冒頭で追加指示を受付順にuser-roleへ注入しますが、
`[parent-follow-up]`を付けて実ユーザー入力と区別します。本文は`task_list`とtool応答へ返しません。
mailboxは20件、指示は1件4000文字、総LLM呼出は30回を上限とし、管理toolはmain orchestrator専権です。

`isolation: worktree`では`WorkspaceContext`をSubAgent/ToolExecutorへ渡し、相対pathをagent固有のdetached
checkoutへ解決します。file toolはrealpath containmentでsymlink/junctionと未作成の子pathを検査し、bashは
worktree cwdとOS sandbox write rootを要求します。Native Windowsはshell writeをworktreeだけへ強制できないため
bashを実行前に拒否し、WSL2またはfile toolを案内します。未知のplugin/MCP filesystem tool、main絶対path、
parent traversal、`git -C`/`--git-dir`/`--work-tree`等もpermission判定前に拒否します。

`WorktreeManager`はagent IDだけを外部キーにし、lock付きmetadataをmanaged rootへatomic保存します。変更なしは
自動除去、変更・cancel・process再起動は保持し、`task_diff`で確認後に`task_apply`または`task_discard`で終端します。
applyはcleanかつ同一baseのmainに限り、tracked binary patchとuntracked排他的copyを適用後、path/type/mode/hashが
完全一致した時だけworktreeを除去します。競合や検証不一致では自動3-way・stash・shared fallbackを行いません。

### 2.3 プランモード (`PlanManager`) による状態制御

「計画なしに破壊的変更を行うこと」を防ぐため、プラン（設計）フェーズにモードを分離しています。

```mermaid
stateDiagram-v2
    [*] --> idle

    idle --> planning : `/plan` コマンド<br>または `enter_plan_mode`

    planning --> planning : 調査(read-only tools)
    planning --> awaiting_approval : `exit_plan_mode(plan_file)`

    awaiting_approval --> approved : ユーザーが[Y]承認
    awaiting_approval --> rejected : ユーザーが[N]拒否 (修正指示)

    rejected --> planning : フィードバックを基に再設計
    approved --> idle : 計画に基づき<br>実行用ツール(write等)を解禁
```

### 2.4 Agent Core のその他の主要コンポーネント

- **コンテキストの整理 (整理イベント)**
  次の本体呼び出しが必ず枠に入るよう、 予約 R で整理の時期を決め、 決まった段階で履歴を 1 回だけ書き換えます。 詳細は §2.5、 正本は `docs/context-reduction-redesign.md`。
  旧 ContextManager (割合の閾値・圧縮/忘却/hybrid の 3 方式・区切りでの自動リセット) は 2026-10-25 に削除しました。

- **SessionManager（セッション永続化）**
  LLMのプロバイダ情報や会話履歴（Tool executionの結果含む）を JSON 形式で `~/.localllm/sessions/` 配下に自動保存・復元し、ターミナルを再起動しても前回の続きから作業を再開できるライフサイクルを管理します。

- **ProjectContext（CLAUDE.md 対応）**
  ワークスペースのルートに `CLAUDE.md` ファイルが存在する場合、それを自動的に検出し、System Promptの一部としてLLMにインジェクションします。これによりプロジェクト固有のコーディング規約や方針をエージェントに遵守させます。

- **Memory（自動記憶機能）**
  会話コンテキストとは独立した永続記憶（`~/.localllm/memory/MEMORY.md`）を操作します。エージェント自身が必要と判断した知識やユーザーの好みを永続化します。

### 2.5 コンテキストの整理の内部

正本は `docs/context-reduction-redesign.md` (以下「設計書」)。 モジュールと役割:

| モジュール (`src/agent/`) | 役割 |
|---|---|
| `context-budget.ts` | 予算の計算。 `computeContextBudget` (R = O + T + M + S)、 `measurePromptSize` (P。 直前の本体呼び出しの usage + その後に足したものの推定、 無ければ全体の推定)、 `exceedsForcedLimit` (規則 1: P + R > W)、 `exceedsBoundaryLimit` (規則 2: P + R + G > W)、 `computeReductionGoal` (目標 W − R − G・最低量 F = max(32,768, G ÷ 2))、 `RequestGrowthTracker` (G = 直近 3 件の依頼の増分の最大。 既定 80,000、 (W − R) ÷ 2 で頭打ち。 `SessionData.requestGrowth` に保存)、 `checkContextWindowFits` (起動時の枠の検査)、 `checkUserInputFits` (入力の検査) |
| `capability-tier.ts` | `TIER_CONTEXT_BUDGETS`: ティアごとの O / T / M / S / ツール結果 1 件の上限 / K (`modelCapabilities` では上書きできない別の定数) |
| `tool-result-limit.ts` | `ToolResultBatch`: 1 回の応答のツール結果を、 1 件の上限 (トークン数) と合計 T で頭と尻尾を残して切る |
| `reduction-stages.ts` | `applyReductionStages`: 写しに前処理 (終わった依頼の揮発メッセージ・思考) と段階 0〜2 を最後まで当てる純粋な関数。 保護するツール、 忘却の記録 (`insertTombstone`) |
| `reduction-summary.ts` | 段階 3: 範囲の決定 (`selectSummaryRange`)、 今の並び + 指示 1 件での要約の呼び出し (`requestSummary`。 思考の設定は本体と同じ)、 8 見出しの型の検査、 写しへの当てはめ、 状態の渡し直し |
| `reduction-event.ts` | 整理イベント `runReductionEvent`: 前処理・段階 0〜2 → (規則 2 は減る量の見込みが最低量 F に届かなければ、 要約を呼ばず書き換えずに見送る。 `assessReductionWorth`・`reduction_skipped`) → 必要なら段階 3 → 対の検証 → `MessageHistory.replaceMessages(写し, "reduction:<id>")` を 1 回。 失敗なら写しを捨てる。 `reduction_event` の記録、 `/context` の見込み (`previewReduction`) |
| `prewarm.ts` | 先読み: 本体と同じ組み立て (`buildMainCallRequest`) の出力上限だけ 1 にして送り、 応答を捨てる (`PrewarmRunner`。 本体・脇の呼び出しは終わりを待つ) |
| `side-call.ts` | 本体の会話ループ以外の LLM 呼び出しの入口 `sideCall(目的, …)`。 `side_call` を記録し、 先読み中は待つ |
| `cache-miss.ts` | `diagnoseCacheMiss`: 本体呼び出しの `tokensCached` が「比べる相手 (前回の本体呼び出しか、 その後に送り終えた先読み) の入力 − 4,096」 を下回ったら、 間の整理・書き換え理由・脇の呼び出しを原因に、 相手との並びのずれ (`divergence`) を添えて `cache_miss` に記録 |
| `prompt-fingerprint.ts` | 送った並びの指紋 (設定・道具の定義・messages の 1 件ずつの短いハッシュ)。 本体呼び出しの `request`、 先読み・要約の `side_call` に残し、 ずれ始めの位置を求める |
| `task-handoff.ts` / `task-handoff-tracker.ts` | タスクごとの引き継ぎ文書 (正本。 `~/.localllm/sessions/<id>.tasks/`)。 区切り・整理の差し替えの直前 (`beforeRewrite`) に書き、 別の依頼では前のタスクを 1 行のポインタに畳む (正本は `docs/task-handoff-design.md`) |

AgentLoop との組み込み:
- 本体呼び出しの再試行ループの先頭で、 先読みの終わりを待ち (`PrewarmRunner.wait`)、 記録しておいた区切り (ToDo の全部完了・Goal の達成) を判定し、
  規則 1 (`enforceForcedLimit`) を状態通知の添付の前に判定する。 規則 1 の整理に失敗したら本体を呼ばずに止める (終わり方 `context_reduction_failed`)。
- 本体呼び出しには `maxTokens = O` を渡す。 本体・要約・先読みの送り方は `buildMainCallRequest` の 1 つで組み立てる (前方一致を崩さないため)。
- `run()` の始めに入力の検査 (`checkUserInput`) と新しい依頼の区切り、 終わりに依頼の終わりの区切り (`finishRequest`) を判定する。
  依頼の終わりの整理と `/compact` (`runReductionEvent("manual")`) が成功したら先読みを送る。 再開 (`--resume` / `/resume` / `/fork`) の後は `prewarmAfterResume()`。
- 応答のたびの履歴の書き換え (揮発メッセージ・思考の除去) はしない。 揮発の印は `Message.ephemeral` に持ち、 送る前に外す (セッションに保存される)。
  除くのは次の整理イベントの前処理 (`docs/ephemeral-context-design.md` の 2026-10-25 改訂)。
- 段階 3 の要約に失敗したときは設定 `context.summaryFailure` (`continue` / `stop`) に従う。
- 脇の呼び出しの思考: 意図の分類・完了判定 (`intent-classifier.ts`)、 進み具合の判定 (`progress-judge.ts`)、 Goal 昇格 (`goal-promotion.ts`)、 入力圧縮 (`compress-text.ts`) は
  `disableThinking: true` で呼ぶ (送るのは llamacpp / vllm のときだけで、 `chat_template_kwargs.enable_thinking=false`。 商用 API には送らない)。
  段階 3 の要約・先読みは本体と同じ並びを使うので思考の設定も本体と同じ (オフにすると前方一致が崩れる)。 引き継ぎメモ (`docs/handoff-design.md`) も思考を残す。
  経緯は `docs/archive/context-reduction-reasoning-model-fix.md`。
- 状態は `getReductionStatus()` / `getLastReductionEvent()` で `/context` / `/compact` の表示 (`src/cli/reduction-view.ts`) に渡す。 モデルには残量を伝えない。
- 旧設定キーは `src/config/context-keys-removal.ts` が起動時に 1 回だけ削除する (バックアップ・告知の仕組みは `one-time-migration.ts` で権限の移行と共通)。

---

## 3. セキュリティ層：サンドボックス

本システムのサンドボックス機構は、OSレベルの仮想化（コンテナ等）ではなく、アプリケーション層（Node.js）での「パスの文字列評価」によるシンプルなアーキテクチャを採用しています。

```mermaid
sequenceDiagram
    participant Tool as Tool (file_read 等)
    participant PM as PermissionManager
    participant Sandbox as Sandbox
    participant OS as File System

    Tool->>PM: 対象パス(targetPath)での操作要求
    PM->>Sandbox: isPathAllowed(targetPath)

    Note over Sandbox: 1. パスの正規化<br/>resolved = safeResolvePath(targetPath)
    Note over Sandbox: 2. 許可リストとの前方一致比較<br/>pathStartsWith(resolved, allowedDir)

    alt 許可リストのパスから始まる場合
        Sandbox-->>PM: true (許可)
        PM->>OS: ファイル操作の実行
    else 許可リスト外・不正パスの場合
        Sandbox-->>PM: false (拒否)
        PM-->>Tool: Error: サンドボックス外です
    end
```

### 3.1 許可ディレクトリの初期化

システム起動時、`Sandbox` クラスは以下の領域を安全なディレクトリリスト (`allowedDirs`) としてメモリ上に保持します。

1. `process.cwd()` : エージェントを起動した現在の作業ディレクトリ
2. `os.homedir() + "/.localllm"` : エージェントの挙動を管理する設定領域
3. `config.json` の `allowedDirectories` パラメータで指定された追加パス

### 3.2 評価ロジックと制約

`safeResolvePath()`（`src/utils/platform.ts`）により `path.resolve()` + `fs.realpathSync()` を組み合わせて相対パス・シンボリックリンクを解決し、許可リストと前方一致（`pathStartsWith()`）で判定します。

- **Windows対応**: `normalizeWindowsPath()` によりパスの大文字・小文字統一、8.3短縮パス解決、UNCパス正規化を実施
- **Linux/macOS対応**: `fs.realpathSync()` によりシンボリックリンクを実体パスに解決
- **テスト**: `tests/security/sandbox.test.ts`

---

## 4. インターフェース設計（クラス構造）

```mermaid
classDiagram
    class AgentLoop {
        -history: MessageHistory
        -requestGrowth: RequestGrowthTracker
        -prewarm: PrewarmRunner
        -cacheMissCauses: CacheMissCauseCollector
        -toolExecutor: ToolExecutor
        -planManager: PlanManager
        -permissions: PermissionManager
        -intentClassifier: IntentClassifier
        +run(userMessage) Promise~void~
        -executeToolsParallel(toolCalls) Promise~void~
        -executeSingleTool(toolCall) Promise~void~
        -getFilteredToolDefs() ToolDefinition[]
        +getProvider() BaseProvider
        +getModel() string
        +getToolRegistry() ToolRegistry
        +getPermissions() PermissionManager
        +setPlanManager(pm) void
    }

    class ToolExecutor {
        -registry: ToolRegistry
        -permissions: PermissionManager
        -hookManager: HookManager
        +execute(ToolCall) Promise~ToolResult~
    }

    class HookManager {
        -hooks: HookDefinition[]
        -loaded: boolean
        +loadHooks(projectDir?) void
        +runPreToolHooks(toolName, params) Promise~PreHookResult~
        +runPostToolHooks(toolName, params, result) Promise~void~
        +runSessionHooks(type) Promise~void~
    }

    class RuleLoader {
        +loadAllRules() Rule[]
        +formatForSystemPrompt() string
    }

    class IntentClassifier {
        +classifyIntent(text, context) Promise~IntentType~
        +classifyCompletion(text) Promise~CompletionType~
    }

    class AgentDefinitionLoader {
        -definitions: Map
        -loaded: boolean
        +loadAll() AgentDefinition[]
        +get(name) AgentDefinition
    }

    class SubAgentManager {
        -parentAgent: AgentLoop
        -backgroundTasks: Map
        +launchForeground(type, desc, prompt) Promise~SubAgentResult~
        +launchBackground(type, desc, prompt) string
        +launchParallel(tasks) Promise~SubAgentResult[]~
        +getResult(taskId) SubAgentResult
        +listBackgroundTasks() BackgroundTaskSnapshot[]
        +cancelBackground(taskId) CancelStatus
    }

    class PlanManager {
        -state: PlanState
        -plansDir: string
        +enterPlanMode() void
        +exitPlanMode(planContent) void
        +requestApproval(planContent) Promise~boolean~
        +getState() PlanState
        +isInPlanMode() boolean
    }

    class SkillRegistry {
        -skills: Map
        +register(skill) void
        +get(name) Skill
        +list() Skill[]
        +getTriggers() Map
    }

    class BaseProvider {
        <<interface>>
        +chat(options) AsyncGenerator
        +chatWithTools(options) AsyncGenerator
    }

    AgentLoop --> ToolExecutor
    AgentLoop --> BaseProvider
    AgentLoop --> PlanManager
    AgentLoop --> IntentClassifier
    ToolExecutor --> HookManager
    SubAgentManager --> AgentLoop : creates child
    AgentLoop ..> SkillRegistry
    AgentLoop ..> RuleLoader : via buildSystemPrompt
    SubAgentManager ..> AgentDefinitionLoader
```

---

## 5. HookManager アーキテクチャ

### 概要

`HookManager`（`src/hooks/hook-manager.ts`）は、ツール実行のライフサイクルとセッションのライフサイクルにユーザー定義のシェルコマンドを差し込む機構です。`ToolExecutor` に注入され、ツール実行の前後にフックコマンドを実行します。

### クラス構造

```mermaid
classDiagram
    class HookManager {
        -hooks: HookDefinition[]
        -loaded: boolean
        +loadHooks(projectDir?: string) void
        +runPreToolHooks(toolName, params) Promise~PreHookResult~
        +runPostToolHooks(toolName, params, result) Promise~void~
        +runSessionHooks(type: "start"|"stop") Promise~void~
        +count: number
        +isLoaded: boolean
        -loadFromFile(filePath) void
        -getMatching(type, toolName, params) HookDefinition[]
        -buildEnv(toolName, params, result?) Record~string, string~
        -extractFilePath(params) string|undefined
    }

    class HookDefinition {
        type: HookType
        matcher?: HookMatcher
        command: string
        description?: string
    }

    class HookMatcher {
        tool?: string
        filePattern?: string
    }

    class PreHookResult {
        proceed: boolean
        message?: string
    }

    HookManager --> HookDefinition
    HookDefinition --> HookMatcher
    HookManager --> PreHookResult
```

### ToolExecutor との統合

`ToolExecutor`（`src/tools/tool-executor.ts`）の `execute()` メソッド内で以下の順序で処理が行われます。

```mermaid
sequenceDiagram
    participant TE as ToolExecutor
    participant PM as PermissionManager
    participant HM as HookManager
    participant Tool as ToolHandler

    TE->>PM: checkToolPermission(toolName, params)
    alt 権限拒否
        PM-->>TE: {allowed: false}
        TE-->>TE: return Error
    end
    PM-->>TE: {allowed: true}

    TE->>HM: runPreToolHooks(toolName, params)
    alt PreHookがブロック (code !== 0)
        HM-->>TE: {proceed: false, message}
        TE-->>TE: return Error("Blocked by pre-tool hook")
    end
    HM-->>TE: {proceed: true}

    TE->>Tool: execute(params)
    Tool-->>TE: ToolResult

    TE->>HM: runPostToolHooks(toolName, params, result)
    HM-->>TE: (完了)
```

### 環境変数の構築 (`buildEnv`)

- `TOOL_NAME`: 常に設定
- `FILE_PATH`: `params.file_path ?? params.path ?? params.pattern ?? params.command` から抽出
- `TOOL_OUTPUT`, `TOOL_SUCCESS`, `TOOL_ERROR`: PostToolUse 時のみ `ToolResult` から設定

### フックのロード順序とマッチングロジック

`loadHooks(projectDir)` メソッドは以下の順序でファイルを読み込みます。

1. `{projectDir}/.claude/hooks.json`
2. `{projectDir}/.localllm/hooks.json`
3. `~/.localllm/hooks.json`

`matcher` が未指定のフックは、同じ `type` のすべてのツール実行にマッチします。`matcher.tool` が指定されている場合はツール名の完全一致、`matcher.filePattern` が指定されている場合は glob パターンマッチ（`*` と `**` をサポート）で判定します。

### index.ts での初期化

```typescript
const hookManager = new HookManager();
hookManager.loadHooks(process.cwd());

const agent = new AgentLoop(
  provider, model, toolRegistry, permissions,
  contextWindow,
  hookManager
);

await hookManager.runSessionHooks("start");
// ... REPL実行 ...
await hookManager.runSessionHooks("stop");
```

---

## 6. RuleLoader アーキテクチャ

### 概要

`RuleLoader`（`src/rules/rule-loader.ts`）は、Markdown 形式のルールファイルを複数のソースから読み込み、システムプロンプトに注入する機構です。

### クラス構造

```mermaid
classDiagram
    class RuleLoader {
        +loadAllRules() Rule[]
        +formatForSystemPrompt() string
    }

    class Rule {
        name: string
        content: string
        source: string
    }

    RuleLoader --> Rule
```

### ロード順序

`loadAllRules()` メソッドは以下の順序でルールを読み込みます（すべてのルールが結合されます）。

1. **builtin** (`src/rules/builtin/`): `import.meta.url` から相対パスで解決。組み込み3種（security.md, coding-style.md, git-workflow.md）
2. **user** (`~/.localllm/rules/`): `os.homedir()` ベース
3. **project** (`.claude/rules/`): `process.cwd()` ベース
4. **project** (`.localllm/rules/`): `process.cwd()` ベース

### システムプロンプトへの注入

`formatForSystemPrompt()` メソッドが以下の形式で文字列化し、`buildSystemPrompt()`（`src/agent/system-prompt.ts`）の中でシステムプロンプトの末尾付近に追加されます。

```
# ルール
以下のルールに常に従ってください。

{rule1.content}

{rule2.content}
...
```

---

## 7. IntentClassifier（2026-04-14 追加）

旧 ContextModeManager は廃止。代わりに以下を導入:

- **IntentClassifier** (`src/agent/intent-classifier.ts`): ユーザーメッセージの意図分類（task/question/conversation）とAI応答の完了判定。ヒューリスティック→LLM判定の2段構え。LLM 判定は脇の呼び出し (`sideCall("intent" / "completion")`)。

詳細: `docs/context-intelligence.md` の A 節を参照。 同時に入れた HierarchicalCompressor (3 層の階層的圧縮。 同書 B 節) は、
コンテキストの整理の作り直しで 2026-10-25 に削除した (§2.5)。

---

## 8. AgentDefinitionLoader アーキテクチャ

### 概要

`AgentDefinitionLoader`（`src/agents/agent-loader.ts`）は、Markdown + YAML フロントマター形式のエージェント定義ファイルを読み込み、サブエージェントの設定を提供します。

### クラス構造

```mermaid
classDiagram
    class AgentDefinitionLoader {
        -definitions: Map~string, AgentDefinition~
        -loaded: boolean
        +loadAll() AgentDefinition[]
        +get(name: string) AgentDefinition|undefined
        -getSearchPaths() string[]
    }

    class AgentDefinition {
        name: string
        description: string
        tools: string[]
        allowedTools: string[]
        skills: string[]
        modelRef?: string
        systemPrompt: string
        source: string
    }

    AgentDefinitionLoader --> AgentDefinition
```

### ロードの仕組み

- **遅延ロード（Lazy Loading）**: `get(name)` メソッドは内部で `this.loaded` フラグをチェックし、未ロードの場合は `loadAll()` を自動的に呼び出します。
- **ロード順序とオーバーライド**: `getSearchPaths()` が返すパスの順序で読み込み、**同名のエージェントは後のパスで上書き** されます（`Map.set()` による上書き）。

1. `src/agents/builtin/` （`import.meta.url` から `fileURLToPath` で解決）
2. `~/.localllm/agents/` （`getHomedir()` ベース）
3. `.localllm/agents/` （`path.resolve` = CWD相対）

- **フロントマターの解析 (`parseFrontmatter`)**: 独自の簡易 YAML パーサーで文字列値（クォート有無どちらも対応）とフロースタイル配列 `[a, b, c]` をサポート。

### 種類ごとの道具 (`tools:`)

`task` ツールで起動したサブエージェントに渡す道具は、 定義の `tools:` とメインの登録済みの道具の重なりから、 委任の決まり
(`excludedToolsFor`: `task` / plan mode の道具 / 管理の道具を子では除く) を引いたもの (`filterRegistryForAncestors`)。
道具の定義はサブエージェント自身のプロンプトの先頭に入るので、 `SubAgent` の生成時に 1 度だけ決め、 1 回の起動の中では変えない。

| 種類 | 意図 | 道具 |
|---|---|---|
| `explore` / `plan` | 読み取り専用の調査・計画 | file_read, glob, grep, web_fetch, web_search |
| `code-reviewer` | レビュー専任 (書き込まない) | file_read, glob, grep, bash |
| `bash` | コマンド実行 | bash, file_read, glob, grep |
| `general-purpose` | 全般 (書き込みあり) | file_read, file_write, file_edit, glob, grep, bash, web_fetch, web_search, todo_append, todo_mark, todo_delete, ask_user |

- 読み取りの道具 (file_read / glob / grep) は全部の種類にある。 書き込み (file_write / file_edit) は general-purpose だけ (既存の意図どおり)。
- 権限 (`PermissionManager`。 `security.rules` の deny・読める場所) はメインと同じものをサブエージェントの道具の実行にも当てる。
- 起動のたびに、 実際に渡した道具の一覧を動作ログ (info) に `[subagent] <id> (<種類>) の道具: …` と残す。 定義に書いてあるのに
  登録されていない道具 (例: 設定で無効の道具) は黙って落とさず、 `[subagent] <種類> の定義にある道具が登録されていません: …` を警告として残す。
- 2026-10-26 の確認: 実機で「`task` のサブエージェントが file_read を持たず bash で代わりにしていた」 との報告を受けて調べたが、
  src (と deploy/agents) の定義・登録・絞り込みでは全部の種類に file_read / glob / grep が渡っていた
  (`tests/agent/sub-agent-tools.test.ts` が組み込みの定義そのものを読んで確かめる)。 一覧が欠ける経路として残るのは、 利用者・作業フォルダの
  上書き定義 (`~/.localllm/agents/`・`.localllm/agents/`) と、 `context: fork` のスキルの `tools:` (スキルの書いた一覧に絞る)。
  次に起きたときは上の動作ログで、 渡した一覧に file_read が無かったのか、 有ったのにモデルが使わなかったのかを見分ける。

`SubAgent` 構築時は、agent定義の`skills`と`task`呼出の`skills`を有効な`SkillRegistry`で解決し、
重複除去した全文を元のsystem prompt末尾へ注入します。`${SKILL_DIR}`を解決してskill directoryを
sandbox許可へ追加し、不存在・無効skillはLLMを呼ぶ前にfail-loudとします。

明示plugin agent sourceは`AgentDefinitionLoader`のconstructorへ注入し、agent名を
`plugin-name:agent-name`へ、未修飾のpreload skillを同じplugin名前空間へ変換する。

### 組み込みエージェント（5種）

| ファイル | name | tools |
|:---|:---|:---|
| `explore.md` | explore | file_read, glob, grep, web_fetch, web_search |
| `plan.md` | plan | file_read, glob, grep, web_fetch, web_search |
| `general-purpose.md` | general-purpose | file_read, file_write, file_edit, glob, grep, bash, web_fetch, web_search, todo_append, todo_mark, todo_delete, ask_user |
| `bash.md` | bash | bash, file_read, glob, grep |
| `code-reviewer.md` | code-reviewer | file_read, glob, grep, bash |

---

## 9. MCPManager アーキテクチャ

`MCPManager`（`src/mcp/mcp-manager.ts`）は、MCP（Model Context Protocol）サーバーのライフサイクル管理と、発見されたツールの `ToolRegistry` への統合を担います。

### クラス図

```mermaid
classDiagram
    class MCPManager {
        -clients: Map~string, MCPClient~
        -configPaths: string[]
        +loadConfig() Record~string, MCPServerConfig~
        +connectAll(registry: ToolRegistry) Promise~number~
        +getConnectedServers() ServerInfo[]
        +disconnectAll() Promise~void~
        -createToolHandlers(client) ToolHandler[]
        -mcpToolToHandler(client, mcpTool) ToolHandler
    }

    class MCPClient {
        -config: MCPServerConfig
        -process: ChildProcess|null
        -pendingRequests: Map
        -buffer: string
        +name: string
        +connected: boolean
        +tools: MCPTool[]
        +serverInfo: MCPInitializeResult|null
        +connect() Promise~void~
        +callTool(params) Promise~MCPToolCallResult~
        +disconnect() Promise~void~
        -connectStdio() Promise~void~
        -connectSSE() Promise~void~
        -sendRequest(method, params) Promise~T~
        -handleResponse(msg) void
    }

    class MCPServerConfig {
        +name: string
        +transport: "stdio"|"sse"
        +command?: string
        +args?: string[]
        +env?: Record~string,string~
        +url?: string
    }

    MCPManager --> MCPClient
    MCPClient --> MCPServerConfig
    MCPManager ..> ToolRegistry : registers tools
    MCPManager ..> ToolHandler : creates
```

### 通信シーケンス（stdio トランスポート）

```mermaid
sequenceDiagram
    participant App as index.ts
    participant MM as MCPManager
    participant MC as MCPClient
    participant SP as MCP Server (子プロセス)
    participant TR as ToolRegistry

    App->>MM: connectAll(registry)
    MM->>MM: loadConfig()

    loop 各MCPサーバー
        MM->>MC: new MCPClient(config)
        MC->>SP: spawn(command, args)
        MC->>SP: {"method":"initialize",...}
        SP-->>MC: {"result":{"protocolVersion":...}}
        MC->>SP: {"method":"notifications/initialized"}
        MC->>SP: {"method":"tools/list"}
        SP-->>MC: {"result":{"tools":[...]}}
        MM->>MM: createToolHandlers(client)
        MM->>TR: register(toolHandler) ×N
    end

    Note over App,TR: LLMがMCPツールを呼び出す時

    App->>TR: get("mcp__server__tool")
    TR-->>App: ToolHandler
    App->>MC: callTool({name, arguments})
    MC->>SP: {"method":"tools/call","params":{...}}
    SP-->>MC: {"result":{"content":[...]}}
    MC-->>App: MCPToolCallResult

    Note over App,SP: セッション終了時
    App->>MM: disconnectAll()
    MM->>MC: disconnect()
    MC->>SP: SIGTERM
```

### 設定ファイルの読み込み順序

`loadConfig()` メソッドは以下の順序でファイルを読み込み、同名サーバーは後のパスで上書きされます。

1. `~/.localllm/mcp-servers.json`（ユーザーグローバル）
2. `{projectDir}/.localllm/mcp-servers.json`（プロジェクトローカル）
3. `{projectDir}/.claude/mcp-servers.json`（Claude Code互換）

### ツール命名規則

```
MCPTool { name: "read_file" }
  ↓ mcpToolToHandler()
ToolHandler { name: "mcp__filesystem__read_file" }
```

---

## 10. HTTP通信レイヤーのタイムアウト戦略

### 概要

`src/utils/http-client.ts` は、すべてのLLMプロバイダーおよびWeb系ツールが使用するHTTP通信の基盤モジュールです。ローカルLLMは応答に数分〜数十分を要するため、一般的なWebアプリケーションとは異なるタイムアウト設計が必要です。

### タイムアウト設計

| 関数 | 用途 | デフォルト |
|:---|:---|:---|
| `httpGet` | 接続確認（モデル一覧等） | 10秒 |
| `httpPost` | 非ストリーミングPOST | 5分 |
| `httpPostStream` (接続) | ストリーミング接続確立 | 2時間 |
| `httpPostStream` (アイドル) | ストリーム読み取り | 60分 |

### ストリーミングのタイムアウトアーキテクチャ

```mermaid
sequenceDiagram
    participant App as httpPostStream
    participant Undici as Node.js fetch (undici)
    participant LLM as ローカルLLMサーバー

    Note over App: 接続タイマー開始（2時間）
    App->>Undici: fetch(url, {dispatcher: streamAgent})
    Note over Undici: undici Agent:<br/>bodyTimeout=0<br/>headersTimeout=0
    Undici->>LLM: POST /v1/chat/completions
    LLM-->>Undici: HTTP 200 (ヘッダー)
    Undici-->>App: Response
    Note over App: 接続タイマーをクリア

    App->>App: wrapWithIdleTimeout(stream, 60分)
    Note over App: アイドルタイマー開始（60分）

    loop ストリーム読み取りループ
        LLM-->>App: SSE data chunk
        Note over App: アイドルタイマーリセット
    end

    alt 60分間データ受信なし
        Note over App: アイドルタイムアウト発動
        App->>App: AbortController.abort()
    end
```

**3層アーキテクチャ:**
1. **undici bodyTimeout の無効化**: `bodyTimeout: 0` / `headersTimeout: 0` のカスタム `Agent` を `dispatcher` として注入し、undici のデフォルト5分タイムアウトを無効化
2. **接続タイムアウト**: `fetch()` からレスポンスヘッダー受信までの最大待機時間（デフォルト2時間。 `DEFAULT_STREAM_CONNECT_TIMEOUT`）
3. **アイドルタイムアウト**: `wrapWithIdleTimeout()` がチャンク受信ごとにタイマーをリセット。60分間データが受信されない場合のみ中断

| 設計判断 | 理由 |
|:---|:---|
| アイドルタイムアウト60分 | 大型モデル（27B+）の最初のトークン生成に数分〜数十分かかることがある |
| 全体タイムアウトではなくアイドル | ストリーミング中はデータが断続的に到着する。全体時間制限では長い応答が途中で切れる |
| undici Agent をシングルトン化 | リクエストごとにAgentを生成すると接続プールが無駄になるため |

---

## 11. Discord通知統合

### 概要

LLMの応答生成完了時に、完了報告を自動的にDiscord / Slack の Webhook へ通知する機能です。ユーザーはターミナルを監視し続けることなく、別作業をしながら応答結果を受け取れます。

### アーキテクチャ

通知処理は、エージェントループが完了してREPLに制御が戻るタイミング（`src/cli/repl.ts`）で実行されます。 報告の形 (変更ファイル・コスト・所要時間) は `docs/task-report-notification-design.md`。これにより、AgentCoreやProviderに影響を与えず、オプショナルな機能として疎結合に保たれています。

```mermaid
sequenceDiagram
    participant User
    participant REPL as CLI (repl.ts)
    participant Loop as AgentLoop
    participant Config as ConfigManager
    participant Discord as Discord Webhook

    User->>REPL: メッセージを入力
    REPL->>Loop: run(userMessage)
    Loop-->>REPL: 実行完了 (History 更新)

    REPL->>Config: Discord / Slack 設定の確認 (enabled && webhookUrl)、 notifications.minDurationSec
    alt 設定有効 かつ 応答本文かツール実行がある
        REPL->>REPL: task_complete イベントから完了報告を組み立てる (formatTaskReport)
        REPL->>Discord: sendDiscordNotification() HTTP POST (Slack は sendSlackNotification)
    end
```

### Discord 2000文字制限への対応

Discordの1リクエストあたり2000文字制限に対し、`src/utils/discord.ts` 内の `sendDiscordNotification` が自動的に文字列をチャンクに分割し、複数回の POST リクエストとして順次送信します。分割時はなるべくキリの良い場所（改行など）で区切ります。

---

## 12. 非TTYモード対応と stdin 共有設計

### 背景・問題

パイプ入力（`printf "..." | npm run start`）のような非TTY環境で実行した際に、2つのバグが発生していました。

**バグ1: 並列ツール実行時の権限確認競合**
LLMが複数のツールを `Promise.allSettled` で並列実行すると、各ツールが同時に `inquirer.prompt` を呼び出します。非TTY時は stdin が閉じた瞬間に全インスタンスが `ExitPromptError: User force closed the prompt with 0 null` を投げてクラッシュしていました。

**バグ2: readline が stdin バッファを消費・破棄する問題**
REPL の `fallbackQuestion` が `readline.createInterface` を毎回作成し、`rl.close()` 時に readline の内部バッファに残っていた行データが失われていました。

### 解決策

#### NonTTYReader シングルトン (`src/utils/non-tty-reader.ts`)

readline インスタンスを **1つだけ** 作成し、REPL と PermissionManager で共有します。

```
stdin (pipe)
    │
    ▼
readline.Interface (1インスタンス, terminal: false)
    │
    ├─ "line" イベント
    │       ├─ waiters がある → 即時 resolve
    │       └─ waiters なし  → lineQueue に積む
    │
    └─ "close" イベント → 全 waiters を "" で resolve
```

`lineQueue`（先読みキュー）と `waiters`（待ちリスト）を使い、どちらが先に来ても正しく行データを受け渡します。

#### REPL fallbackQuestion の変更 (`src/cli/interactive-input.ts`)

```typescript
// 変更後
private fallbackQuestion(prefix: string): Promise<string> {
  process.stdout.write(prefix);
  return nonTTYReader.readLine();  // 共有シングルトンから読む
}
```

#### PermissionManager の修正 (`src/security/permission-manager.ts`)

```typescript
// 追加フィールド
private _permissionQueue: Promise<void> = Promise.resolve();

// askUserWithScope: 並列実行を直列化
private async askUserWithScope(...) {
  let resolveQueue!: () => void;
  const prev = this._permissionQueue;
  this._permissionQueue = new Promise<void>((r) => { resolveQueue = r; });
  await prev;  // 前の確認が終わるまで待つ

  try {
    if (!process.stdin.isTTY) {
      return await this.askUserNonTTY(toolName, cacheKey);  // 非TTY: テキストメニュー
    }
    // TTY: inquirer (変更なし) + ExitPromptError キャッチ追加
  } finally {
    resolveQueue();  // 次の確認を解放
  }
}
```

### 非TTY時の権限確認 UI

```
  [bash] $ node .../capture.js 1001
  1: 許可 (今回のみ)
  2: 許可 (bash をセッション中常に許可)
  3: 許可 (bash を設定に保存して常に許可)
  4: 拒否
  5: 中止
選択 [1-5]:
```

**重要**: パイプで数値を送ることで選択できます。**3は config.json を永続変更するため、テスト時は使用禁止。**

### 非TTYモードの適用範囲と制限

| 検証できること | 検証できないこと |
|---|---|
| ファイル生成・保存の成否 | Q→A対話の品質（応答が質問に対応しているか） |
| ツール権限確認の動作 | REPL入力フローのUX（補完・マルチライン等） |
| エラーハンドリング（非TTY経路） | モデルの会話文脈追跡 |
| ビルド・型エラーの有無 | ストリーミング表示のリアルタイム性 |

**REPL対話品質の検証が必要な場合は、必ず手動TTYセッションで確認すること。**

### 長時間タスクの推奨実行パターン

アウトプット品質が重要な長時間タスク（書籍生成・大規模リファクタ等）では、以下のパターンを推奨します。

```
1. バックグラウンド起動（最初のプロンプトのみ）
2. 30分ごとにログを tail -100 で確認
3. 出力を評価して追加指示を投入（別プロセスで追加パイプ）
4. 品質が基準を満たしたら次フェーズへ
```

---

## 13. VLLMProvider アーキテクチャ

### 前提: vLLM のセットアップ要件

vLLM サーバーはエージェント機能に必要なツールコール（`tool_choice: "auto"`）を使うために、以下のオプションを**必ず**指定して起動する必要があります:

```bash
vllm serve <モデル名> --enable-auto-tool-choice --tool-call-parser hermes
```

これらのオプションなしで起動した場合、ツールコールリクエストに対して HTTP 400 が返り、エラーとしてユーザーに通知されます。アプリ側での透過的なフォールバックは行いません。

### thinkingコンテンツフィルタリング

Qwen3 系の reasoning モデルは、vLLM の `--enable-reasoning` 未設定時に thinking コンテンツを `content` フィールドに直接含めます。`</think>` タグのみで thinking と実際の回答を区切る形式になります:

```
（thinking コンテンツ...）</think>

実際の回答...
```

`VLLMProvider.applyThinkFilter()` がこれに対応します。最初の `BUFFER_LIMIT`（2000文字）まで `</think>` を待ちバッファリングし、見つかればそれ以前を捨てて以降をストリーミングします。2000文字を超えた場合は thinking なしと判断してバッファをそのまま flush し、通常ストリーミングに切り替えます。これにより非 thinking モデルでもストリーミング感が維持されます。

```typescript
private async *applyThinkFilter(gen): AsyncGenerator<ChatChunk> {
  const BUFFER_LIMIT = 2000;
  let buffer = "";
  let thinkFilterDone = false;

  for await (const chunk of gen) {
    if (chunk.type === "text" && chunk.text && !thinkFilterDone) {
      buffer += chunk.text;
      const closeIdx = buffer.indexOf("</think>");
      if (closeIdx !== -1) {
        thinkFilterDone = true;
        yield { ...chunk, text: buffer.slice(closeIdx + 8) }; // </think> 以降のみ
      } else if (buffer.length >= BUFFER_LIMIT) {
        thinkFilterDone = true;
        yield { ...chunk, text: buffer }; // thinking なし → flush してストリーミング再開
      }
    } else {
      if (!thinkFilterDone && buffer && chunk.type === "done") {
        yield { type: "text", text: buffer }; // ストリーム完了まで </think> なし → そのまま yield
      }
      yield chunk;
    }
  }
}
```

このフィルタは `chat()` と `chatWithTools()` の両方に適用されます。

### tool-executor の空引数対応

vLLM のネイティブツールコールでは、引数なしのツール（例: `current_datetime`）を呼び出した際に、ストリーミングレスポンスの `arguments` フィールドが送られない場合があります。`ToolExecutor` は空文字列の場合に `{}` として扱います:

```typescript
const argsStr = toolCall.function.arguments?.trim();
params = argsStr ? JSON.parse(argsStr) : {};
```

### LM Studio の reasoning フィールド対応

LM Studio は thinking コンテンツを `reasoning_content` ではなく `reasoning` フィールドで返す場合があります。`OpenAICompatProvider` の SSEDelta 型に `reasoning` フィールドを追加し、`reasoning_content` と同様に thinking チャンクとして処理します。

---

## 14. 試行錯誤モード（TenaciousRunner）

### 14.1 概要

`src/tenacious/tenacious-runner.ts` が `/try` コマンドのオーケストレーションを担います。

**設計参考**:
- [Karpathy/autoresearch](https://github.com/karpathy/autoresearch): 固定試行予算、スコアによる保持/破棄
- [Anthropic harness design](https://www.anthropic.com/engineering/harness-design-long-running-apps): Generator/Evaluator 分離、コンテキストリセット

### 14.2 アーキテクチャ

```
/try コマンド (repl.ts)
  └── runTenacious(options, subAgentManager)
        │
        ├── [1] Planner サブエージェント (plan type)
        │     → 成功基準チェックリスト生成
        │     → 合格ライン: TOTAL_SCORE >= 7/10
        │
        └── [2..N] ループ (最大 maxAttempts 回)
              ├── Generator サブエージェント (general-purpose type)
              │     → 新鮮なコンテキストで実装
              │     → attempt > 1 の場合: 前回フィードバックをプロンプトに注入
              │
              └── Evaluator サブエージェント (plan type)
                    → glob/file_read で実際のファイルを確認
                    → 各基準を 0-10 でスコアリング
                    → "TOTAL_SCORE: X.X" を出力
                    → 合格 → 終了、不合格 → フィードバックを次の Generator へ
```

### 14.3 コンテキストリセットの実装

各サブエージェントは `SubAgentManager.launchForeground()` で独立インスタンスとして起動します。これにより:
- Generator は前回試行の失敗パターンに引きずられない（Anthropic 推奨のコンテキストリセット）
- Evaluator は Generator の自己評価バイアスなしに客観的評価できる（Generator/Evaluator 分離）
- 書き込み後の Evaluator (secondLLM 必須) と違い main LLM を使うのは、 新しい履歴で起動して経緯を持たないため。 Generator の作業ログを評価役に渡している点は
  論点として残している (docs/evaluation-loop.md §3.2.1)

### 14.4 主要定数・インターフェース

```typescript
const PASS_SCORE = 7;  // 合格ライン（10点満点）

interface TenaciousOptions {
  prompt: string;       // ユーザーの元プロンプト
  maxAttempts: number;  // 最大試行回数（デフォルト: 3）
}

interface AttemptResult {
  attempt: number;
  generatorSummary: string;  // Generator の作業ログ（先頭500文字）
  evaluatorScore: number;    // Evaluator のスコア（0-10）
  evaluatorFeedback: string; // Evaluator の詳細フィードバック
  passed: boolean;
}
```

### 14.5 評価スコアのパース

Evaluator が出力する `TOTAL_SCORE: X.X` を正規表現で抽出します。見つからない場合はデフォルト 4 点（低め）として扱い、不必要な早期終了を防ぎます。

```typescript
const scoreMatch = text.match(/TOTAL_SCORE:\s*(\d+(?:\.\d+)?)/i);
```

---

## 15. PluginLoader アーキテクチャ

`src/plugins/plugin-loader.ts`は、明示されたplugin rootについてmanifest候補、1 MiB上限、fatal UTF-8、
JSON、kebab-case名、重複名、component path containmentをLLM/provider初期化前に検証する。
manifest候補が0件または複数、宣言componentが不存在、`..`・絶対path・symlinkでroot外参照となる場合は
fail-loudし、部分ロード状態で起動しない。

検証済みsourceは次の既存境界へ渡す。

| component | 統合先 | 衝突防止・path処理 |
|---|---|---|
| skills | `loadSkillsFromDir` → `SkillRegistry` | `plugin:skill`へ名前空間化 |
| agents | `AgentDefinitionLoader` → `SubAgentManager` | `plugin:agent`、内部skill参照も名前空間化 |
| hooks | `HookManager.loadHooks` | `${PLUGIN_ROOT}`展開、`PLUGIN_ROOT`環境変数 |
| MCP | `MCPManager.loadConfig` | `plugin__server`、command/args/env/urlの`${PLUGIN_ROOT}`展開 |

plugin自体はコードとしてimportしない。hookとstdio MCPはlocal commandを実行できるため明示指定を信頼境界とし、
既存のHookManager/MCP lifecycleを変更しない。

---

## 16. ハーネスの介入 (モデルへの促し・関門)

モデルの振る舞いを整える仕組みの今の形。 経緯は `docs/archive/harness-engineering.md` (Phase 1〜4) と `docs/archive/harness-engineering-phase5*.md` (Phase 5)。

- **原則は先に伝える**: 行動原則は system prompt (`system-prompt.ts` / `shared-principles.ts`)・ツールの説明・サブエージェントの prompt
  (`buildSubAgentStrategyPrompt`) で伝える。 ツールの説明の詳細は初回使用時に足す (`tool-guides.ts`。 `docs/system-prompt-redesign.md`)。
- **ツール結果への後付けの警告は入れない**: Phase 5 の第 1〜7 ラウンドで入れた警告の挿入 (同じ失敗の繰り返し・Read→Edit 契約・連続委任など) は
  第 8 ラウンドで全廃した。 その後も何もしない足場として残っていた `HarnessState` / `enrichToolResult` は 2026-10-25 に削除した (`harness-intervention.ts` に残るのはサブエージェント用の prompt だけ)。
- **前提条件はツールが断る (関門)**: 例 `second_llm_agent` は reason が無いと断る。 `response_complete` は受け入れ条件の ToDo に未完了があると警告を返す (強制する引数あり)。
- **ループ点検**: §2.1。 作業回数の上限ではなく、 `loopCheckInterval` 回ごとの点検で止める。
- **応答の終わりの点検**: 自己点検の促し (`self-check-messages.ts`)、 思考と本文の食い違いの検出 (`coherence-check.ts`)、
  進み具合の判定 (`progress-judge.ts`。 脇の呼び出し) がある。 促しは揮発メッセージ (`Message.ephemeral`。 `docs/ephemeral-context-design.md`) として入れる。
- **ToDo / Goal**: 戦略 ToDo (`docs/strategic-todo-design.md`)、 Goal Seek (`docs/goal-seek-mode-design.md`)、 依頼から Goal への昇格 (`docs/goal-promotion-design.md`)。

---

## 17. ヘッドレス実行コアと Stdio MCP サーバー

対話 REPL とは独立した非対話ワーカー実行基盤（詳細: `docs/headless-and-mcp-server-design.md`）。`src/index.ts` の `installOutputRouter()` / `screen.start()` より前で `ask` / `exec` / `mcp` サブコマンドを分岐し、終了時に `shutdownHttpClient()` を呼んで clean exit する。

- **`src/headless/`（共通実行コア）**:
  - `serial-queue.ts`: `SerialExecutionQueue` により同一プロセス内の LLM 実行を FIFO 直列化（並列ファンアウト防止）。
  - `stdio-guard.ts`: `console.log/info/warn/debug` を stderr へ逃がし、生 stdout を純粋 JSON / JSON-RPC 専用に保つ。
  - `model-runtime.ts`: 非対話モデル解決と疎通確認（未設定・暗号化キー・未知参照は暗黙フォールバックせず fail-fast）。
  - `output-validator.ts`: `expectedFilePath` / `expectedFileContains` / `expectedResponseContains` / `expectedMinBytes` の自動検証。
  - `runner.ts`: `runHeadlessStatus` / `runHeadlessAsk` / `runHeadlessExec` を提供。`PermissionManager(..., { nonInteractive: true })` と軽量ツールセット、`WorktreeManager`（`worktree` モード時）を組み合わせる。
  - `cli.ts`: `localllm ask` / `localllm exec` の引数パース・stdin 読込・終了コード (0/1/2) マッピング。
- **`src/mcp/mcp-server.ts` & `src/mcp/serve-cli.ts`**: 外部依存なしの自前 JSON-RPC 2.0 over NDJSON サーバー。`initialize` / `ping` / `tools/list` / `tools/call`（`localllm_status`, `localllm_ask`, `localllm_delegate`）を `runner.ts` へ橋渡しする。

