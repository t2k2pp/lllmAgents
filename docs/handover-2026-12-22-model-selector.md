# 引き継ぎ: モデルの選び分け (mcp_model_selector との連携) 2026-12-22

全体の引き継ぎは mcp_model_selector の `docs/HANDOVER.md` (`/home/osia/mcp_model_selector/docs/HANDOVER.md`) にある。ここには本アプリ側の要点だけを書く。

## 入ったもの (コミット cfd2cea)

- `/llm` (一覧・`presets`・`use <用途かプリセット> [--replace]`・`stop`・`route on|off`)。`/llm use` は `/model` と同じ `applyMainLLMEndpoint` で設定に保存して反映する
- 起動時の確認: `modelSelector` の設定があり、対話の端末で、メインのローカル LLM につながらないときだけ、起動するか尋ねる
- 計画に沿った切り替え: ToDo に用途 (`purpose`) を書けるようにし、用途付きの項目が `in_progress` の間だけハーネスがモデルを替える。依頼の終わり・一時停止の前・項目の完了で必ずホームへ戻る。用途を書けるのはホームだけ
- 設計: [model-selector-integration.md](model-selector-integration.md)

## 確認済み・未確認

- 確認済み: 単体テスト (`tests/model-selector/`)、E2E (`tests/e2e/model-selector.test.ts`)、実機のパイプモード (Qwen4 → Qwen3.8-27B → Qwen4)
- 未確認: 対話の端末での見え方 (起動時の確認の一覧・起動待ちの表示・`/llm` の表示)。別の PC からの接続

## ついでに直したもの

- `tests/setup/isolate-home.ts`: テスト用のホームをワーカーごとに分けた。セッションのログのファイル名が秒単位のため、同じ秒に始まった別ワーカーの記録が混ざり、`side-call.test.ts` が実行の順番しだいで落ちていた

## 次の候補

- サブエージェントに用途を割り当てる (2 つのモデルが同時に載っているときに効く)
- MCP クライアントの Streamable HTTP 対応 (今は管理サーバーの MCP を使うなら `mms bridge` を通す)
