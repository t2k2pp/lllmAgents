# ToDo: ヘッドレス実行 & Stdio MCP サーバー実装

> **作成日**: 2026-12-12
> **ステータス**: `completed`
> **設計書**: [headless-and-mcp-server-design.md](headless-and-mcp-server-design.md)
> **引き継ぎ書**: [handover-headless-and-mcp-server.md](handover-headless-and-mcp-server.md)

---

## 設計思想（作業前に必ず確認）

- **共通コアの上に 2 つの入口**: 提案B（`localllm ask` / `localllm exec`）と提案A（`localllm mcp serve`）は共通実行コア `src/headless/` を共有し、ロジックを重複させない。
- **フェイルファスト**: モデル未設定・暗号化キー未復号・未許可ツール・サーバー不通・レート制限時は、対話待ちや暗黙の代替を行わず、原因と回復手順を明示して即失敗させる。
- **逐次実行**: 同一ローカルマシン／プロセス内での並列ファンアウトを禁止し、`SerialExecutionQueue` で FIFO 直列実行する。
- **stdout / stderr の厳格分離**: TUI (`ScreenManager`) を起動せず、JSON / JSON-RPC 以外の出力はすべて stderr へ分離する。
- **依存ゼロ**: 自前 JSON-RPC 2.0 over NDJSON stdio で実装し、`package.json` の `dependencies` を増やさない。
- **実データ保護**: テスト・検証では一時 `HOME` / `USERPROFILE` を使用し、利用者の `~/.localllm` を絶対に変更しない。

---

## マイルストーンとチェックリスト

### M1: 設計書・ToDo・引き継ぎ書の作成（完了）
- [x] リポジトリの既存設計・テスト方針・コミット規約・CI 構成を確認する
- [x] `docs/headless-and-mcp-server-design.md` を作成する
- [x] `docs/todo-headless-and-mcp-server.md` を作成する
- [x] `docs/handover-headless-and-mcp-server.md` を作成する
- [x] `docs/README.md` の索引へ設計書・ToDo・引き継ぎ書を登録する
- [x] `core.hooksPath=.githooks` の有効化と `npm run lint` のエラー 0 を確認する
- [x] コミット・push・CI 通過を確認する（`b97a022`、CI 復旧 `dc9768e`、CI Run `48983172653` 全通過）

### M2: 共通ヘッドレス実行コア（`src/headless/`）と非対話権限の実装（完了）
- [x] `src/headless/types.ts` を実装（リクエスト・レスポンス・エラー・Validation 型定義）
- [x] `src/headless/serial-queue.ts` を実装（FIFO 逐次キュー、Abort 対応）
- [x] `src/headless/stdio-guard.ts` を実装（生 stdout 保持、`console.*` の stderr リダイレクト＋復元）
- [x] `src/headless/model-runtime.ts` を実装（非対話設定読込・スロット/モデル解決・fail-fast 検証・疎通プローブ）
- [x] `src/headless/output-validator.ts` を実装（`federated-delegate.ts` と整合する期待出力検証）
- [x] `src/security/permission-manager.ts` に `nonInteractive` モードを追加（stdin 待ちせず即 fail-closed 拒否）
- [x] `src/headless/runner.ts` を実装（`runHeadlessStatus`, `runHeadlessAsk`, `runHeadlessExec`、`read-only`/`edit`/`worktree` モード、レート制限即停止）
- [x] M2 ユニットテスト一式（`tests/headless/` および非対話権限テスト）を追加する
- [x] `npm run lint` と M2 関連テストを通過させ、ToDo・引き継ぎ書を更新する
- [x] コミット・push・CI（全 OS `test:coverage` / `test:e2e` / `package-smoke`）通過を確認する（`1a7c981`、CI Run `48984668356` 全通過）

### M3: ヘッドレス CLI（提案B: `localllm ask` / `localllm exec`）の実装（完了）
- [x] `src/headless/cli.ts` を実装（引数パース、非TTY stdin 読込、text/json 整形、終了コード 0/1/2）
- [x] `src/index.ts` に `ask` / `exec` 分岐（TUI 初期化前）と `HELP_TEXT` 更新を追加する
- [x] CLI 引数パース・終了コード・JSON スキーマのユニットテストを追加する
- [x] `tests/e2e/headless-mcp.e2e.test.ts` に実子プロセス + モック LLM サーバーによる `ask` / `exec` E2E テストを追加する
- [x] `npm run lint`、ユニットテスト、対象 E2E テストを実行し、ToDo・引き継ぎ書を更新する
- [x] コミット・push・CI（全 OS `test:coverage` / `test:e2e` / `package-smoke`）通過を確認する（`0d8e3de`、CI Run `48985650718` 全通過）

### M4: Stdio MCP サーバー（提案A: `localllm mcp serve`）の実装（完了）
- [x] `src/mcp/mcp-server.ts` を実装（JSON-RPC 2.0 over NDJSON、`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`）
- [x] 公開ツール 3 種（`localllm_status`, `localllm_ask`, `localllm_delegate`）の JSON Schema・annotations・逐次実行接続を実装する
- [x] `src/mcp/serve-cli.ts` を実装し、`src/index.ts` に `mcp serve` 分岐を追加する
- [x] `tests/mcp/mcp-server.test.ts`（プロトコル単体テスト）を追加する
- [x] `tests/e2e/headless-mcp.e2e.test.ts` に既存 `MCPClient` から `localllm mcp serve` へ接続する結合 E2E テストを追加する
- [x] `npm run lint`、単体テスト、E2E テスト、`npm run validate:package` を通過させ、ToDo・引き継ぎ書を更新する
- [x] コミット・push・CI（全 OS `test:coverage` / `test:e2e` / `package-smoke`）通過を確認する（`f930301`、CI Run `48986635988` 全通過）

### M5: ドキュメント整備・Antigravity 活用ガイド・実機評価・完了クローズ（完了）
- [x] `README.md` / `docs/external_design.md` / `docs/internal_design.md` / `CHANGELOG.md` / `docs/README.md` へ新コマンド・MCP サーバー仕様を反映する
- [x] Antigravity 用 `mcp_config.json` 設定例および推奨ワークフロー（Skill テンプレート・使い分け指針）を設計書 §6.3 へ整理する
- [x] 設計書のステータスを `design` → `implemented` へ更新する
- [x] `npm run build` 後の `dist/index.js` スモーク評価（`--help` / `ask --help` / `exec --help` / `mcp --help` / 未設定ホームでの `CONFIG_MISSING` exit 2）と一時ホーム隔離での実ローカル LLM 評価手順を設計書 §7.2・§8 へ記録する
- [x] 全検査（`npm run lint`, 単体テスト, `npm run build`）を通し、コミット・push・全 OS CI 通過をもって完了とする（push 後 CI 監視で完了確認）
