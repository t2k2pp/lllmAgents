# Changelog

このファイルはリリースごとの主要な変更を記録する。形式は [Keep a Changelog](https://keepachangelog.com/ja/1.1.0/) に準拠する。公開版は `package.json` を単一ソースとする3桁SemVer、build identityはGit commitとして分離する。リリース前に `npm run validate:version -- --tag v<version>` を通す (docs/archive/production-readiness.md PR-12)。

## [Unreleased]

### 変更

- ヘッドレスの `ask` / `exec`（MCP の `localllm_ask` / `localllm_delegate` も）の全体の時間上限を既定でなくした（以前は 300 秒 / 600 秒）。ローカル LLM は遅いのが普通で、遅いことを理由に打ち切らない。固まったサーバーは通信層（最初の応答まで 2 時間・無通信 60 分）が検出する。`--timeout` を明示したときだけ上限をかけ、ハーネスの検証時間は数えず、打ち切ったら最終報告を 1 回求める。検証コマンド 1 回の既定の上限は 1800 秒（docs/headless-worker-efficiency-design.md §4.5）
- コンテキストの予約 R を枠に比例させ、上限・下限で挟むようにした（ティアの値は上限。131K・T2 で 67,584 → 37,355）。出力の見込みは直近の実際の出力の最大 × 1.5
- 予約 R に届かないだけでは止めず、本体の出力上限を空きに合わせて縮めて続ける。止めるのは整理しても最低限の予約（最低の出力 4,096 + ツール結果 + 余白）が入らないときだけ（docs/context-reduction-redesign.md §4.2）
- MCP ツールの権限: `mcp-servers.json` の `permissionLevel` が効くようにした（今まで読まれていなかった）。値は `ask`・`auto`・`autorun`（自律実行モードの間だけ自動許可）。ツールごとの上書き `tools` と、中身を見る `inspect` を足し、ツールの注釈（`readOnlyHint`・`destructiveHint`）も使う（docs/mcp-tool-permission-design.md）
- `--install-blender` の既定を `permissionLevel: "autorun"`＋`tools.execute_blender_code: "inspect"` にした。自律実行モードでも毎回出ていた `execute_blender_code` の確認は、ふつうの形づくりのコードでは出ず、ファイルを消す・外へ書く・プロセスを動かす等のときだけ理由つきで出る

### 追加

- オーケストレーター向けスキル `localllm-worker` の正本を `integrations/orchestrator-skills/` に置いた。`npm run install:orchestrator-skill` で Antigravity（`~/.gemini/config/skills`）と Claude Code（`~/.claude/skills`）へ配る。任せる/自分でやるの目安、検証・事前読込・続き実行の使い方、失敗時の扱いを書いたもの
- ヘッドレス exec の実運用の振り返り（docs/headless-worker-efficiency-design.md §9）: `--context-file` で `path#見出し`（Markdown の節）を指定できる。ファイルの外を指す行範囲は空のまま渡さず `INVALID_ARGUMENT` にする。ワーカーが検証コマンドと同じ確認を bash で回そうとしたら、実行せずにハーネスの検証そのものを返す（通過後に変更がなければ最終応答で再検証しない）。ターン上限でも検証が通っていればメッセージに書く。`--system-file` で system をファイルから渡せる
- ヘッドレスのワーカー（`localllm exec` / `localllm_delegate`）がターンとオーケストレーターのトークンを無駄にしないようにした（docs/headless-worker-efficiency-design.md。Antigravity からの実運用 39 回で失敗 25 回のうち 20 回がターン上限、止まると何も報告されずオーケストレーターが読み直して指示を書き直していた 2026-12-13 の対策）
  - ターン上限に達したら、ツールなしの最終報告（済んだ変更・残り・最後のエラー・次の一手）を 1 回だけ求めて `answer` に入れ、`MAX_TURNS_REACHED` で返す。会話を `~/.localllm/headless-sessions/` に 7 日保存し、`--resume <sessionId>`（MCP: `resume_session_id`）で同じ会話の続きを実行できる（前回の送信の末尾に足すだけなので KV キャッシュが生きる）
  - `--verify-cmd`（MCP: `verify_cmd`）: ワーカーが完了と答えたらハーネスが作業フォルダで検証コマンドを実行し、失敗なら出力（先頭と末尾）を渡して残りターンで直させる。結果は `verification`。直せないまま尽きたら `VERIFY_FAILED`
  - `file_edit` に `edits` 配列: 同じファイルの複数か所を 1 回で直す（1 件でも当たらなければ書き換えない）。ツール名は `file_edit` のままで権限・サンドボックスの既存の確認を通る。`edits` の説明はヘッドレスのワーカーにだけ見せる
  - `--context-file <path[:開始-終了]>`（MCP: `context_files`）: 指定ファイルを最初の依頼に `file_read` と同じ行番号形式で載せ、冒頭の探索ターンを省く（作業フォルダの外は拒否）
- ヘッドレス実行（`localllm ask` / `localllm exec` / `localllm mcp serve`）も LLM I/O ログ `~/.localllm/logs/sessions/<sid>_headless.jsonl` に記録するようにした（今までは何も残らなかった）。各行に `surface`（`headless` / `mcp`）と作業フォルダ `cwd`、実行ごとの結末 `run_result` を残す
- LLM I/O ログが単一ファイル上限（32 MiB）に達したとき、追記を止めずに続きのファイル `<sid>_<agent>.2.jsonl` … へ書くようにした（今までは上限以降が黙って捨てられ、長いセッションの後半が残らなかった）
- **ヘッドレス実行 CLI (`localllm ask` / `localllm exec`) と Stdio MCP サーバー (`localllm mcp serve`)**: 対話 TUI を起動せずに外部オーケストレーター（Antigravity 等）やスクリプト・CI からローカル LLM をワーカー利用できる非対話実行基盤を追加（[docs/headless-and-mcp-server-design.md](docs/headless-and-mcp-server-design.md)）。
  - `localllm ask`: ツールなしの単発推論（`-p` / stdin 入力、`--output-format text|json`、`--no-thinking`）。
  - `localllm exec`: モード限定（`read-only` / `edit` / `worktree`）の自律実行と期待出力の自動検証（`--expected-file` 等）。`PermissionManager` の `nonInteractive` モードにより未許可操作は stdin 待ちせず即 fail-closed 拒否。
  - `localllm mcp serve`: ランタイム依存追加なしの自前 JSON-RPC 2.0 over NDJSON サーバー（`localllm_status` / `localllm_ask` / `localllm_delegate` を公開、同一プロセス内は FIFO キューで逐次実行、ログは stderr へ完全分離）。
- 会話に載せる画像を小さくする: 長辺を `mainLLM.visionMaxLongSide`（既定 1280px）まで縮め、PNG/JPEG のうち小さい方に書き直す（透過は PNG のまま）。載せている画像の base64 の合計を `mainLLM.visionImageBudgetBytes`（既定 4 MiB）以下に保ち、超えたら古い画像から外す（書き換え理由 `image-retire`）。1 枚で超える画像は載せずに理由を書く。サーバーが 413（本文が大きすぎる）を返したら、送った大きさと原因（画像・大きなツール結果）と直し方（`/compact`・上の設定）を示す（自動で送り直さない）。LLM ログの request に `requestBytes`。jimp を exe に束ねた（1200×900 の PNG を 6 枚読んだところで Gufo が 413 を返した 2026-11-09 の実機の対策。docs/in-context-vision-design.md §3.1・§6）
- メインのモデルがツール結果の画像を自分で見る（in-context vision）: `file_read` で PNG/JPEG/WebP を開くと、メインのモデルが画像を見られる設定なら画像そのものが会話に載る。MCP の画像も同じ。同じ応答のツール結果の後に 1 件のハーネスの発言（利用者の発言ではないと明記）として載せる。見られるかは起動時と `/model` の切替で provider に問い（Gufo は `/v1/models`）、`mainLLM.vision`（`auto`/`on`/`off`）で決め打ちもできる。起動時と `/status` に 1 行出す。見られない・判定できないときは、ツールがそのことと `vision_analyze` を名指しで返す。画像は 1 枚 1,500 トークンと数え、整理の前処理と生きている画像が 8 枚を超えたときだけ古い画像を置き換え文にする（新しい 3 枚を残す）。ログとセッションには base64 を書かない。`vision_analyze` の問いには依頼の原文を前置きする。Blender のスキルに「撮った絵を自分で見る・頭を横から寄りで撮る・目の高さを数値で確かめる」を足した（狼の目があごの高さに付いても気付かなかった 2026-11-08 の実機の対策。docs/in-context-vision-design.md）
- タスクの引き継ぎ文書（第 2 段）: 整理で要約が要るとき、使っている文書があれば、溜まった要約・忘却の記録・今のタスクのやり取り（文書の依頼の原文に同じ文がある利用者の発言を含む）を、整理の直前に更新した文書から抜き出し直した抜粋 1 件に置き換える（要約の要約を重ねない。長い 1 つのタスクで整理の後の量が上がり続けた 2026-11-07 の実機の対策）。文書に無い利用者の発言・画像・`ask_user`・プランの承認は残す。文書が無い・判断の節を直せないときは今までどおり要約し、記録 `reduction_event` の `taskExcerpt` と `/compact`・`/context` に出す。忘却の記録は直近 4 回分（抜粋では直近 12 行）だけ残す（docs/task-handoff-design.md §9）
- タスクの引き継ぎ文書（第 1 段）: 依頼のまとまりごとに決まった 7 節（依頼の原文・決まり・制約・現状・決めた事と理由・試して駄目だった事・次の一手・関係するファイル）の文書を `~/.localllm/sessions/<セッション ID>.tasks/` に置き、ToDo の全部完了・依頼の終わり・新しい依頼・整理の差し替えの直前に書く。別の依頼が来たら前のタスクを文書に閉じて履歴を 1 行のポインタに畳む（最低量を見ない。要約が溜まって整理が効かなくなった 2026-11-07 の実機の対策）。`/handoff` のメモは文書から描く（docs/task-handoff-design.md）
- `localllm --install-blender` / `--check-blender`: Blender MCP（`mcp-for-blender` 2.2.7 に固定）のアドオンを入れて有効にし、`~/.localllm/mcp-servers.json` に登録する。他の項目は残し、前のファイルは `.bak`（docs/blender-mcp-integration.md）
- ビルトインスキル `blender-modeling`: 手本の無い物でも作れるよう、部品箱 `bkit.py`（断面をつなぐ・継ぎ目を溶かす・箱・押し出し・船体・屋根・穴・撮る・測る・ローポリ・ボクセル）と「調べる → 部品に分ける → 組む → 撮って比べる」手順、見本 10 個（人・馬・机・剣・家・車・船・江戸の町家・岩・木）、寸法の目安・様式の手引き、うまくできた物を残す手本帳

## [0.5.3] - 2026-10-22

### セキュリティ

- 配布 exe を Node.js 24 の 2026-10-21 セキュリティリリース (v24.22.1 以降) で再ビルド。0.5.2 以前の exe は修正前の Node を内包しており、Brotli 展開の範囲外書込み (CVE-2026-111497, RCE) や TLS ホスト名検証バイパス (CVE-2026-105483 / CVE-2026-106069) などの影響を受ける。0.5.2 以前を使っている場合は 0.5.3 へ差し替えること
- 本番依存 follow-redirects を 1.16.1 へ更新 (GHSA-q3jh-wrc6-jgq8, GHSA-8r9p-f939-6h3c)
- Node.js の最低要件を 22 に引き上げ (20 は 2026-04-30 EOL)。CI は Node 24 の最新パッチ版で実行

### リリース

- tag push で GitHub Actions (windows-latest) が最新パッチ版 Node 24 で exe をビルドし、検査後に Release へ exe と zip を添付する `release.yml` を追加。Node のセキュリティリリース時は既存 tag の再ビルド (手動実行) にも対応 (docs/release-workflow.md)

## [0.5.2] - 2026-10-14

- `install.bat`: PATH 追加後の変更通知 (WM_SETTINGCHANGE) を、存在しない変数を削除させる間接的な方法から、必ず通知を送る `setx LOCALLLM_INSTALL_DIR` に変更 (インストール先の記録も兼ねる)
- 訂正 (2026-10-14): 0.5.1 で「新しいターミナルで localllm が見つからない」と報告された件の真因は通知ではなかった。インストールを MSIX パッケージの Claude デスクトップアプリ内から実行したため、`%LOCALAPPDATA%` への書き込みが `Packages\Claude_…\LocalCache` に仮想化され、PATH (レジストリ) だけが反映されて exe が実在しなかった。通常のターミナル / Explorer から実行した `install.bat` では exe の配置・PATH 追加・別フォルダからの起動まで確認済み
- 既知の制約: MSIX パッケージ化されたアプリ (Claude デスクトップ等) の内部ターミナルから `install.bat` を実行すると同じ状態になる。Windows Terminal / Explorer から実行すること

## [0.5.1] - 2026-10-14

- `install.bat` を ASCII + CRLF で書き直し。LF + UTF-8 コメントのため cmd.exe が行を誤実行し、exe のコピーと PATH 追加が失敗していた (0.5.0 tag 以前の版も同様)。`INSTALL_DIR` が空なら PATH を触らずエラー終了するガードを追加

## [0.5.0] - 2026-10-14 (tag のみ。release は 0.5.1)

### インストール

- `install.bat` が `%LOCALAPPDATA%\localllm` をユーザー PATH へ自動追加し（重複時は何もしない、管理者権限不要）、Claude Code と同様にどのフォルダのターミナルからでも `localllm` で起動できるようにした
- GitHub Release に `localllm.exe` 単体と、skills/agents/インストーラ同梱の配布 zip を添付するようにした

### 要件展開・やりきる力の改善 (2026-10-14)

- 依頼の範囲を読み取り、含める機能・外す機能を宣言させる原則を追加
- invoke 形式の誤出力救済・空応答の連続判定・作業フォルダ外の誤検知を修正し、途中停止と過剰な確認を削減
- 作業回数・文字数のブレーキを撤廃し、一定回数ごとのループ点検に置き換え。止めるときは完了分と残りを報告
- ToDo を依頼ごとに区切り、前の依頼の完了済み項目を一覧・完了数から除外
- 大きな新規ファイルを一度に書いた後、1つずつ確かめて進める手引きを追加
- autorun で `game_smoke` を読み取り系として自動許可

### 思考モデル対応 (2026-09-23)

- 思考モデルでコンテキスト削減時に空応答になる問題を解消し、finishReason を保持

### プロセス分離・タイムアウト刷新・対話デッドロック防止 (2026-09-20)

- 子プロセスへの非対話環境変数（`GIT_TERMINAL_PROMPT=0`, `CI=1`, `DEBIAN_FRONTEND=noninteractive` 等）の注入と、POSIX `detached: true` による制御端末（`/dev/tty`）切り離しを導入
- 一律120秒の固定タイムアウトを廃止し、出力継続中はタスクを維持し無通信時のみ検知する `idleTimeout`（デフォルト60秒）および長時間タスク進行監視を導入
- `killProcessTree` を刷新し、POSIX環境でプロセスグループ全体（`-pid`）へ `SIGTERM` / `SIGKILL` を送信して孤立孫プロセスの発生を防止
- `AskUser` ツールに対話中断（Ctrl+C / `ExitPromptError`）の安全なエラーハンドリングを追加

### Durable run resume・機能比較 cycle 18 (2026-09-03)

- `/run pause --durable`を追加し、進行中main APIと開始済みtool結果の確定後、次API直前のrun stateをsession JSONへatomic保存
- アプリ・PC再起動後に`/resume <session-id>`→`/run inspect`→`/run resume`で、pause前toolを再実行せず次APIから継続可能にした
- cwd、session、model、provider、endpoint fingerprint、schema差分をfail-fastし、prompt/tool引数を診断表示しない
- resume開始を`resuming`として先に保存し、その後の異常終了は到達点不明として自動再実行を拒否。`/run discard`はconversationを残してcheckpointだけを破棄
- 通常のプロセス内`/run pause`とsession復元の`/resume`は既存意味を維持し、forkにはrun checkpointを引き継がない
- pause中の`/parallel <n>`をturn後FIFOへ送らず即時適用し、同時実行数を変更してからresumeできるようにした
- cycle中に公開された監査情報へ追随し、推移依存`fast-uri`と`qs`を互換修正版へlockfile更新してproduction脆弱性を0件へ戻した

### LLM API境界pause・機能比較 cycle 17 (2026-09-02)

- `/run pause|resume|status`を追加し、foreground runを進行中のmain LLM API完了直後に協調停止して、ローカルLLMの再起動・並列数変更後に同じrunを継続可能にした
- 主応答だけでなくcontext整理・意図判定・main evaluator fallbackを含む全main provider chat経路へ共通gateを適用し、pause中の新規API・tool実行を抑止
- 処理中type-aheadの`/run`だけを即時制御し、保存session復元の既存`/resume`・`/continue`とは名前空間を分離
- pause到達、API実行数、対象外のbackground task / second LLMを明示し、Esc/Ctrl+Cによるhard interruptもpause中に維持
- pauseはアプリを起動したままlocal LLMサーバーを再起動するプロセス内機能であり、PC再起動を跨ぐdurable run復元は次cycleの設計候補として分離

### リリース・バージョン整合 cycle 14 (2026-09-01)

- 公開版を3桁SemVer、実体識別をcommit由来buildとして分離し、tracked変更を含むbuildへ`-dirty`を付け、`package.json`を単一ソース化
- `validate:version`でmanifest/lock/CHANGELOG/release tagの不一致をCI検出
- `--check-update [--json]`を追加し、通信不能・不正tag・release asset欠落を理由と復旧手順付きで明示診断
- 公開`v0.4.1`に対して実体が`0.4.0`、CHANGELOG項目なし、asset 0件だった履歴不整合を記録し、公開履歴を改変せず現行版を整合

### 操作学習・機能比較 cycle 12 (2026-08-31)

- Codex Record & Replay / Claude skills / lllmAgentsの機能比較から、browser/computer操作を実演から再利用workflowへ変換できない`GAP-WL-01`を実装
- `/learn start|status|finish|cancel`と`workflow_learn_*`を追加し、成功した直列tool callをproject-local skillへatomic保存
- 入力文字列、URL query/fragment、screenshot path、一時window ID、tool出力を保存せずplaceholder化し、既存skill・symlink経由のproject外pathを拒否
- 失敗・並列操作を含む記録は黙って省略せずskill化を拒否し、生成skillを`disable-model-invocation: true`の手動起動専用に制限
- 実Playwright smokeでDOM入力・click・結果観測・秘密値非永続化を検証する`test:workflow-learning:browser`を追加

### Sub-agent worktree分離 cycle 11 (2026-08-31)

- Codex / Claude Codeとの機能比較と既存類似機能監査から、並列editing agentが同じcheckoutを共有する`GAP-02`をP1として実装
- `task.isolation: worktree`とcustom agent frontmatterを追加し、agent別detached checkout、変更なし自動除去、変更・取消・異常終了の保持に対応
- `task_diff` / `task_apply` / `task_discard`と`/tasks`を追加し、cleanかつ同一baseのmainへの明示回収と確認付き破棄を提供
- file/path toolのworkspace root、realpath containment、Git redirect、未知plugin/MCP toolをfail-closedにし、Native Windowsのworktree bashはWSL2案内付きで実行前拒否
- Git executable解決をdiff/checkpoint/worktreeで共通化し、checkpoint明示ON時のGit不在を警告継続せず起動前エラーに変更
- repository hook/filter、base drift、binary/untracked apply、並列同名編集、cancel/crash/restart recoveryを実Git回帰で固定

### Native Computer Use比較・改善 cycle 10 (2026-08-30)

- Codex / Claude / lllmAgentsのComputer Use機能比較マトリックスを追加し、`GAP-CU-01`を実装
- 明示opt-inの`computer_windows` / `computer_screenshot` / `computer_click` / `computer_type` / `computer_key` / `computer_scroll`を追加
- 選択window IDの再検証、window限定capture、local CLI限定、呼出しごとの一回許可を強制し、remote・autorun・永続許可による回避を拒否
- OS dependency不足とWaylandをbrowserへ暗黙代替せずfail-fastし、副作用なしの`--check-computer-use`を追加
- Windows専用可視window smokeで日本語入力、key/chord、click、scroll、対象windowのbefore/after captureを実動作検証
- runtime auditをlockfile限定にし、macOSのoptional dependency実体treeだけがnpm旧endpointで400になるCI差を解消

### 機能比較・差分レビュー cycle 9 (2026-08-30)

- `/diff`を統計表示から、stage済み・未stage・未追跡を含む実差分表示へ拡張
- PATHにGitがないWindowsでもGit for Windowsの標準install先を検証して利用し、Git不在・非repository・出力上限超過を復旧案内付きで表示
- `/rename <name>`を追加し、現在sessionの人が識別できる名前をatomic保存して`/resume list`とpickerへ反映
- skill validatorをruntimeの`trigger`/`context`/`tools`契約へ揃え、builtin/project skill全件を`--root`で検証
- npm packageをruntime allowlistへ限定し、SEA・test・sandbox等の混入と32 MiB超過をCIで拒否
- Codex / Claude Code / lllmAgentsの機能比較マトリックスcycle 9を追加

### TUI完成度レビュー cycle 7 (2026-08-27)

- Alternate ScreenのPgUp/PgDnを入力待ち中だけでなくLLM・ツール実行中も有効にし、最古行まで遡れるよう修正
- `--no-alt-screen`を追加し、端末本来のscrollback・選択・コピーへ明示的に切り替え可能にした
- TTYの端末能力不明やraw mode取得失敗で簡易表示へ黙って落とさず、原因と明示的な対処を表示してfail-fastする方針へ変更
- Linux/macOS実PTY smokeを履歴生成・PageUp・描画変化・PageDownまで検証するscenarioへ拡張
- Codex Desktop / Claude Desktopとの機能比較で、ブラウザ操作とは別のOS desktop Computer Use欠落をP2として記録

### Codex / Claude Code 機能比較サイクル (2026-08-26)

- Codex / Claude Code / lllmAgents の機能比較マトリックスを追加
- カスタムagent frontmatterの`skills`と`task.skills`で、サブエージェントへスキル全文を起動時preload可能にした
- preload対象のskillが存在しない、または無効な場合はモデル起動前に明示エラーとし、`${SKILL_DIR}`とsandbox許可を正しく解決
- `schedule_create` / `schedule_list` / `schedule_delete`を追加し、モデルが現REPL sessionへ一回／反復promptを登録・確認・取消可能にした
- `task_list` / `task_cancel`を追加し、background sub-agentの実行中・完了・失敗・取消状態を確認して不要な実行を停止可能にした
- `task_send`を追加し、実行中background sub-agentへFIFOの追加指示を送り、古いLLM生成・未実行tool callを安全に再steer可能にした
- 明示したローカルplugin bundleからskills・agents・hooks・MCPを一括ロードし、Codex / Claude互換manifest、名前空間化、root外path拒否に対応
- `--safe-mode`を追加し、壊れたplugin・skill・hook・MCP・project指示・memory・custom agent/ruleを読み込まず診断・復旧できるようにした
- sub-agentのLLM生成へ中断signalを伝播し、完了済みtaskを結果回収までrunningと誤表示する状態管理を修正
- sub-agentが最大turn到達で最終回答を作れなかった場合に成功・完了と誤表示する状態判定を修正
- `/loop`のasync timerでrunner例外が未処理rejectになる問題と、長時間runnerの重複実行を修正。busy時のone-shotは延期して消失を防止
- UUID先頭8文字が数字だけの場合にモデル登録のID前方一致が範囲外一覧番号と誤判定される不具合を修正

### 商品品質レビューサイクル 2 (2026-08-25)

- シェルのUTF-8出力がマルチバイト文字のチャンク境界で文字化けする不具合を修正
- 非UTF-8またはfrontmatter不正のスキルを黙って無視せず、対象パスと原因を警告
- `product-quality-cycle` スキルへ Windows PowerShell のUTF-8明示読取規則を追加

### 商品品質レビューサイクル 1 (2026-08-24)

- 配布物へ組み込みエージェント定義を同梱し、exe で `general-purpose` / `explore` 等が見つからない不具合を修正
- サブエージェントのトークン・キャッシュ・推定コストを `/cost` の共通台帳へ計上
- `/model` 即時切替後の live binding を同期し、設定未反映の誤警告を修正
- Windows の Goal Loop チェック実行と timeout 時のプロセスツリー終了を修正
- HTTP 接続失敗・Web ツール失敗時に残るタイマーと AbortSignal listener を解放
- ループ分析から内部・test sessionを除外し、promptをopt-in、home path・tool引数値をredact
- 組み込み `product-quality-cycle` スキルを追加し、観点指定のレビュー・設計・実装・評価・記録を再実行可能化

## [0.4.1] - 2026-08-13

公開tag/releaseは存在したが、tag先の`package.json`と`src/version.ts`が`0.4.0`のまま、CHANGELOG項目と配布assetも無かった。履歴は書き換えず、2026-09-01にmanifest/表示を`0.4.1`へ整合し、以後のCI検査を追加した。

- Qwen 3.6モデル対応

### 製品品質 (docs/archive/production-readiness.md P3+P4)

- ログ・セッションの世代管理: 起動時に古い ops/LLM I/O ログ (既定30日) とセッション (既定100件超過分) を告知つきで削除。`logging.retention` で調整可能 (PR-15)
- シークレット分離: API キー・Bot/App トークン・Webhook URL を `~/.localllm/credentials.json` (自ユーザーのみ) へ分離。旧 config.json からは初回起動時に自動移行 (PR-04 方針2)
- カバレッジ可視化: `npm run test:coverage` と CI レポート出力 (閾値ゲートなし) (PR-09)
- REPL コマンドレジストリ: `src/cli/commands/` に1コマンド=1ファイル方式を新設。補完・/help を自動生成し、`/parallel` `/autorun` `/loglevel` を移設 (PR-10 漸進移行の基盤)
- `/doctor` 環境診断コマンド: LLM接続 / Playwright / Discord / Slack / 画像生成 / ディスク使用量を読み取り専用で一括チェック (PR-16)
- 更新通知: 起動時に GitHub の最新リリースを確認し、新しければ1行通知 (TTY のみ、`updateCheck.enabled: false` でオフ) (PR-14)
- 配布物の初回警告案内: SmartScreen / Gatekeeper の回避手順を deploy README と install.bat に追記。署名は個人配布の間は見送りを決定 (PR-13)
- docs 索引: `docs/README.md` で 70+ 本の設計書を Status 付きで分類。issues.md は棚卸しして凍結 (PR-11)

## [0.4.0] - 2026-07-04

v0.3.0 の後にリリースなしで main へ積まれていた変更のまとめ (CHANGELOG 導入に伴う初回ロールアップエントリ)。

### 製品品質 (docs/archive/production-readiness.md P1+P2)

- グローバル例外ハンドラ: クラッシュ時にセッション緊急保存→端末復元→`~/.localllm/logs/crash/` へレポート出力 (PR-01)
- config/セッションのアトミック書き込みと、破損時の退避・`.bak` 復元・告知つきリカバリ (PR-02)
- config.json の zod スキーマ検証: 型の合わないフィールドを警告つきで無視 (PR-03)
- シークレット保護: config.json のファイル権限制限 (chmod 600 / icacls) と webhook URL の表示マスク (PR-04 一部)
- 依存脆弱性の解消と CI audit ゲート、Dependabot 週次更新 (PR-05)
- CI マトリクスに windows-latest を追加 (PR-06)
- Biome 導入: format 全体適用と lint (既存違反ルールは warn から開始) (PR-07)
- E2E スモークテスト: モック LLM + 非TTYパイプモードでアプリ全体を起動検証 (`npm run test:e2e`) (PR-08)
- バージョン管理: CHANGELOG 導入、起動バナー・`--version`・クラッシュログにコミットハッシュ表示 (PR-12)

### 主な機能追加 (v0.3.0 以降)

- Discord 連携: Webhook 通知、Slash Command 受信 (Gateway/WS 方式)、権限確認ブリッジ
- Slack 連携: Socket Mode Bot (`--slack`)、通知、権限ブリッジ
- Room モデル: REPL/Discord/Slack のサーフェス別セッション分離と自動 resume
- Model Registry: 接続設定の登録・main/second スロット割当・`/model` 系コマンド
- セカンド LLM: 相談 (consult) / タスク委任 (agent) / 成果物レビュー (evaluator)
- OS サンドボックス: macOS Seatbelt / Linux bwrap、ネット allowlist プロキシ、封じ込め時の bash 自動許可
- 自動チェックポイント (シャドウ Git) と `/checkpoint` コマンド、`game_smoke` ツール
- スキルシステム (ビルトイン+ユーザー)、MCP サーバー接続、サブエージェント
- 画像生成 (Azure GPT Images / SD WebUI / ComfyUI)、vision 解析
- Goal Seek モード、戦略 ToDo、自己点検ループ、能力ティア別ハーネス
- コスト追跡 (トークン・予算・円換算表示)、運用ログ (ops JSONL)・LLM I/O ログ
- exe 配布 (SEA ビルド、Playwright 外部化、`--install-browser`)

## [0.3.0] - 2026-03 以前

初期リリース系列 (タグなし)。CLI エージェントの基本形: ツール実行ループ、権限3段階モデル、セットアップウィザード、セッション保存。
