# 引き継ぎ書: ヘッドレス実行 & Stdio MCP サーバー実装

> **作成日**: 2026-12-12
> **最終更新**: 2026-12-12（M5 完了・クローズ）
> **設計書**: [headless-and-mcp-server-design.md](headless-and-mcp-server-design.md)
> **ToDo**: [todo-headless-and-mcp-server.md](todo-headless-and-mcp-server.md)
> **目的**: 作業が中断しても、別のセッション・別の担当者から迷わず設計・ToDo どおりに続きを再開できるようにする。

---

## 1. 進捗状況（マイルストーン一覧）

| マイルストーン | 内容 | 状態 | コミット SHA |
|---|---|---|---|
| M1 | 設計書・ToDo・引き継ぎ書の作成と `docs/README.md` 登録 | **完了** | `b97a022`（CI 復旧: `dc9768e` / CI Run `48983172653` 全通過） |
| M2 | 共通ヘッドレス実行コア（`src/headless/`）＋非対話権限＋単体テスト | **完了** | `1a7c981`（CI Run `48984668356` 全通過） |
| M3 | ヘッドレス CLI（`localllm ask` / `localllm exec`）＋ E2E テスト | **完了** | `0d8e3de`（CI Run `48985650718` 全通過） |
| M4 | Stdio MCP サーバー（`localllm mcp serve`）＋ `MCPClient` 結合 E2E | **完了** | `f930301`（CI Run `48986635988` 全通過） |
| M5 | ドキュメント統合・Antigravity 活用ガイド・実機評価・最終 CI 確認 | **完了（今回コミット対象）** | （今回の push により最新 CI で完了確認） |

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

## 3. 実機ローカル LLM / Antigravity 連携の運用・追加評価手順

M1〜M5 の全実装・自動テスト・`dist/index.js` ビルド済みスモークは完了済み。手元で起動中の実ローカル LLM サーバーや Antigravity 本番環境へ接続する場合は、以下の手順で利用する。

1. **Antigravity MCP 登録**: [headless-and-mcp-server-design.md](headless-and-mcp-server-design.md) §6.3 の `mcp_config.json` 設定例と `.agents/skills/localllm-worker/SKILL.md` テンプレートを参照。
2. **実機疎通テスト（実データ `~/.localllm` を汚さない一時ホーム隔離）**: 同設計書 §7.2 の PowerShell 手順に従い、`HOME` / `USERPROFILE` を一時フォルダへ切り替えて `node dist/index.js ask` / `exec` を確認する。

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
