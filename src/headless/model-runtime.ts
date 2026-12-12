/**
 * ヘッドレス実行用の非対話モデル解決・ステータス検査モジュール。
 * 対話プロンプトや暗黙フォールバックを一切行わず、未設定・未解決時は即座に失敗理由を返す。
 */

import { configExists, loadConfig } from "../config/config-manager.js";
import { getSlots, listEntries, reconcileSlotsFromConfig } from "../config/model-registry.js";
import { resolveModelRef } from "../config/model-resolver.js";
import type { Config, LLMEndpoint, LLMRegistryEntry, LLMSlotAssignments } from "../config/types.js";
import type { LLMProvider } from "../providers/base-provider.js";
import { createProvider } from "../providers/provider-factory.js";
import { CredentialVault } from "../security/credential-vault.js";
import type { HeadlessError, HeadlessModelSlotInfo, HeadlessStatusOptions, HeadlessStatusResult } from "./types.js";

export interface HeadlessRuntimeDeps {
  configExists: () => boolean;
  loadConfig: () => Config;
  reconcileSlotsFromConfig: (config: Config) => void;
  resolveModelRef: (ref: string) =>
    | {
        provider: LLMProvider;
        model: string;
        endpoint: LLMEndpoint;
        entryId: string;
        slot?: string;
        label: string;
      }
    | undefined;
  createProvider: (endpoint: LLMEndpoint, passphrase?: string) => LLMProvider;
  listEntries: () => LLMRegistryEntry[];
  getSlots: () => LLMSlotAssignments;
}

const DEFAULT_RUNTIME_DEPS: HeadlessRuntimeDeps = {
  configExists,
  loadConfig,
  reconcileSlotsFromConfig,
  resolveModelRef,
  createProvider,
  listEntries,
  getSlots,
};

export type ModelResolutionResult =
  | {
      ok: true;
      provider: LLMProvider;
      model: string;
      endpoint: LLMEndpoint;
      config: Config;
    }
  | {
      ok: false;
      error: HeadlessError;
    };

function mergeDeps(deps?: Partial<HeadlessRuntimeDeps>): HeadlessRuntimeDeps {
  return { ...DEFAULT_RUNTIME_DEPS, ...deps };
}

function collectSlotInfos(deps: HeadlessRuntimeDeps): {
  slots: HeadlessModelSlotInfo[];
  registeredModelsCount: number;
} {
  try {
    const entries = deps.listEntries();
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const assignments = deps.getSlots();
    const slots: HeadlessModelSlotInfo[] = [];

    const pushSlot = (slotName: string, entryId: string | undefined): void => {
      if (!entryId) return;
      const entry = byId.get(entryId);
      if (!entry) return;
      slots.push({
        slot: slotName,
        entryId: entry.id,
        name: entry.name,
        providerType: entry.endpoint.providerType,
        model: entry.endpoint.model,
        ...(entry.endpoint.contextWindow !== undefined ? { contextWindow: entry.endpoint.contextWindow } : {}),
      });
    };

    pushSlot("main", assignments.main);
    pushSlot("second", assignments.second);
    if (assignments.named) {
      for (const [slotName, entryId] of Object.entries(assignments.named).sort(([a], [b]) => a.localeCompare(b))) {
        pushSlot(slotName, entryId);
      }
    }

    return { slots, registeredModelsCount: entries.length };
  } catch {
    return { slots: [], registeredModelsCount: 0 };
  }
}

/**
 * 指定モデル参照（またはメインモデル）を非対話で解決し、プロバイダを生成する。
 * 解決できない場合は暗黙フォールバックせず、原因と回復手順付きで失敗を返す。
 */
