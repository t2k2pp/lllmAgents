# 設計書: ヘッドレスワーカーの効率化（最終報告・続き実行・ハーネス検証・まとめ編集・事前読込）

> **作成日**: 2026-12-14
> **ステータス**: `implemented`
> **ToDo**: [todo-headless-worker-efficiency.md](todo-headless-worker-efficiency.md)
> **前提**: [headless-and-mcp-server-design.md](headless-and-mcp-server-design.md)（`localllm exec` / `localllm_delegate`）

---

## §1 背景（2026-12-12〜14 の実運用ログから）

Antigravity（Gemini）がオーケストレーター、`localllm exec` がワーカーとして minemap_rust を開発した。ヘッドレスのセッションログ 39 件を集計した結果:

- 成功 14 件 / 失敗 25 件。失敗のうち **20 件が「最大ターン数到達」**、残りは接続失敗・コンテキスト超過。
- ターン上限で止まると `answer` が空で返る。途中まで編集したファイルだけが残り、オーケストレーターは自分でファイルを読み直して「修正用の指示（fix プロンプト）」を書き直していた（クラウド側トークンの浪費＝世話焼き）。
- ターンの使い方の典型的な失敗:
  - 1 ターンに 1 か所しか `file_edit` しない（`hahy`: 24 ターン中 17 ターンを編集だけに使い、テストに到達せず）。
  - 「直す → `cargo test` → 直す」をエラー 1 件ずつ 8 往復（`2i10`）。
  - 冒頭でプロンプトに書いてあるファイルを読む・探すのにターンを使う。
- オーケストレーターは `validation.passed` でも自分で `cargo test` / `clippy`（77 回）と `read_file` レビュー（112 回）をしていた。

## §2 目的

ワーカーのターンとオーケストレーターのトークンを、次の 4 つで節約する。

| # | 仕組み | 効くところ |
|---|---|---|
| B1 | ターン上限で止まったら **ツールなしの最終報告ターン**を 1 回だけ行い、**同じ会話の続き**を `--resume` で実行できる | 空の `answer` と fix プロンプトの書き直しをなくす |
| B2 | 完了時に **ハーネスが検証コマンドを実行**（`--verify-cmd`）。失敗したら出力を渡して残りターンで直させる | ワーカーのテスト往復とオーケストレーターの再テストを減らす |
| B3 | `file_edit` の **`edits` 配列**で 1 回の呼び出しに複数か所の置換 | 1 ターン 1 編集をやめる |
| B4 | **事前読込**（`--context-file`）: 指定ファイルを最初の依頼に行番号付きで載せる | 冒頭の探索ターンを省く |

## §3 設計原則

- **プロンプトの前方一致を壊さない**（[prompt-prefix-stability.md](prompt-prefix-stability.md)）: 最終報告・検証失敗の通知・続き実行は、いずれも**送信済みのメッセージ列の末尾に足すだけ**にする。最終報告ターンも `tools` 定義は同じものを送り、`toolChoice: "none"` で呼び出しを止める（定義を外すと KV キャッシュが全損する）。続き実行は保存した `system` を作り直さずに使う。
- **フェイルファスト**: 不正な組み合わせ（`read-only` で検証コマンド、`worktree` で続き実行、作業フォルダ外の事前読込など）は `INVALID_ARGUMENT` で即失敗。
- **安全性を広げない**: 複数編集は既存の `file_edit` のまま（同じツール名）実装し、権限・サンドボックス・worktree パス書き換え・チェックポイントの既存処理をそのまま通す。検証コマンドはオーケストレーターが指定したものだけを実行し、モデルは変更できない。
- **対話側に影響を出さない**: `edits` を受け付ける `file_edit` の定義はヘッドレスのワーカーにだけ見せる（実行処理は共通、対話の TUI のツール定義は変えない）。
- **追加のみ**: JSON 出力は `schemaVersion: 1` のまま項目を足す。既存の項目の意味は変えない。

## §4 仕様

### §4.1 B1 最終報告ターンと続き実行

