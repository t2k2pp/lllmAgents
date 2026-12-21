import type { Config, LLMEndpoint } from "../config/types.js";
import type { SelectorInstance } from "./selector-client.js";

/**
 * 管理サーバーのモデルをメインの LLM にするときの、 設定の書き換え。
 * /llm use と起動時の確認で同じものを使い、 /model と同じく設定に保存してから反映する
 * (設定と実行中をずらさない。 docs/model-apply-immediacy.md)。
 */

/** サンプリングの設定はモデルごとに違うので引き継がない */
const MODEL_SPECIFIC_KEYS = ["temperature", "top_p", "top_k", "repetition_penalty", "description", "apiKey"] as const;

export function endpointFromInstance(inst: SelectorInstance): LLMEndpoint {
  if (!inst.model) throw new Error(`「${inst.id}」のモデル名を取得できません`);
  return {
    providerType: inst.engine,
    baseUrl: inst.baseUrl,
    model: inst.model,
    ...(inst.contextPerSlot ? { contextWindow: inst.contextPerSlot } : {}),
  };
}

/** config.mainLLM を書き換える。 保存と反映は呼び出し側で行う */
export function adoptInstanceAsMain(config: Config, inst: SelectorInstance): void {
  const kept: LLMEndpoint = { ...config.mainLLM };
  for (const k of MODEL_SPECIFIC_KEYS) delete kept[k];
  config.mainLLM = { ...kept, ...endpointFromInstance(inst), description: inst.label };
  if (config.modelSelector && inst.preset) config.modelSelector.lastPreset = inst.preset;
}

/** 接続先が管理サーバーのどのモデルか。 ポートと、 ホスト名 (管理サーバーと同じか localhost) で見る */
export function findInstanceFor(
  endpoint: LLMEndpoint,
  instances: SelectorInstance[],
  selectorUrl: string,
): SelectorInstance | undefined {
  if (!endpoint.baseUrl) return undefined;
  let url: URL;
  try {
    url = new URL(endpoint.baseUrl);
  } catch {
    return undefined;
  }
  const local = new Set(["localhost", "127.0.0.1", "[::1]", new URL(selectorUrl).hostname]);
  if (!local.has(url.hostname)) return undefined;
  return instances.find((i) => String(i.port) === url.port && i.state !== "failed");
}
