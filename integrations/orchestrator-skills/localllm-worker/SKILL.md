---
name: localllm-worker
description: >-
  Decide whether to delegate, then hand implementation, code/data investigation, and test-driven repair to the local LLM worker (`localllm exec` from lllmAgents) with harness verification, preloaded context, and resume. Use before investigating code or data yourself, before writing any implementation prompt for the local LLM, and whenever a delegation fails, times out, or reaches max turns.
---

# `localllm` Worker Delegation Skill

クラウド LLM のオーケストレーター（Antigravity・Claude Code など、あなた）が、`lllmAgents` の `localllm exec` を実装・調査ワーカーとして使うための手順書。
**目的はクラウド側（あなた）のトークンを設計・UX・判断に回すこと**。ワーカーの世話や、ワーカーにできる調査にトークンを使ったら負け。

- 正本: `lllmAgents/integrations/orchestrator-skills/localllm-worker/`（`npm run install:orchestrator-skill` で各 AI のスキル置き場へ配る）
- ハーネスの仕様: `lllmAgents/docs/headless-worker-efficiency-design.md`

## 0. 任せるかどうかを先に決める（損益分岐）

次のどれかに当てはまるなら**任せずに自分で直す**:

- 直す場所と置き換え内容がもう分かっている（「◯行目をこう置き換える」と書ける clippy 修正・型合わせ・1〜数か所の修正）。
- 予想される差分が小さい（目安 50 行未満）。
- 指示文の長さが、予想される差分の半分を超えそう。

次は**積極的に任せる**（ワーカーの入力トークンはタダ。読む量が多い仕事ほど得）:

- **調査・原因究明・コード読解**。利用者から「これはバグ？」「なぜこう表示される？」と聞かれたら、自分でファイルを読み始める前に `-Mode read-only` で任せる。仮説の表（仮説・見るべきファイル・確かめ方）を渡し、`CONFIRMED / REJECTED` と根拠の行番号を `docs/` 配下のレポートに書かせる（`-ExpectedFile` で確かめる）。あなたはレポートだけ読む。
- 新しいモジュール・ファイルの実装（目安 200 行以上、インターフェースと受け入れ条件が決まっているもの）。
- テストを判定役にできる機械的な一括変更（違反を列挙する検査テストを書かせ、それに従わせる）。

**UX・画面の流れ・受け入れ条件（ユーザー視点のシナリオ）を決めるのはあなたの仕事**。ワーカーには「何を満たせば完了か」を渡す。

## 1. 指示文の書き方

- **指示文にコードを書かない**（置き換え後のコード・疑似コード・ファイルの中身の書き写しは禁止）。書くのは「目的・触るファイル・公開インターフェース（型やシグネチャ）・受け入れ条件・してはいけないこと」だけ。
- 仕様の本体はリポジトリの設計書（`docs/` 配下）に書き、指示文からはそれを参照する。
- ワーカーが読むべきファイル・設計書の節は **`-ContextFiles` で渡す**。ハーネスが行番号付きで最初の依頼に載せるので、冒頭の探索ターンが要らない。
  - 設計書の節は **`docs/ux-design.md#J5` のように見出しで指定する**（見出しの文字列を含む節を、次の同じ高さの見出しの手前まで載せる）。
  - **行番号を推測しない**。行範囲 `path:開始-終了` は、直前に実際に確かめた番号だけに使う（ファイルの外を指すとエラーで返る）。
  - ソースはファイル丸ごとか、確かめた範囲で。
- 外部クレートなどの API はシグネチャだけを数行書く（`target/`・`.cargo/registry` を探させない）。
- Rust/Python の `b"..."` 表記は書かない（「UTF-8 文字列 "mobevents" のバイト列」のように書く）。

## 2. 呼び出し

```powershell
powershell -ExecutionPolicy Bypass -File "<スキルの置き場>\localllm-worker\scripts\invoke-localllm.ps1" `
  -Cwd "<repo_root>" `
  -PromptFile "<repo>\.localllm\prompts\<task>.md" `
  -MaxTurns 20 `
  -VerifyCmd "cargo clippy -p <crate> --all-targets -- -D warnings && cargo test -p <crate>" `
  -ContextFiles "docs/design.md#<節の見出し>;crates/<crate>/src/<file>.rs" `
  -ExpectedFile "<relative_path>" -ExpectedContains "<regex>"
```

スキルの置き場は、Antigravity なら `$env:USERPROFILE\.gemini\config\skills`、Claude Code なら `$env:USERPROFILE\.claude\skills`。MCP（`localllm mcp serve` の `localllm_delegate`）から使うときの引数は `verify_cmd` / `context_files` / `resume_session_id`。