- ループが `maxTurns` に達し、最後の応答がまだツール呼び出しだった場合（＝完了していない）:
  1. そのツール結果まで履歴に積んだうえで、ユーザー発言として最終報告の依頼を末尾に足す（ハーネスからの発言と明記）。
  2. 同じ `tools` を付けて `toolChoice: "none"` で 1 回だけ呼ぶ。返った本文を `answer` にする（モデルがそれでもツール呼び出しを返したら呼び出しは捨て、本文だけ使う）。
  3. 検証コマンド（B2）が指定されていれば 1 回実行し、結果を `verification` に載せる（直す機会はない）。
  4. `ok: false`、`error.code = "MAX_TURNS_REACHED"`、`recovery` に続き実行の方法を書く。
  - 報告ターンは `turns` に数えない（上限の外の 1 回）。報告ターン自体が失敗したときは、今までどおり `answer` 空で返す。
- **会話の保存**: `read-only` / `edit` モードで実行が LLM 呼び出しまで進んだら、メッセージ列を `~/.localllm/headless-sessions/<sessionId>.json` に保存し、結果に `sessionId` を返す。保存の失敗は実行結果を変えない（`sessionId: null`）。7 日より古いファイルは保存時に消す。
- **続き実行** `--resume <sessionId>`（MCP: `resume_session_id`）:
  - 保存した `system` を含むメッセージ列をそのまま使い、末尾に新しい依頼（`-p` / stdin。空なら既定文「前回の続きから作業を完了してください」）を足す。
  - `mode`・`allowBash`・`cwd`・`system` は保存した値を使う。指定された値と食い違えば `INVALID_ARGUMENT`（取り違え防止）。
  - ターン上限は新しく `--max-turns` 分。`changedFiles` は前回分と合算して返す。
  - `worktree` モードの続き実行は未対応（worktree は実行ごとに作り直すため）。`INVALID_ARGUMENT`。

### §4.2 B2 ハーネスによる検証

- `--verify-cmd <command>`（MCP: `verify_cmd`）と `--verify-timeout <sec>`（既定 600、MCP: `verify_timeout_ms`）。`edit` / `worktree` のみ。
- モデルが最終応答（ツール呼び出しなし）を返したら、ハーネスが作業フォルダ（worktree ならその中）でコマンドをシェル経由で実行する。
  - 終了コード 0 → 成功として終える。
  - 0 以外・タイムアウト → 失敗出力の要約（先頭 4,000 字＋末尾 8,000 字）をユーザー発言（ハーネスからの発言と明記）として末尾に足し、残りのターンで続けさせる。ターンが残っていなければ `error.code = "VERIFY_FAILED"`。
- システムプロンプトに「終了時にハーネスが `<command>` を実行する。自分で同じコマンドを実行する必要はない」を足す。
- 結果の `verification`: `{ command, passed, exitCode, timedOut, attempts, durationMs, output }`（`output` は最後の実行の要約）。検証を指定しなければ `null`。
- 期待出力の検証（`--expected-*`）は、検証コマンドに通った後に今までどおり行う。
- 実行は `child_process.spawn(command, { shell: true, cwd })`。全体のタイムアウト・中断信号でも止める（Windows は `taskkill /T /F` でプロセスツリーごと止める）。

### §4.3 B3 `file_edit` の `edits` 配列

- `file_edit` の実行処理が `edits: [{ old_string, new_string, replace_all? }]` を受け付ける。`old_string` / `new_string` と `edits` はどちらか一方。
- 前から順にメモリ上で適用し、**1 件でも当てはまらなければファイルは書き換えない**（途中まで書いた状態を残さない）。失敗時は何件目がどう失敗したかと、既存の `file_edit` と同じ補助情報（一致なしならファイルの先頭、複数一致なら各箇所の行番号）を返す。エラー文は既存と同じ語（`not found` / `found N times`）を含め、既存の失敗時の助言がそのまま効くようにする。
- 成功時は件数と、各編集箇所の前後スニペットを返す。
- ヘッドレスのワーカーには `edits` を説明した定義（`fileEditToolWithBatch`、名前は `file_edit`）を登録する。システムプロンプトに「同じファイルの複数か所は `edits` で 1 回にまとめる。互いに関係しないツール呼び出しは 1 回の応答に並べる」を足す。