export function resolveHeadlessModel(
  modelRef?: string,
  partialDeps?: Partial<HeadlessRuntimeDeps>,
): ModelResolutionResult {
  const deps = mergeDeps(partialDeps);

  if (!deps.configExists()) {
    return {
      ok: false,
      error: {
        code: "CONFIG_MISSING",
        message: "設定ファイル (~/.localllm/config.json) が見つかりません。",
        recovery: "先に `localllm --setup` を実行して利用するモデルを設定してください。",
      },
    };
  }

  let config: Config;
  try {
    config = deps.loadConfig();
  } catch (err) {
    return {
      ok: false,
      error: {
        code: "CONFIG_MISSING",
        message: `設定の読み込みに失敗しました: ${err instanceof Error ? err.message : String(err)}`,
        recovery: "~/.localllm/config.json の内容を確認するか `localllm --setup` を再実行してください。",
      },
    };
  }

  try {
    deps.reconcileSlotsFromConfig(config);
  } catch {
    // レジストリ同期失敗だけでは止めない（config.mainLLM 解決は継続可能）
  }

  const trimmedRef = modelRef?.trim();
  if (trimmedRef) {
    const resolved = deps.resolveModelRef(trimmedRef);
    if (!resolved) {
      const { slots } = collectSlotInfos(deps);
      const slotList = slots.length > 0 ? slots.map((s) => `${s.slot}(${s.model})`).join(", ") : "なし";
      return {
        ok: false,
        error: {
          code: "MODEL_UNAVAILABLE",
          message: `指定されたモデル参照 '${trimmedRef}' を非対話で解決できませんでした（未登録、または暗号化 API キーの復号不可）。`,
          recovery: `利用可能なスロット [${slotList}] または \`localllm_status\` で登録モデルを確認してください。`,
        },
      };
    }
    return {
      ok: true,
      provider: resolved.provider,
      model: resolved.model,
      endpoint: resolved.endpoint,
      config,
    };
  }

  const mainEndpoint = config.mainLLM;
  if (!mainEndpoint?.model?.trim()) {
    return {
      ok: false,
      error: {
        code: "MODEL_UNAVAILABLE",
        message: "メインモデル (mainLLM.model) が設定されていません。",
        recovery: "`localllm --setup` または対話モードの `/models` でメインモデルを設定してください。",
      },
    };
  }

  if (mainEndpoint.apiKey && CredentialVault.isEncrypted(mainEndpoint.apiKey)) {
    return {
      ok: false,
      error: {
        code: "MODEL_UNAVAILABLE",
        message: `メインモデル (${mainEndpoint.providerType}/${mainEndpoint.model}) の API キーは暗号化されており、非対話モードでは合言葉を入力できません。`,
        recovery: "環境変数参照 (`env:VAR_NAME`) へ切り替えるか、復号不要なローカル LLM モデルを指定してください。",
      },
    };
  }

  try {
    const provider = deps.createProvider(mainEndpoint);
    return {
      ok: true,
      provider,
      model: mainEndpoint.model,
      endpoint: mainEndpoint,
      config,
    };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: "MODEL_UNAVAILABLE",
        message: `メインモデルのプロバイダ初期化に失敗しました: ${err instanceof Error ? err.message : String(err)}`,
        recovery: "モデル設定 (~/.localllm/config.json) と接続先サーバー設定を確認してください。",
      },
    };
  }
}

/** 現在のモデル設定・スロット・キュー状態（および任意の疎通確認結果）を返す。 */
export async function inspectHeadlessStatus(
  options: HeadlessStatusOptions = {},
  queueStatus: { running: boolean; pending: number } = { running: false, pending: 0 },
  partialDeps?: Partial<HeadlessRuntimeDeps>,
): Promise<HeadlessStatusResult> {
  const deps = mergeDeps(partialDeps);

  if (!deps.configExists()) {
    return {
      schemaVersion: 1,
      command: "status",
      ok: true,
      configured: false,
      defaultModel: null,
      slots: [],
      registeredModelsCount: 0,
      supportedModes: ["read-only", "edit", "worktree"],
      queue: queueStatus,
      ...(options.probe
        ? {
            probe: {
              ok: false,
              error: "設定ファイル (~/.localllm/config.json) が見つかりません。",
            },
          }
        : {}),
      error: null,
    };
  }

  let config: Config;
  try {
    config = deps.loadConfig();
    try {
      deps.reconcileSlotsFromConfig(config);
    } catch {
      // ignore
    }
  } catch (err) {
    return {
      schemaVersion: 1,
      command: "status",
      ok: false,
      configured: false,
      defaultModel: null,
      slots: [],
      registeredModelsCount: 0,
      supportedModes: ["read-only", "edit", "worktree"],
      queue: queueStatus,
      error: {
        code: "CONFIG_MISSING",
        message: `設定の読み込みに失敗しました: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  const { slots, registeredModelsCount } = collectSlotInfos(deps);
  const defaultModel = config.mainLLM?.model
    ? {
        providerType: config.mainLLM.providerType,
        model: config.mainLLM.model,
        ...(config.mainLLM.contextWindow !== undefined ? { contextWindow: config.mainLLM.contextWindow } : {}),
      }
    : null;

  let probe: { ok: boolean; error?: string } | undefined;
  if (options.probe) {
    const resolved = resolveHeadlessModel(undefined, deps);
    if (!resolved.ok) {
      probe = { ok: false, error: resolved.error.message };
    } else {
      try {
        const connected = await resolved.provider.testConnection();
        probe = connected
          ? { ok: true }
          : {
              ok: false,
              error: `モデルサーバー (${resolved.endpoint.providerType} / ${resolved.model}) に接続できませんでした。`,
            };
      } catch (err) {
        probe = {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  return {
    schemaVersion: 1,
    command: "status",
    ok: true,
    configured: Boolean(defaultModel),
    defaultModel,
    slots,
    registeredModelsCount,
    supportedModes: ["read-only", "edit", "worktree"],
    queue: queueStatus,
    ...(probe ? { probe } : {}),
    error: null,
  };
}