- **`-VerifyCmd` は必ず付ける**（通れば完了と言えるコマンド。複数なら `&&` でつなぐ）。ワーカーが完了と答えたらハーネスが実行し、失敗なら出力を渡して残りのターンで直させる。
- **bash（`-AllowBash`）は、ワーカーに本当に要るときだけ与える**（生成スクリプトの実行など）。検索は grep ツールで足り、テストは `-VerifyCmd` でハーネスが行う。なお bash を与えていても、ワーカーが検証コマンドと同じ確認（`cargo test` など）を回そうとすると、ハーネスはそれを実行せずに検証そのものを実行して全出力を返す。
- プロジェクトの `.localllm/worker-system.md`（`-SystemFile` の既定）に「完了前に必ず自分でテストを実行」とあるなら、「ハーネスの検証がない場合だけ」に直しておく。
- `-MaxTurns` の目安: 既存ファイルの修正 12〜20、新規モジュール 20〜30。ワーカーは同じファイルの複数か所を `file_edit` の `edits` 配列で 1 回にまとめられる。
- **時間上限（`-TimeoutSec`）は既定でかけない**。ローカル LLM は遅いのが普通で、モデルによっては 1 回の応答に 30 分以上かかることもある。遅いことを理由に打ち切らない。サーバーが固まった・落ちたときは lllmAgents の通信層が検出してエラーで返す。締め切りが本当にあるときだけ指定する（検証コマンドの時間は数えない）。
- 同じローカル LLM サーバーへの依頼は 1 つずつ（並列禁止）。レート制限・接続エラーでは自動リトライせず止めて報告する。

## 3. 結果の確かめ方（ファイルを丸ごと読まない）

出力 JSON の次の順で判断する。**ファイル全体を読み直すのは最後の手段**。

1. `ok` と `error.code`
2. `verification.passed`（`-VerifyCmd` の結果。**true なら同じテストを自分で回し直さない**）
3. `answer`（ワーカーの報告）と `changedFiles`
4. 差分は `git diff --stat` と、気になる hunk だけを `git diff -U3 -- <file>` で見る。
5. 設計上の要所（公開インターフェース・データの整合・UX の受け入れ条件）だけを確認する。

## 4. 失敗したとき（指示を書き直さない）

| `error.code` | すること |
|---|---|
| `MAX_TURNS_REACHED` | `answer` に「済んだ変更・残り・最後のエラー・次の一手」がある。メッセージに「検証コマンドは通過」とあり残りが仕上げだけなら完了として扱ってよい。そうでなければ **`-Resume <sessionId>`** で続ける（`-Prompt` は空か補足 1〜2 行）。mode・cwd・system・検証コマンドは前回のものが使われる。 |
| `VERIFY_FAILED` | `verification.output` を読む。直し方が明らかで小さいなら自分で直す。そうでなければ `-Resume <sessionId>`。 |
| `TIMEOUT` | `-TimeoutSec` を指定したときだけ起きる。`answer` に報告があれば読み、`-Resume <sessionId>` で続ける（上限は外すか延ばす）。報告が無ければ `git diff --stat` で状況を見る。 |
| `INVALID_ARGUMENT` | 指定の誤り（`-ContextFiles` の行範囲・見出しの誤りなど）。エラー文に直し方が出る。 |
| `VALIDATION_FAILED` | 期待出力の条件か指示が間違っていないかを先に疑う。 |
| 接続失敗 | サーバー状態を確認して報告。黙って同じ依頼を繰り返さない。 |

同じタスクで続き実行を 2 回しても終わらないときは、タスクの切り方か設計書が悪い。分割し直すか自分で引き取る。

## 5. 待ち方（キャッシュ切れを減らす）

- ワーカーの実行は長くかかってよい（ローカル LLM は遅い）。バックグラウンドで実行し、終わったら通知を受ける形にする。進み具合を知りたいときは `~/.localllm/logs/sessions/<sessionId>_headless.jsonl` の行が増えているかで分かる。
- ワーカーの実行中に何度も様子を見に戻らない。待ち時間が長いとプロンプトキャッシュが切れ、戻った 1 回で入力トークンが 10 倍以上になる（実測: 5 分待った直後の 1 ステップが 40 万トークン）。
- 待っている間は、次の依頼の指示文を書く・自分で直すと決めた小さな修正をする、など**会話を読み直さずに済む作業**を進め、結果を確認しに戻ったら「結果確認 → 次の依頼」まで一度に進める。

## 6. 知見の記録（軽く）

委譲ごとにプロジェクトの知見ログへ 1 行だけ追記する: `タスク名 | ok/コード | turns | 検証 passed/attempts | 続き実行の有無 | 気づき（あれば 1 文）`。
