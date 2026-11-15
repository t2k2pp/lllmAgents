# ToDo: ハーネス側の過剰防衛・足枷の見直し (lllmAgents)

> **起票日**: 2026-11-15  
> **タイミング**: Strix Halo 14モデル・エージェント比較ベンチマーク全件完走後に着手（ベンチ途中で比較条件を変えないため）

---

## 背景・観測された問題

1. **Turn 0 入力チェック (`checkUserInputFits`) における過剰な事前予約差し引き**
   - 関連箇所: `src/agent/context-budget.ts`, `src/agent/capability-tier.ts`, `src/agent/token-counter.ts`, `src/agent/agent-loop.ts` (`checkUserInput`)
   - 事象: `ctx=64K (65,536 tok, T2)` 指定時、実トークン `13,131 tok` の固定部分（system + 26 skills + ツール定義）に対し文字数推定で `~19,820 tok` と見積もった上、`checkUserInputFits` が Turn 0 から将来の最悪維持コスト 3 点（`minimumReserveTokens=15,769` + `keepRecentToolUses(5)×toolResultLimit(2,621)=13,105` + `MIN_CONVERSATION_TOKENS=16,384` = 計 `45,258 tok`）を合算して差し引くため、ユーザー入力の上限が `458 tok` に圧縮され、`sonnet18_ja` (459 tok) や `ooda_slide` (546 tok) や `tetris_impl` (5,704 tok) が推論前に拒否された。

2. **思考モデルにおける軽量補助呼び出しの `maxTokens: 50` 打ち切り**
   - 事象: `Intent 分類` や `task-handoff` (`same / new`) の補助呼び出しで思考を無効化せず `maxTokens=50` を指定するため、思考モデル（例: `llm-jp-4.1-32b-a3b`）が `<|channel|>analysis` だけで 50 tok を使い切り `finishReason=length, outputChars=0` で毎回失敗警告になる。

3. **T1 等上位モデルに対する自己点検 (`maxSelfCheckRounds`)・システムプロンプト重さの副作用検証**
   - 関連箇所: `src/agent/capability-tier.ts`, `src/agent/agent-loop.ts` (`MAX_SELF_CHECK_ROUNDS`: T1=3 / T2=2 / T3=1)
   - 事象: 同一モデル `Claude-Haiku-5.5` の 6 課題比較において、`Claude Code CLI` は 6/6 PASS（平均 111.3s）だったのに対し、`lllmAgents` 経由では 5/6 PASS（平均 141.5s、`tetris_impl` は修正ループ中で構文エラー残存）となった。過去に `bashCumulativeWarnEnabled` が賢いモデルの過反応で全廃されたのと同様、強制自己点検や固定コンテキスト重量が上位モデルの足枷になっていないか見直す余地がある。

4. **ツール結果 1 件上限 (`toolResultLimitTokens`)・合計上限 (`T`) の実用性見直し**
   - `T1 (128K)` で 1 件上限 `5,242 tok`、`T2 (64K)` で `2,621 tok` は中規模 HTML / 設計書の再読み込みループを誘発しうる。Claude Code 式の「巨大出力の個別トランケート＋必要ならファイル退避」とのバランス再設計。

---

## 検討タスク

- [ ] 1. `checkUserInputFits`（Turn 0 入力チェック）と「整理時の最低維持ライン (`checkContextWindowFits`)」を分離し、初回送信で 45K 分を先引きしない設計へ見直す（加えて `token-counter.ts` の実トークン乖離確認）
- [ ] 2. `Intent 分類` / `task-handoff` 等 lightweight 呼び出しの思考オフ（`reasoning_effort` 制御）または予算引き上げにより `maxTokens=50` 空振りを解消する
- [ ] 3. `maxSelfCheckRounds`・`toolResultLimitTokens`・`toolResultTotalTokens` が上位モデル (T1/T2) の実測速度と成功率に与える影響をベンチ後のデータで振り返り、足枷の緩和案（未検証ブロック最小化・T1 向け自己点検見直し等）を設計・相談する
