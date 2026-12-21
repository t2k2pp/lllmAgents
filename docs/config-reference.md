# 設定リファレンス (`~/.localllm/config.json`)

初回起動時のセットアップウィザード (`npm run setup`) が最小構成を自動生成する。
以降はこのファイルを直接編集して設定を追加・変更する。

---

## 目次

1. [構成パターン例](#構成パターン例)
2. [mainLLM — メインLLM](#mainllm)
3. [サンプリングパラメータ](#サンプリングパラメータ)
4. [visionLLM — 画像認識用サブLLM](#visionllm)
5. [secondLLM — セカンドLLM委任](#secondllm)
6. [security — セキュリティ](#security)
7. [context — コンテキスト管理](#context)
8. [discord — Discord連携](#discord)
9. [slack — Slack連携](#slack)
10. [search — Web検索](#search)
11. [obsidian — Obsidianナレッジベース連携](#obsidian)
12. [その他のトップレベル設定](#その他のトップレベル設定)

---

## 構成パターン例

### パターン1: 最小構成（ローカルOllama）

セットアップウィザードが生成するデフォルト。サンプリングパラメータはサーバー側のモデル推奨値をそのまま使用。

```json
{
  "mainLLM": {
    "providerType": "ollama",
    "baseUrl": "http://localhost:11434",
    "model": "qwen3:32b",
    "contextWindow": 131072
  },
  "visionLLM": null,
  "secondLLM": null,
  "security": {
    "allowedDirectories": []
  }
}
```

### パターン2: vLLM + モデル推奨サンプリング指定

モデルの公式推奨値を明示的に指定するパターン。サーバー側の `generation_config.json` と一致させる場合や、サーバー設定を上書きしたい場合に使用。

```json
{
  "mainLLM": {
    "providerType": "vllm",
    "baseUrl": "http://192.168.1.201:8000",
    "model": "gemma-3-27b-it",
    "contextWindow": 128000,
    "temperature": 1.0,
    "top_p": 0.95,
    "top_k": 64
  },
  "visionLLM": null,
  "secondLLM": null,
  "security": {
    "allowedDirectories": []
  }
}
```

### パターン3: vLLM + セカンドLLM (クラウド委任)

高コストなタスク（大規模コード分析等）をクラウドLLMに委任する構成。

```json
{
  "mainLLM": {
    "providerType": "vllm",
    "baseUrl": "http://192.168.1.201:8000",
    "model": "qwen3.5-27b",
    "contextWindow": 130000
  },
  "visionLLM": null,
  "secondLLM": {
    "enabled": true,
    "endpoint": {
      "providerType": "vertex-ai",
      "model": "claude-sonnet-4-20250514",
      "projectId": "my-gcp-project",
      "region": "us-east5"
    },
    "budget": {
      "limitUsd": 5.0,
      "warningThreshold": 0.8,
      "stopThreshold": 0.95
    },
    "cost": {
      "referenceModels": ["claude-sonnet-4-20250514"]
    }
  },
  "security": {
    "allowedDirectories": []
  }
}
```

### パターン4: フル構成（Discord + Slack + ストリーミング表示）

全機能を有効にした構成。

```json
{
  "mainLLM": {
    "providerType": "vllm",
    "baseUrl": "http://192.168.1.201:8000",
    "model": "qwen3.5-27b",
    "contextWindow": 130000
  },
  "visionLLM": {
    "providerType": "ollama",
    "baseUrl": "http://localhost:11434",
    "model": "llava:13b",
    "contextWindow": 4096
  },
  "secondLLM": null,
  "security": {
    "allowedDirectories": [],
    "rules": {
      "allow": ["file_read", "glob", "grep", "web_search", "web_fetch", "bash(npm *)", "discord:image_generate"],
      "deny": ["bash(rm -rf *)"],
      "ask": ["bash(git push *)"]
    }
  },
  "discord": {
    "enabled": true,
    "webhookUrl": "https://discord.com/api/webhooks/..."
  },
  "slack": {
    "enabled": true,
    "webhookUrl": "https://hooks.slack.com/services/...",
    "botToken": "xoxb-...",
    "appToken": "xapp-..."
  },
  "search": {
    "provider": "searxng",
    "searxngUrl": "http://localhost:8888"
  },
  "streamingDisplay": true,
  "maxParallelTools": 2
}
```

---

## mainLLM

メインで使用するLLMエンドポイントの設定。

| キー | 型 | 必須 | 説明 |
|------|-----|------|------|
| `providerType` | ProviderType (ローカル) または CloudProviderType | Yes | 推論サーバーの種別。 ローカル: `"ollama"` \| `"lmstudio"` \| `"llamacpp"` \| `"vllm"` \| `"gufo"` ([gufo-provider.md](gufo-provider.md))。 クラウド: `"vertex-ai"` \| `"azure-openai"` \| `"azure-gpt"` \| `"azure-claude"` \| `"azure-foundry"` \| `"azure-anthropic"` \| `"anthropic"` \| `"claude-cli"` |
| `baseUrl` | string | Local Only | APIエンドポイントURL (ローカル系のみ)。 クラウド系では `endpoint` / `apiKey` を使う |
| `model` | string | Yes | モデル名（サーバーに登録されている名前） |
| `contextWindow` | number | No | コンテキストウィンドウサイズ（トークン数）。未指定時はサーバー値→既知モデル名の順で解決し、どちらも不明なら推測値へ置換せず設定を要求して起動停止。小さすぎる枠も起動時に止まる（下限は [context](#context) の「枠の下限」） |
| `apiKey` | string | Cloud | クラウド系 (`anthropic` / `azure-*`) の認証情報。 `env:VAR_NAME` / `encrypted:...` / 平文。 `anthropic` は省略時 `env:ANTHROPIC_API_KEY` にフォールバック |
| `endpoint` | string | Azure | Azure 系のリソース endpoint (`https://...`) |
| `deploymentName` | string | Azure | Azure OpenAI / Azure Claude の deployment 名 (Foundry / Anthropic / GPT-Responses は不要) |
| `projectId`, `region` | string | Vertex | Vertex AI 用 |
| `temperature` | number | No | サンプリング温度。[後述](#サンプリングパラメータ) |
| `top_p` | number | No | Top-p (nucleus sampling)。[後述](#サンプリングパラメータ) |
| `top_k` | number | No | Top-k sampling。[後述](#サンプリングパラメータ) |
| `repetition_penalty` | number | No | 繰り返しペナルティ。[後述](#サンプリングパラメータ) |
| `vision` | `"auto"` \| `"on"` \| `"off"` | No | メインのモデルにツール結果の画像 (file_read で開いた PNG・MCP の画像) を見せるか。 既定 `"auto"` = provider に問う (Gufo は `/v1/models` の `input_modalities`。 openai-compat の基底は判定せず非対応扱い)。 `"on"` / `"off"` は問わずに決める。 判定できないときは起動時に黄色で理由を出し、画像は載せない。 起動時と `/status` に `画像 (メインのモデル): …` の 1 行が出る。 [in-context-vision-design.md](in-context-vision-design.md) |
| `visionMaxLongSide` | number | No | 会話に載せる画像の長辺の上限 (px。 既定 1280)。 これより大きい画像は縮め、 PNG/JPEG のうち小さい方に書き直してから載せる |
| `visionImageBudgetBytes` | number | No | 履歴に載せている画像の base64 の合計の上限 (バイト。 既定 4194304 = 4 MiB)。 超えたら古い画像を置き換え文にする。 1 枚でこれを超える画像は載せずに理由を示す。 サーバーの本文の上限 (Gufo は 8 MiB で 413) より十分小さくする |

未知・独自モデルは、context長だけで能力tierを推測しない。モデル名から判定できない場合は次のように明示する。

```json
{
  "modelCapabilities": {
    "my-private-model": { "tier": "T2", "contextWindow": 131072 }
  }
}
```

`tier` は `T1` / `T2` / `T3`。`contextWindow` とtierのどちらかを確定できなければ、起動時に設定箇所を示して停止する。

デフォルトポート（baseUrl未指定時のフォールバック）:

| プロバイダー | ポート |
|------------|--------|
| Ollama | 11434 |
| LM Studio | 1234 |
| llama.cpp | 8080 |
| vLLM | 8000 |
| Gufo | 8080 |

## サンプリングパラメータ

`mainLLM` 内にオプションで指定する。**未指定のパラメータはAPIリクエストに含まれず、推論サーバー側のデフォルト値がそのまま使われる。**

推論サーバー側のデフォルト値は、モデルに同梱される `generation_config.json`（vLLM）や `Modelfile`（Ollama）等で定義されており、モデル作者の推奨値になっている。特別な理由がなければ指定しないのが安全。

| パラメータ | 説明 | 指定する場面 |
|-----------|------|-------------|
| `temperature` | 生成のランダム性。高いほど多様、低いほど決定的 | モデルの公式推奨値がサーバー設定と異なる場合 |
| `top_p` | 累積確率でトークン候補を制限 | 同上 |
| `top_k` | 上位k個のトークンのみ候補にする | 同上 |
| `repetition_penalty` | 同じトークンの繰り返しを抑制（1.0=無効） | 量子化モデルで反復崩壊が起きる場合に1.05〜1.1程度を指定 |

### モデル別の推奨値の例

| モデル | temperature | top_p | top_k | 出典 |
|--------|-------------|-------|-------|------|
| Gemma 3/4 | 1.0 | 0.95 | 64 | Google公式 |
| Qwen3 (thinking) | 0.6 | 0.95 | — | Qwen公式 (enable_thinking=true) |
| Qwen3 (non-thinking) | 0.7 | 0.8 | 20 | Qwen公式 (enable_thinking=false) |

推論サーバーがモデルのデフォルト値を正しく読み込んでいれば、ここで改めて指定する必要はない。`/model` コマンドで現在の設定値を確認できる（`auto` = サーバーデフォルト使用中）。

### OpenAI reasoning modelの互換性

`azure-gpt` / `azure-openai`でGPT-5以降またはo-seriesを使う場合、明示的な
`temperature` / `top_p`はAPIに拒否されるモデルがある。本アプリは該当モデルではこの2項目を
送信せず、画面に一度だけ能力差を通知する。Azure OpenAIに存在しない`top_k` /
`repetition_penalty`も送信しない。設定自体を消すには`/models` → Edit で該当の値を空にする。GPT-4.1など対応モデルの`temperature` / `top_p`は維持する。

OpenAI公式のモデル移行ガイドでも、GPT-5系のreasoning設定や新しいモデルではこれらの
パラメータが非対応になり得るため、モデルごとの互換性確認が必要とされている。

## visionLLM

画像認識用のサブLLM。メインLLMがVisionに対応していない場合、スクリーンショット分析等をこのモデルに委譲する。不要なら `null`。

| キー | 型 | 必須 | 説明 |
|------|-----|------|------|
| `providerType` | ProviderType | Yes | |
| `baseUrl` | string | Yes | |
| `model` | string | Yes | Vision対応モデル (例: `llava:13b`) |
| `contextWindow` | number | No | |

## secondLLM

メインLLMとは別のモデルにタスクを委任する機能。メインLLMが `second_llm_agent` / `federated_delegate` ツールで、利用者は入力の先頭の `@second ` で使う。ファイル書き込み後の自動レビュー (Evaluator) にも使う。設定は `/model second <sub>` または `/models`。不要なら `null`。

| キー | 型 | 必須 | 説明 |
|------|-----|------|------|
| `enabled` | boolean | Yes | 機能の有効/無効 |
| `endpoint` | SecondLLMEndpoint | Yes | 接続先の設定 |
| `budget` | BudgetConfig \| null | No | クラウドLLM利用時の予算制限。ローカルLLMなら `null` |
| `cost` | CostConfig | No | コスト計算の参考モデル |
| `samplingDefaults.consultTemperature` / `agentTemperature` / `evaluatorTemperature` | number | No | 用途別の既定温度 (`endpoint.temperature` があればそちらが優先。未指定は 0.2 / 0.2 / 0.1) |
| `iterationLimits.maxAgentIterations` / `maxEvaluatorIterations` | number | No | セカンドのツール呼び出しループの上限 (既定 15 / 10) |

### SecondLLMEndpoint

> **注**: 2026-04-29 以降、 `SecondLLMEndpoint` は `LLMEndpoint` (mainLLM 用) と完全に同一の型エイリアス。 `description` / `temperature` / `top_p` / `top_k` / `repetition_penalty` などすべてのフィールドが両者共通。 詳細は `docs/main_second_swap_design.md` を参照。

ローカルLLMとクラウドLLMのどちらも指定可能。

**ローカルLLMの場合 (サンプリング値・特性説明込み):**
```json
{
  "providerType": "vllm",
  "model": "qwen3:8b",
  "baseUrl": "http://localhost:8001",
  "description": "軽量7B。超高速だが精度中程度。要約・grep結果絞り込み・機械的委任向き",
  "temperature": 0.2,
  "top_p": 0.9
}
```

**Vertex AI (Claude) の場合:**
```json
{
  "providerType": "vertex-ai",
  "model": "claude-sonnet-4-20250514",
  "projectId": "my-gcp-project",
  "region": "us-east5"
}
```

**Azure OpenAI の場合:**
```json
{
  "providerType": "azure-openai",
  "model": "gpt-4o",
  "endpoint": "https://my-resource.openai.azure.com",
  "apiKey": "...",
  "deploymentName": "gpt-4o-deployment"
}
```

**Anthropic API (公式) の場合:**
```json
{
  "providerType": "anthropic",
  "model": "claude-sonnet-4-6",
  "apiKey": "env:ANTHROPIC_API_KEY",
  "contextWindow": 1000000
}
```

`apiKey` を省略すると `env:ANTHROPIC_API_KEY` にフォールバックする。
利用可能モデル一覧は `docs/claude-providers.md` の CLAUDE_MODELS 表を参照。

**Claude Code CLI (`claude -p`) の場合:**
```json
{
  "providerType": "claude-cli",
  "model": "claude-sonnet-4-6",
  "contextWindow": 1000000
}
```

API キー不要 (claude CLI 側の `claude login` 済みセッションを再利用)。
ツール呼び出しは claude 内部で完結し、 lllmAgents のツールには非接続。
詳細: `docs/claude-providers.md`

### BudgetConfig

| キー | 型 | デフォルト | 説明 |
|------|-----|----------|------|
| `limitUsd` | number | — | セッションあたりの予算上限 (USD) |
| `warningThreshold` | number | 0.8 | 予算の何%で警告するか (0.0〜1.0) |
| `stopThreshold` | number | 0.95 | 予算の何%で自動停止するか (0.0〜1.0) |

## security

### 基本設定

| キー | 型 | 説明 |
|------|-----|------|
| `allowedDirectories` | string[] | アクセスを許可する追加ディレクトリ（CWDは常に許可） |
| `blockedCommands` | string[] | 実行を禁止するコマンドパターン |
| `rules` | object | 権限ルール (下記)。 権限の設定はこれだけで表す |
| `discordAutorun` / `slackAutorun` | boolean | Discord / Slack 経由で、 安全確認を通った非破壊操作を自動許可するか (デフォルト: true) |
| `streamCommandOutput` | boolean | bash実行中の標準出力をリアルタイム表示するか (デフォルト: true) |

### rules — 権限ルール

権限 (確認なしで実行する / 確認する / 拒否する) はこのルールだけで設定する。
`ツール名` または `ツール名(引数パターン)` の形式で記述し、ワイルドカード (`*`) が使える。
Claude Code 風のツール名 (`Bash` / `Read` / `Write` 等) も使える。

```json
{
  "rules": {
    "allow": ["file_read", "grep", "bash(npm *)", "discord:web_fetch", "cli:file_write"],
    "deny": ["bash(rm -rf *)"],
    "ask": ["bash(git push *)"]
  }
}
```

**効く面 (surface)**: 先頭に `cli:` / `discord:` / `slack:` を付けるとその経路だけに効く。 付けなければすべての経路に効く。
例: `discord:web_fetch` は Discord 経由のときだけ許可、 `cli:file_write` はローカルの端末のときだけ許可。

**allow の 2 種類**:
- ツール名だけ (`file_read` / `bash`): ツール全体の許可。 安全確認は残る — サンドボックス外のパスは拒否、
  bash の CWD 外参照・広域スキャン (`find` / `ls -R` 等) は確認、 autorun 中は autorun の判定が先。 ask ルールより弱い
- 引数パターン付き (`bash(npm test)`): その形に限った明示許可。 確認なしでそのまま通す (ask ルールより強い)

評価順 (CLI): deny → 引数パターン付き allow → ask → (autorun / 封じ込め下の bash) → 本質的に安全なツール・ツール名だけの allow・セッション中の許可 → 確認

評価順 (Discord / Slack): deny → サンドボックス → 引数パターン付き allow → ask (一致したら autorun を使わず確認へ) →
本質的に安全なツール・ツール名だけの allow・セッション中の許可 → autorun → 対話確認 (確認手段が無ければ拒否)。
確認手段が無いときにモデルへ見せるツールは、 本質的に安全なツールとその面に効く allow ルールのツールだけ。

**既定値**: `config.json` に `security.rules` が無いときは `allow: ["file_read", "glob", "grep", "browser_snapshot", "vision_analyze", "web_search", "web_fetch"]`。
`security.rules` を書いた場合はそれがすべて (既定ルールとは混ぜない)。 本質的に安全なツール (`ask_user` / ToDo 操作 / `current_datetime` 等) は書かなくても常に許可。

**確認ダイアログの選択肢**: 「セッション中常に許可」 は今回の起動中だけ (設定は変えない)。 「設定に保存して常に許可」 は `cli:<ツール名>` の allow ルールを追加して保存する。

**旧キーからの移行**: 以前の `autoApproveTools` / `requireApprovalTools` / `discordAutoApproveTools` / `slackAutoApproveTools` は廃止。
config.json に残っていると、 起動時に 1 回だけ同じ判定になるルールへ変換し (元の内容は `config.json.before-rules-migration.bak` に残す)、 旧キーを消して保存する。
対応表は docs/archive/todo-legacy-ways-cleanup.md 「T4 実施内容」。

REPL からは `/permission` の設定画面 (すべての面 / CLI / Discord / Slack ごとのルール) で追加・削除する。 対話できる端末が無いときは config.json の `security.rules` を直接編集する。

### processSandbox — OSレベルサンドボックス

| キー | 型 | 説明 |
|------|-----|------|
| `enabled` | boolean | サンドボックスの有効/無効 (デフォルト: false) |
| `level` | `"none"` \| `"fs"` \| `"network"` \| `"full"` | 隔離レベル (FS 書き込みとネットワークの 2 軸。 docs/wsl-sandbox-design.md §7) |
| `allowedHosts` | string[] | `fs` レベルでプロキシ経由の通信を許すドメイン (`*.example.com` 可)。 省略 = 既定プリセット (npm / pip / GitHub 等)、 `[]` = 全部不許可、 指定 = その配列だけ |
| `autoAllowBashWhenContained` | boolean | 封じ込め (macOS の fs + proxy 強制) のとき bash の実行確認を自動許可するか (既定 true)。 破壊的コマンド・CWD 外参照・allowlist 外の通信は確認が残る |

`/sandbox` (on / off / allow / deny / status) で変更できる。 ネイティブ Windows では OS 封じ込めは無い (WSL2 の中で起動すると Linux として効く)。

- `none`: OSレベル隔離なし
- `fs`: ファイルシステムの書き込みだけ隔離し、 ネットワークは許可 (npm / pip を止めない開発向け)
- `network`: ネットワーク名前空間隔離 (Linux: unshare --net, macOS: sandbox-exec)
- `full`: ネットワーク + ファイルシステム隔離 (Linux: bwrap, macOS: sandbox-exec)

## context

| キー | 型 | デフォルト | 説明 |
|------|-----|----------|------|
| `summaryFailure` | `"continue"` \| `"stop"` | `"continue"` | コンテキスト整理の要約 (段階 3) に失敗したときの扱い。 `continue` は失敗を表示したうえで機械的な整理 (段階 0〜2) の分だけで進む (作業の途中で次の呼び出しが入らなければ止める)。 `stop` は履歴を変えずに失敗として止める。 自動の整理と `/compact` の両方に効く。 変える画面・コマンドは無いので config.json を直接書く (次の整理から効く)。 詳細: docs/context-reduction-redesign.md §6.1 / §11.3 |

コンテキスト整理の設定はこの 1 つだけ。 整理を始める時期は `contextWindow` と能力ティアから決まり、 設定では変えない。 整理を早めたい場合は `contextWindow` を小さくする。

**整理の時期の決まり方** (詳細: docs/context-reduction-redesign.md §4):
- 予約 R = 1 回の出力の上限 O + 1 回の応答のツール結果の合計の上限 T + 推定の誤差の余白 M + 整理そのものに要る余白 S。
- 規則 1: 本体の呼び出しの直前に「次に送る量 P + R > contextWindow」 なら、 その呼び出しの前に整理する。
- 規則 2: 依頼の終わり・ToDo の全部完了・Goal の達成・(前の依頼が正常に終わっていないときの) 新しい依頼で、
  「P + R + ひと仕事の増分 G > contextWindow」 なら先回りして整理する。 G は直近 3 件の依頼で増えた量の最大 (3 件そろうまでは 80,000)。
- いまの値と発火点は `/context` で見られる。 割合の閾値 (旧 `compressionThreshold`) は無い。

**ティアごとの値** (トークン数。 ティアの既定値で、 `modelCapabilities` では上書きできない):

| | O (出力の上限) | T (ツール結果の合計) | M | S | R | ツール結果 1 件の上限 | 残す直近のツール呼び出し K |
|---|---|---|---|---|---|---|---|
| T1 | 32,768 | 24,576 | 8,192 | 6,144 | 71,680 | 8,192 | 6 |
| T2 | 32,768 | 24,576 | 4,096 | 6,144 | 67,584 | 5,120 | 5 |
| T3 | 4,096 | 8,192 | 2,048 | 3,072 | 17,408 | 2,048 | 3 |

- O は本体の呼び出しに出力の上限 (`max_tokens` など) として渡す。 上限で切れたら続きを出力させる。
- ツール結果 1 件の上限はトークン数で数える (以前の文字数 20KB / 12KB / 6KB ではない)。 超えた分は頭と尻尾を残して中央を切り、 注記を入れる。
  1 回の応答の結果の合計が T を超えそうなときは、 後の結果ほど強く切る (最低 256 トークンは残す。 `file_write` / `file_edit` の結果は切らずに数える)。

**枠の下限** (起動時とモデル・枠の切り替え時に確かめる): `固定部分 (system + ツール定義) + K × ツール結果 1 件の上限 + 16,384 + R ≤ contextWindow`。
満たさなければ、 必要量と内訳を示して止まる (切り替えなら何も変えない)。 固定部分が約 11,000 トークンのとき、
T1 は 148,216、 T2 は 120,568、 T3 は 50,936 トークン以上が要る。

**利用者の入力の上限**: 1 回の入力が `contextWindow − 枠の下限の必要量` を超えると受け付けず、 ファイルに保存して絶対パスで読ませるよう案内する。

旧キー `context.reduction` / `context.forgetting` / `context.strategy` / `context.compressionThreshold` / `context.maxHistoryMessages` と
`modelCapabilities.<モデル名>.compressionThreshold` / `keepRecentMessages` は、 整理の方式を 1 つにしたため削除した。
config.json に残っていると、 起動時に 1 回だけ削除して保存し (元の内容は `config.json.before-context-keys-removal.bak` に残す)、 削除したキーを告知する。 値の読み替えはしない。

## discord

### Webhook通知

| キー | 型 | 説明 |
|------|-----|------|
| `enabled` | boolean | 通知の有効/無効 |
| `webhookUrl` | string | Discord Webhook URL |
| `attachGeneratedImages` | boolean | `image_generate` で生成した画像を webhook に自動添付するか（未設定/`true`=添付、`false`=無効）。docs/image-generation.md |
| `maxAttachmentMb` | number | 添付画像の目標サイズ上限（MB、デフォルト 8）。超過する画像はコードで自動縮小してから添付する（オリジナルは無加工） |

CLI からの設定は `/integrations` → Discord 連携 の画面だけ (直接コマンド `/discord` は 2026-10-25 に削除。 docs/archive/todo-legacy-ways-cleanup.md T3)。 対話できる端末が無いときは本表のキーを config.json で直接編集する。

生成画像の自動添付: `enabled` かつ `webhookUrl` 設定済みで `attachGeneratedImages` が `false` でなければ、`image_generate` の完了ごとに生成画像を Discord へ添付投稿する。サイズ上限を超える画像は「リサイズ優先 → 必要時のみ JPEG 変換」でコード側が自動縮小する（生成 AI には縮小させない）。REPL からは `/integrations` → Discord 連携 →「生成画像の自動添付をオン/オフにする」で切替（同画面の状態表示に出る）。

### Slash Command受信（オプション）

| キー | 型 | 説明 |
|------|-----|------|
| `applicationId` | string | Discord Developer PortalのApplication ID |
| `botToken` | string | Botトークン（コマンド登録・応答送信） |
| `listenEnabled` | boolean | 起動時にInteractionサーバーを自動起動するか |
| `allowedUserIds` | string[] | コマンド・確認ボタンを受け付けるユーザーID。未設定/空=全員拒否 (fail-closed)。`/integrations` → Discord 連携 の許可ユーザー追加、または待機リストからの承認で設定 |
| `interactionTimeoutSec` | number | 権限確認ボタンのタイムアウト秒（デフォルト300。ask_user はこの2倍）。詳細: docs/channel-interaction-bridge-design.md |

## slack

| キー | 型 | 説明 |
|------|-----|------|
| `enabled` | boolean | Webhook通知の有効/無効 |
| `webhookUrl` | string | Incoming Webhook URL |
| `botToken` | string | `xoxb-` Bot Token (Bolt用) |
| `appToken` | string | `xapp-` App-Level Token (Socket Mode用) |
| `allowedUserIds` | string[] | メッセージ・確認ボタンを受け付けるユーザーID。未設定/空=全員拒否 (fail-closed)。`/integrations` → Slack 連携 の許可ユーザー追加で設定 |
| `interactionTimeoutSec` | number | 権限確認ボタンのタイムアウト秒（デフォルト300。ask_user はこの2倍）。詳細: docs/channel-interaction-bridge-design.md |

Slack Bot (`--slack` モード) を使う場合は `botToken` + `appToken` の両方が必要。
CLI からの設定は `/integrations` → Slack 連携 の画面だけ (直接コマンド `/slack` は削除済み)。 対話できる端末が無いときは本表のキーを config.json で直接編集する。

## search

| キー | 型 | デフォルト | 説明 |
|------|-----|----------|------|
| `provider` | `"duckduckgo"` \| `"searxng"` | `"duckduckgo"` | Web検索プロバイダー |
| `searxngUrl` | string | — | SearXNGのJSON APIエンドポイント (例: `http://localhost:8888`) |

REPL からは `/integrations` → Web検索エンジン の画面で設定する (直接コマンド `/search` は削除済み)。
選択したproviderが失敗した場合、別providerへ自動切替はしない。`web_search`呼出しの`provider`に
`"duckduckgo"`または`"searxng"`を明示すると、保存設定を変えずその1回だけ別経路を検証できる。
SearXNGが0件と同時にupstream engine障害を返した場合は、情報不存在ではなく検索coverage失敗として報告する。

## obsidian — Obsidianナレッジベース連携

Obsidian Vault をナレッジベースとして使用する。設計詳細は [docs/obsidian-integration.md](obsidian-integration.md) を参照。

| キー | 型 | デフォルト | 説明 |
|------|-----|----------|------|
| `vaultPath` | string | — | Obsidian Vaultの絶対パス。`/knowledge vault <path>` で設定可能 |
| `knowledgeDir` | string | `"Knowledge"` | ナレッジノートの保存先ディレクトリ (vault相対) |
| `defaultTags` | string[] | `["lllmagents"]` | 全ノートに自動付与するタグ |

設定例:
```json
{
  "obsidian": {
    "vaultPath": "D:/Obsidian/MyVault",
    "knowledgeDir": "Knowledge",
    "defaultTags": ["lllmagents"]
  }
}
```

CLIコマンド `/knowledge vault <path>` でも設定可能。設定するとナレッジツール (`knowledge_save`, `knowledge_search`) が有効になる。

## modelSelector — ローカル LLM の起動管理サーバー

[mcp_model_selector](https://github.com/t2k2pp/mcp_model_selector) と連携し、 `/llm` でモデルを選ぶ・起動時にメインのモデルが動いていなければ起動するか尋ねる・計画 (ToDo の用途) に沿ってモデルを切り替える。 設計: [model-selector-integration.md](model-selector-integration.md)。 無ければこれらは全部止まる。

| キー | 型 | 既定 | 説明 |
|---|---|---|---|
| `url` | string | (必須) | 管理サーバーの URL。 例 `http://192.0.2.10:9300` |
| `token` | string | (必須) | 平文・`env:VAR`・`file:/path` のどれか。 平文は credentials.json に分けて保存される |
| `planRouting` | boolean | `true` | 計画に沿った切り替え。 `/llm route on\|off` でも変えられる |
| `lastPreset` | string | なし | 最後に選んだプリセット (起動時の確認の既定値)。 自動で書かれる |

## その他のトップレベル設定

| キー | 型 | デフォルト | 説明 |
|------|-----|----------|------|
| `streamingDisplay` | boolean | false | LLM応答を逐次本文として表示するか。`false` でも受信中は1行previewを表示し、完了後にMarkdownを確定レンダリング |
| `maxParallelTools` | number | 1 | ツールの最大同時実行数。既定 1 は 1 件ずつ順に実行し、停止の結果が出たら残りを未実行にする (逐次のときはバックグラウンドの `task` 委任も断る。docs/sequential-execution.md)。2 以上で同時実行。vLLMのKVキャッシュやリソースに合わせて調整 |
| `notifications.minDurationSec` | number | 0 | この秒数未満で完了したタスクは webhook 完了通知を送らない（docs/task-report-notification-design.md） |
| `goalSeek.autoPropose` | boolean | true | 複雑なタスクで Goal Seek 昇格を自動提案する（docs/goal-promotion-design.md） |
| `logging.retention.logMaxAgeDays` | number | 30 | 起動時にこの日数より古い ops / LLM I/O ログを削除する。`0` で無制限（docs/archive/production-readiness.md PR-15） |
| `logging.retention.logMaxTotalMb` | number | 256 | 起動時に ops / LLM I/O ログの合計をこの容量以下にする。古いログから削除し、`0` で無制限。単一LLMログは別途32 MiBごとに続きのファイル (`.2.jsonl` …) へ区切る。 |
| `logging.retention.sessionMaxCount` | number | 100 | セッション履歴を新しい順にこの件数まで保持し、超過分を起動時に削除する。`0` で無制限 |
| `updateCheck.enabled` | boolean | true | 起動時に GitHub の最新リリースを確認する (TTY のみ)。通信不能は起動を妨げないが、新版releaseのtag/配布物不整合は表示する。明示診断は`--check-update [--json]`。`false`でbackground確認をオフ |
| `pluginDirs` | string[] | `[]` | 明示的に信頼して読み込むローカルplugin bundle directory。相対pathは起動時CWD基準。`--plugin-dir <path>`でも追加可能。自動探索しない（docs/plugin-bundle-design.md） |
| `jpyPerUsd` | number | なし | コスト表示の日本円換算レート (1 ドルあたりの円)。設定すると `/cost` とセッション終了サマリが円表示になる。`/cost rate <数値>` / `/cost rate off` で変更 |
| `autorunMode` | boolean | false | 自律実行モード (`/autorun` の状態。再起動後も維持) |
| `inputCompression` | boolean | false | opt-in 入力圧縮モード (`/compress-input` の状態。docs/input-compression-design.md) |
| `chatLog.enabled` / `chatLog.vaultPath` | boolean / string | false / なし | 会話ログを Obsidian Vault に保存する (`/integrations` → 会話ログの保存。docs/chat-log.md) |
| `logging.ops.enabled` / `level` / `path` | boolean / string / string | true / なし / `~/.localllm/logs/ops/<sid>.jsonl` | 運用ログ。level は trace/debug/info/warn/error (`/loglevel` で変更。docs/llm-logging.md) |
| `modelCapabilities.<モデル名>` | object | なし | 能力ティアの上書き: `tier` (T1/T2/T3) / `contextWindow` / `promptStyle` / `supportsToolCalling` / `supportsParallelTools` / `reliableInstructionFollowing`。 context の O / T / M / S は上書きできない (docs/multi-tier-harness-roadmap.md §3.3) |
| `mcpEnabled` | boolean | true | MCP サーバー全体の on/off (`/mcp on|off` の保存先。`--no-mcp` は今回だけ) |
| `disabledMcpServers` | string[] | `[]` | `/mcp toggle` で外したサーバー名 (mcp-servers.json の `disabled: true` とは別) |
| `skillsEnabled` | boolean | true | スキル機能全体の on/off (`/skills on|off` の保存先。`--no-skills` は今回だけ) |
| `disabledSkills` | string[] | `[]` | `/skills toggle <name>` で外したスキル名 |
| `checkpoints.enabled` / `workTreeDir` / `maxFileSizeMb` / `retention.maxSessions` / `retention.maxAgeDays` | — | 下記 | 自動チェックポイント (シャドウ Git)。enabled 未設定時は成果物フォルダ (`<cwd>/sandbox/output` 等) に絞れたときだけ有効。maxFileSizeMb 既定 25、retention 既定 20 セッション / 60 日 (`/checkpoint on|off`。docs/checkpoint-and-smoke-design.md) |
| `roomConfig.bindings` / `roomConfig.autoResume` | object | REPL=A / Discord=B / Slack=C、自動再開 A=false / B=C=true | Room の割り当てと自動再開 (`/room` の保存先。docs/room-model-design.md) |
| `imageGen` | object | なし | 画像生成の機能トグルとプロファイル (`/image` で設定。docs/image-generation.md) |
| `features.browser` | `"auto"` \| `"on"` \| `"off"` | `"auto"` | ブラウザ機能 (`browser_*` / `game_smoke`)。auto は起動時に playwright + chromium を確かめて有効化 (docs/exe-playwright-externalization.md) |
| `features.promptCache.enabled` / `ttl` | boolean / `"5m"` \| `"1h"` | true / `"5m"` | Anthropic 系 (anthropic / azure-anthropic) で cache_control を付ける (docs/prompt-cache-cost-reduction.md) |
| `features.computerUse` | `"on"` \| `"off"` | `"off"` | Native Computer Useを明示有効化する。利用不能時はbrowserへ代替せず起動を停止する。session限定なら`--computer-use`を使用（docs/native-computer-use.md） |

CLIコマンド `/parallel <N>` で実行時に変更可能。

---

## データディレクトリ

| パス | 内容 |
|------|------|
| `~/.localllm/config.json` | 設定ファイル（本ドキュメント）。シークレットは含まない |
| `~/.localllm/credentials.json` | API キー・Bot/App トークン・Webhook URL（自ユーザーのみ読み書き可。config.json と同じ構造の部分オブジェクト） |
| `~/.localllm/sessions/` | セッション履歴 |
| `~/.localllm/sessions/<セッション ID>.tasks/` | タスクの引き継ぎ文書 (`<タスク ID>.json` = 正本、 `.md` = 読む形、 `.history.md` = 経緯ログ。 docs/task-handoff-design.md) |
| `~/.localllm/memory/MEMORY.md` | 永続メモリ |
| `~/.localllm/plans/` | プランモードの計画書 |
| `~/.localllm/hooks.json` | ユーザーグローバルフック (プロジェクトは `.claude/hooks.json` / `.localllm/hooks.json`) |
| `~/.localllm/rules/` | ユーザーグローバルルール |
| `~/.localllm/logs/sessions/` | LLM I/Oログ (JSONL形式) |
| `~/.localllm/logs/ops/` | 運用ログ (JSONL形式) |
| `~/.localllm/logs/crash/` | クラッシュログ |
| `~/.localllm/model-registry.json` | 登録モデルとスロットの割り当て (docs/model-registry.md) |
| `~/.localllm/mcp-servers.json` | ユーザーグローバルの MCP サーバー定義 |
| `~/.localllm/skills/` / `agents/` | スキル (組み込みと利用者の同居) / 利用者のエージェント定義 |
| `~/.localllm/history.jsonl` | 入力欄の ↑↓ 履歴 (作業フォルダごと。docs/prompt-history-resume.md) |
| `~/.localllm/usage/` | `/cost` の使用量の記録 |
| `~/.localllm/pricing.json` / `image-pricing.json` | 単価の追加・上書き (未登録のモデルは cost 0 で計上) |
| `~/.localllm/checkpoints/` | 自動チェックポイントのシャドウ Git |
| `~/.localllm/worktrees/` | sub-agent の managed worktree |
