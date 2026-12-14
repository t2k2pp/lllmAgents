# ToDo: ヘッドレスワーカーの効率化

> **作成日**: 2026-12-14
> **ステータス**: `completed`
> **設計書**: [headless-worker-efficiency-design.md](headless-worker-efficiency-design.md)

---

## 設計思想（作業前に必ず確認）

- **ワーカーのターンとオーケストレーターのトークンを節約する**: 実運用ログでは失敗の 8 割がターン上限で、止まると何も報告されず、オーケストレーターが読み直して指示を書き直していた。
- **前方一致を壊さない**: 報告・検証失敗・続き実行はメッセージ列の末尾に足すだけ。報告ターンも同じ tools を送り `toolChoice: "none"` で止める。
- **安全性を広げない**: 複数編集は `file_edit` のまま（権限・サンドボックス・worktree の既存処理を通す）。検証コマンドはオーケストレーターの指定だけ。
- **対話側に影響を出さない**: `edits` を説明した定義はヘッドレスのワーカーにだけ見せる。
- **追加のみ**: `schemaVersion: 1` のまま項目とエラーコードを足す。

## チェックリスト

### M1: 設計
- [x] 実運用ログの集計（ターン上限 20/25、1 ターン 1 編集、テスト往復、冒頭の探索）
- [x] 設計書・ToDo を作成し `docs/README.md` に登録

### M2: 実装
- [x] B3: `file_edit` に `edits` 配列（全件成功時のみ書き込み）と `fileEditToolWithBatch`
- [x] B4: 事前読込 `--context-file` / `context_files`（作業フォルダ外は拒否・行範囲・上限）
- [x] B2: 検証コマンド `--verify-cmd` / `--verify-timeout`（失敗出力を渡して残りターンで再挑戦）
- [x] B1: 最終報告ターン（`toolChoice: "none"`）・`MAX_TURNS_REACHED`・会話の保存と `--resume`
- [x] CLI 引数・ヘルプ、MCP `localllm_delegate` の入力、`run_result` ログの項目
- [x] ワーカーのシステムプロンプトに効率化の指示（`edits`・並列呼び出し・検証はハーネスが行う）

### M3: 検証
- [x] 単体テスト（runner / file_edit / cli / mcp）
- [x] `npm run lint`・`npm run test:coverage`・`npm run test:e2e`
- [x] `npm run build` 後に実機（Gufo）で `exec --verify-cmd --context-file` と `--resume` を確認
- [x] 正典設計書（headless-and-mcp-server-design.md §5・§6）と CHANGELOG を更新
- [x] コミット・push（`e339ebd`）。CI は手元に gh が無く未確認

### M4: 実運用の振り返り（設計書 §9）
- [x] 事前読込: ファイル外の行範囲を拒否、`path#見出し` の節指定
- [x] bash で検証と同じ確認をしようとしたらハーネスの検証に置き換える（通過後に変更なしなら再検証しない）、上限時に検証通過を明記
- [x] 全体の時間上限を既定で外す（固まりは通信層が検出）。明示した上限でも検証時間は数えない。打ち切り時は最終報告
- [x] `--system-file`（PowerShell 5.1 の引用符・コマンドライン長の問題を避ける）
- [x] Skill の正本を `integrations/orchestrator-skills/` に置き、`npm run install:orchestrator-skill` で Gemini・Claude Code へ配る
- [x] スクリプト: CLI のパスを配布時に埋め込み (`LOCALLLM_CLI` で上書き可)、PowerShell 5.1 の引用符エスケープ、時間上限は指定時だけ、system はファイルで渡す
- [x] コミット・push（`a5c71be`）
