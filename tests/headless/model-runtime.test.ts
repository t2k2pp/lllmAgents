import { describe, expect, it, vi } from "vitest";
import { getDefaultConfig, type Config } from "../../src/config/types.js";
import { inspectHeadlessStatus, resolveHeadlessModel } from "../../src/headless/model-runtime.js";
import type { LLMProvider } from "../../src/providers/base-provider.js";

function makeProviderStub(connected = true): LLMProvider {
  return {
    providerType: "ollama",
    testConnection: vi.fn(async () => connected),
    listModels: vi.fn(async () => []),
    getModelInfo: vi.fn(async () => ({ name: "qwen3.5:27b", contextLength: 131072 })),
    chat: vi.fn() as unknown as LLMProvider["chat"],
    chatWithTools: vi.fn() as unknown as LLMProvider["chatWithTools"],
    supportsVision: vi.fn(async () => false),
    chatWithVision: vi.fn() as unknown as LLMProvider["chatWithVision"],
  };
}

function makeConfig(overrides: Partial<Config["mainLLM"]> = {}): Config {
  const cfg = getDefaultConfig();
  cfg.mainLLM = {
    providerType: "ollama",
    baseUrl: "http://127.0.0.1:11434",
    model: "qwen3.5:27b",
    contextWindow: 131072,
    ...overrides,
  };
  return cfg;
}

describe("headless model-runtime", () => {
  it("設定ファイルが無いときは CONFIG_MISSING で即失敗する", () => {
    const res = resolveHeadlessModel(undefined, {
      configExists: () => false,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("CONFIG_MISSING");
      expect(res.error.recovery).toContain("--setup");
    }
  });

  it("mainLLM.model が空のときは MODEL_UNAVAILABLE で即失敗する", () => {
    const res = resolveHeadlessModel(undefined, {
      configExists: () => true,
      loadConfig: () => makeConfig({ model: "" }),
      reconcileSlotsFromConfig: () => {},
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("MODEL_UNAVAILABLE");
    }
  });

  it("暗号化 apiKey のときは合言葉プロンプトを出さず MODEL_UNAVAILABLE を返す", () => {
    const res = resolveHeadlessModel(undefined, {
      configExists: () => true,
      loadConfig: () =>
        makeConfig({
          providerType: "anthropic",
          model: "claude-sonnet-4-6",
          apiKey: "encrypted:salt:iv:tag:cipher",
        }),
      reconcileSlotsFromConfig: () => {},
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("MODEL_UNAVAILABLE");
      expect(res.error.message).toContain("暗号化");
    }
  });

  it("未知の modelRef が指定されたときは main へフォールバックせず MODEL_UNAVAILABLE で失敗する", () => {
    const res = resolveHeadlessModel("unknown-slot", {
      configExists: () => true,
      loadConfig: () => makeConfig(),
      reconcileSlotsFromConfig: () => {},
      resolveModelRef: () => undefined,
      listEntries: () => [
        {
          id: "e1",
          name: "ollama:qwen3.5:27b",
          endpoint: makeConfig().mainLLM,
          createdAt: "2026-12-12T00:00:00Z",
          lastUsedAt: "2026-12-12T00:00:00Z",
        },
      ],
      getSlots: () => ({ main: "e1" }),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("MODEL_UNAVAILABLE");
      expect(res.error.message).toContain("unknown-slot");
      expect(res.error.recovery).toContain("main(qwen3.5:27b)");
    }
  });

  it("modelRef 指定あり/なし双方で正常にプロバイダを解決する", () => {
    const provider = makeProviderStub(true);
    const cfg = makeConfig();
    const resMain = resolveHeadlessModel(undefined, {
      configExists: () => true,
      loadConfig: () => cfg,
      reconcileSlotsFromConfig: () => {},
      createProvider: () => provider,
    });
    expect(resMain.ok).toBe(true);

    const resSlot = resolveHeadlessModel("second", {
      configExists: () => true,
      loadConfig: () => cfg,
      reconcileSlotsFromConfig: () => {},
      resolveModelRef: (ref) =>
        ref === "second"
          ? {
              provider,
              model: "qwen3:8b",
              endpoint: { ...cfg.mainLLM, model: "qwen3:8b" },
              entryId: "e2",
              slot: "second",
              label: "second-model",
            }
          : undefined,
    });
    expect(resSlot.ok).toBe(true);
    if (resSlot.ok) {
      expect(resSlot.model).toBe("qwen3:8b");
    }
  });

  it("inspectHeadlessStatus は未設定時・probe 成功/失敗を正しく報告する", async () => {
    const unconfigured = await inspectHeadlessStatus(
      { probe: true },
      { running: false, pending: 0 },
      { configExists: () => false },
    );
    expect(unconfigured.configured).toBe(false);
    expect(unconfigured.probe?.ok).toBe(false);

    const cfg = makeConfig();
    const statusOk = await inspectHeadlessStatus(
      { probe: true },
      { running: true, pending: 1 },
      {
        configExists: () => true,
        loadConfig: () => cfg,
        reconcileSlotsFromConfig: () => {},
        createProvider: () => makeProviderStub(true),
        listEntries: () => [
          {
            id: "e1",
            name: "main-local",
            endpoint: cfg.mainLLM,
            createdAt: "2026-12-12T00:00:00Z",
            lastUsedAt: "2026-12-12T00:00:00Z",
          },
        ],
        getSlots: () => ({ main: "e1" }),
      },
    );
    expect(statusOk.configured).toBe(true);
    expect(statusOk.probe).toEqual({ ok: true });
    expect(statusOk.slots).toHaveLength(1);
    expect(statusOk.queue).toEqual({ running: true, pending: 1 });

    const statusNg = await inspectHeadlessStatus(
      { probe: true },
      { running: false, pending: 0 },
      {
        configExists: () => true,
        loadConfig: () => cfg,
        reconcileSlotsFromConfig: () => {},
        createProvider: () => makeProviderStub(false),
        listEntries: () => [],
        getSlots: () => ({ main: "" }),
      },
    );
    expect(statusNg.probe?.ok).toBe(false);
  });
});
