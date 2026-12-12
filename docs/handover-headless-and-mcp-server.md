# 引き継ぎ書: ヘッドレス実行 & Stdio MCP サーバー実装

> **作成日**: 2026-12-12
> **最終更新**: 2026-12-12（M3 完了準備）
> **設計書**: [headless-and-mcp-server-design.md](headless-and-mcp-server-design.md)
> **ToDo**: [todo-headless-and-mcp-server.md](todo-headless-and-mcp-server.md)
> **目的**: 作業が中断しても、別のセッション・別の担当者から迷わず設計・ToDo どおりに続きを再開できるようにする。

---

## 1. 進捗状況（マイルストーン一覧）

| マイルストーン | 内容 | 状態 | コミット SHA |
|---|---|---|---|
| M1 | 設計書・ToDo・引き継ぎ書の作成と `docs/README.md` 登録 | **完了** | `b97a022`（CI 復旧: `dc9768e` / CI Run `48983172653` 全通過） |
| M2 | 共通ヘッドレス実行コア（`src/headless/`）＋非対話権限＋単体テスト | **完了** | `1a7c981`（CI Run `48984668356` 全通過） |
| M3 | ヘッドレス CLI（`localllm ask` / `localllm exec`）＋ E2E テスト | **進行中（今回コミット対象）** | （M4 着手時に M3 の SHA を記録） |
| M4 | Stdio MCP サーバー（`localllm mcp serve`）＋ `MCPClient` 結合 E2E | 未着手 | - |
| M5 | ドキュメント統合・Antigravity 活用ガイド・実機評価・最終 CI 確認 | 未着手 | - |

---

## 2. 合意済みの設計・運用決定事項

1. **実装範囲**: 提案B（ヘッドレス CLI: `localllm ask` / `localllm exec`）を共通実行コア `src/headless/` として実装し、その上に提案A（Stdio MCP サーバー: `localllm mcp serve`）を薄いプロトコル層として構築する。
2. **ブランチ運用**: このリポジトリの慣例どおり `main` へ直接コミット・push する（`--no-verify` 禁止）。
3. **コミット・CI 運用（[AGENTS.md](../AGENTS.md)）**:
   - 実行前に `npm run setup:git-hooks` でリポジトリ管理の `commit-msg` フックを有効化する。
   - コミットタイトルは目的が分かる日本語（例: `feat(headless): ...`）、本文は `背景:` / `変更:` / `検証:` の 3 セクション各 1 箇条書き以上を必須とする。
   - Git コマンドの連結に `&&` を使わない（PowerShell では 1 行ずつ実行）。
   - push 後は必ず最新 SHA の GitHub Actions CI を監視・確認する。CI 通過後に無監視のドキュメントのみコミットを追加しない。
4. **技術制約**:
   - 新規ランタイム依存は追加しない（既存 `src/mcp/mcp-client.ts` と同じ自前 JSON-RPC 2.0 over NDJSON stdio）。
   - 暗黙フォールバック禁止（未設定・暗号化キー未復号・未許可操作・レート制限は即エラー）。
   - 同一プロセス内は `SerialExecutionQueue` で FIFO 逐次実行。
   - 自動テストでは `tests/setup/isolate-home.ts` / 一時 `HOME`・`USERPROFILE` を使い、`~/.localllm` を触らない。

---

## 3. 次にやること（再開時の出発点: M4）

中断後に再開する場合は、以下の順で **M4** に着手する。

1. [headless-and-mcp-server-design.md](headless-and-mcp-server-design.md) の §6 と [todo-headless-and-mcp-server.md](todo-headless-and-mcp-server.md) の M4 を読む。
2. 本ファイルの §1 表にある M3 の完了コミット SHA を `git log -n 5 --oneline` で確認し、M4 のコミット前に追記する。
3. 以下のモジュールとテストを順に実装・検証する:
   - `src/mcp/mcp-server.ts`（JSON-RPC 2.0 over NDJSON、`initialize` / `notifications/initialized` / `ping` / `tools/list` / `tools/call`、公開ツール `localllm_status` / `localllm_ask` / `localllm_delegate`）
   - `src/mcp/serve-cli.ts`（`localllm mcp serve` 引数パース・stdout ガード・起動）
   - `src/index.ts`（`mcp serve` サブコマンド分岐と `HELP_TEXT` 更新）
   - `tests/mcp/mcp-server.test.ts`（プロトコル単体テスト）
   - `tests/e2e/headless-mcp.e2e.test.ts`（既存 `MCPClient` から `localllm mcp serve` へ接続する dogfooding 結合 E2E）
4. `npm run lint` / `npm run test:coverage` / `npm run test:e2e` / `npm run validate:package` を通し、ToDo・本引き継ぎ書を更新してからコミット・push・CI 確認を行う。

---

## 4. 各区切りの検証コマンド

```powershell
npm run setup:git-hooks
npm run lint
npm run test:coverage
npm run test:e2e
npm run validate:package
```

※ Windows 上で `npm run build:deploy` / SEA exe スモークを確認したい場合は CI の `package-smoke` ジョブも併せて確認する。

---

## 5. 実機評価メモ（M5 向け）

- M5 では一時 `HOME` / `USERPROFILE` を用いた隔離環境で、実ローカル LLM サーバーおよび Antigravity からの MCP 接続疎通・応答品質・トークン効率を評価する。
- 利用者の通常設定（`~/.localllm/config.json`）や `chatLog`・Discord 設定はテスト中に絶対参照・上書きしない。