### §4.4 B4 事前読込

- `--context-file <path>`（複数回指定可、MCP: `context_files: string[]`）。`path:開始-終了` で行範囲を指定できる。
- 作業フォルダ（worktree ならその中）基準の相対パスまたは絶対パス。**作業フォルダの外・存在しないファイルは `INVALID_ARGUMENT`**。
- 最初の依頼（続き実行なら新しい依頼）の前に、`file_read` と同じ行番号形式（`行番号を 5 桁右寄せ + タブ`）で載せる。見出しに「読み込み済みなので file_read は不要」と書く。
- 上限: 1 ファイル 120,000 字、合計 400,000 字。超えた分は切って注記する（黙って欠かさない）。

## §5 JSON 出力の追加項目（`HeadlessExecResult`）

```jsonc
{
  "sessionId": "2026-12-14T01-02-03-abcd" ,   // 続き実行に使う ID。保存できなければ null
  "resumedFrom": "…",                         // 続き実行のとき前回の sessionId
  "verification": {                            // --verify-cmd を指定したときだけ。なければ null
    "command": "cargo test -p minemap-core",
    "passed": true, "exitCode": 0, "timedOut": false,
    "attempts": 2, "durationMs": 18234,
    "output": "…最後の実行の出力の要約…"
  }
}
```

エラーコードに `MAX_TURNS_REACHED`・`VERIFY_FAILED` を足す（終了コードはどちらも 1）。

## §6 オーケストレーター側の使い方（Skill に書くこと）

- 失敗時は `answer`（最終報告）と `verification.output` を読んで判断する。ファイルを丸ごと読み直さない。
- `MAX_TURNS_REACHED` は、報告の「残り」が妥当なら `--resume <sessionId>` で続ける（fix プロンプトを書き直さない）。
- テストは `--verify-cmd` に任せ、`verification.passed` を信じる。オーケストレーターは差分（`git diff --stat` と気になる箇所だけ）で確認する。
- 触るファイルが分かっているときは `--context-file` で渡し、プロンプトにファイルの中身や置換コードを書き写さない。

## §7 テスト

- `tests/headless/runner.test.ts`: 最終報告ターン（`toolChoice: "none"`・同じ tools・`MAX_TURNS_REACHED`・answer）、続き実行（前回のメッセージ列が前方一致で再送される・食い違いの拒否）、検証コマンド（失敗→出力が渡り再挑戦→成功／ターン切れで `VERIFY_FAILED`／read-only で拒否）、事前読込（行番号付きで載る・外のパスを拒否・行範囲）。
- `tests/tools/file-edit*.test.ts`: `edits` の順次適用・1 件失敗で書き換えなし・`old_string` との同時指定の拒否。
- `tests/headless/cli.test.ts` / `tests/mcp/mcp-server.test.ts`: 新しい引数の解釈。

## §8 実機確認（2026-12-14、Gufo `Qwen4-35B-A3B`、`sandbox/headless-efficiency-check`）

題材は 3 か所にバグのある `calc.js` と、それを確かめる `test.js`。

| 実行 | 指定 | 結果 |
|---|---|---|
| 1 | `--context-file calc.js --verify-cmd "node test.js" --max-turns 6` | 2 ターンで成功。ファイルを読まずに `file_edit` の `edits` 1 回で 3 か所を直し、ハーネスの検証 1 回で通過 |
| 2 | 事前読込なし・`max-turns 1` に機能追加を足した依頼 | `MAX_TURNS_REACHED`。`answer` に「済: なし / 残り: 3 件の修正と max 追加 / 不具合の行番号 / 次の一手: edits 1 回で直す」が返り、検証結果（失敗）も付いた |
| 3 | `--resume <2 の sessionId>`（依頼は空） | mode・作業フォルダ・検証コマンドを前回から引き継ぎ、3 ターンで成功。2 回目以降の送信は前回の送信の末尾に足した形（前方一致） |
