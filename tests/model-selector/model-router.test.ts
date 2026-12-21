import { afterEach, describe, expect, it, vi } from "vitest";
import type { LLMEndpoint } from "../../src/config/types.js";
import { adoptInstanceAsMain, findInstanceFor } from "../../src/model-selector/main-endpoint.js";
import { decideRoute, ModelRouter, type RouteHost } from "../../src/model-selector/model-router.js";
import type { SelectorClient, SelectorInstance } from "../../src/model-selector/selector-client.js";
import type { LLMProvider } from "../../src/providers/base-provider.js";
import {
  clearTodos,
  disableTodoPurposes,
  enableTodoPurposes,
  getTodos,
  type TodoItem,
  todoAppendTool,
} from "../../src/tools/definitions/todo-write.js";

const HOME: LLMEndpoint = {
  providerType: "gufo",
  baseUrl: "http://llm.local:9201",
  model: "home-model",
  contextWindow: 131072,
};

function instance(over: Partial<SelectorInstance> = {}): SelectorInstance {
  return {
    id: "nemochonk",
    preset: "nemochonk",
    label: "NemoChonk",
    purposes: ["design"],
    state: "ready",
    managed: true,
    engine: "gufo",
    baseUrl: "http://llm.local:9202",
    port: 9202,
    model: "nemo",
    contextPerSlot: 131072,
    parallel: 2,
    busy: false,
    lastUsedAt: null,
    gpuGiB: 60,
    error: null,
    ...over,
  };
}

function setup(opts: { inst?: Partial<SelectorInstance>; startError?: Error; tokens?: number } = {}) {
  const start = vi.fn(async () => {
    if (opts.startError) throw opts.startError;
    return { alreadyRunning: true, stopped: [], instance: instance(opts.inst) };
  });
  const client = {
    start,
    waitReady: vi.fn(async () => instance({ ...opts.inst, state: "ready" })),
  } as unknown as SelectorClient;
  const router = new ModelRouter({
    client,
    createProvider: (e) => ({ name: e.model }) as unknown as LLMProvider,
    purposes: ["chat", "design", "coding"],
    enabled: true,
  });
  const homeProvider = { name: "home" } as unknown as LLMProvider;
  router.setHome(HOME, homeProvider);
  const current: { endpoint: LLMEndpoint } = { endpoint: HOME };
  const said: string[] = [];
  const host: RouteHost = {
    conversationTokens: () => opts.tokens ?? 1000,
    switchTo: (_p, e) => {
      current.endpoint = e;
    },
    aborted: () => false,
    say: (m) => void said.push(m),
    waiting: () => {},
  };
  return { router, host, current, said, start };
}

const todo = (status: TodoItem["status"], purpose?: string, id = "t1"): TodoItem => ({
  id,
  content: "設計する",
  status,
  ...(purpose ? { purpose } : {}),
});

afterEach(() => {
  clearTodos();
  disableTodoPurposes();
});

describe("decideRoute", () => {
  it("依頼の最初の呼び出しはホーム", () => {
    expect(decideRoute([todo("in_progress", "design")], true)).toBeNull();
  });
  it("用途付きの in_progress 項目があれば、その用途", () => {
    expect(decideRoute([todo("pending", "coding", "a"), todo("in_progress", "design", "b")], false)).toEqual({
      purpose: "design",
      todoId: "b",
    });
  });
  it("pending・完了・用途なしでは切り替えない", () => {
    expect(
      decideRoute([todo("pending", "design"), todo("completed", "design"), todo("in_progress")], false),
    ).toBeNull();
  });
});

describe("ModelRouter", () => {
  it("計画どおりに切り替え、項目が終われば戻る", async () => {
    const { router, host, current } = setup();
    await router.beforeMainCall(host, [todo("in_progress", "design")], false);
    expect(current.endpoint).toMatchObject({
      providerType: "gufo",
      baseUrl: "http://llm.local:9202",
      model: "nemo",
      contextWindow: 131072,
    });
    expect(current.endpoint.temperature).toBeUndefined();
    await router.beforeMainCall(host, [todo("completed", "design")], false);
    expect(current.endpoint).toBe(HOME);
    expect(router.activeRoute).toBeNull();
  });

  it("依頼の終わりの restoreHome で必ず戻る", async () => {
    const { router, host, current } = setup();
    await router.beforeMainCall(host, [todo("in_progress", "design")], false);
    router.restoreHome(host);
    expect(current.endpoint).toBe(HOME);
  });

  it("次の依頼の最初の呼び出しは、項目が in_progress のままでもホーム", async () => {
    const { router, host, current } = setup();
    await router.beforeMainCall(host, [todo("in_progress", "design")], false);
    router.beginRequest();
    await router.beforeMainCall(host, [todo("in_progress", "design")], true);
    expect(current.endpoint).toBe(HOME);
  });

  it("起動できなければ今のモデルで続け、同じ項目では繰り返し試さない", async () => {
    const { router, host, current, said, start } = setup({ startError: new Error("メモリ不足") });
    const todos = [todo("in_progress", "design")];
    await router.beforeMainCall(host, todos, false);
    await router.beforeMainCall(host, todos, false);
    expect(current.endpoint).toBe(HOME);
    expect(start).toHaveBeenCalledTimes(1);
    expect(said.join()).toContain("今のモデルで続けます");
    router.beginRequest();
    await router.beforeMainCall(host, todos, false);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("会話が切り替え先の枠の 8 割を超えるなら切り替えない", async () => {
    const { router, host, current, said } = setup({ tokens: 110_000 });
    await router.beforeMainCall(host, [todo("in_progress", "design")], false);
    expect(current.endpoint).toBe(HOME);
    expect(said.join()).toContain("8 割");
  });

  it("切り替えを切っていれば何もしない", async () => {
    const { router, host, current, start } = setup();
    router.enabled = false;
    await router.beforeMainCall(host, [todo("in_progress", "design")], false);
    expect(current.endpoint).toBe(HOME);
    expect(start).not.toHaveBeenCalled();
  });

  it("用途のモデルがホームと同じサーバーなら、切り替えず表示もしない", async () => {
    const { router, host, current, said } = setup({ inst: { baseUrl: "http://127.0.0.1:9201", port: 9201 } });
    router.setHome({ ...HOME, baseUrl: "http://localhost:9201" }, {} as LLMProvider);
    await router.beforeMainCall(host, [todo("in_progress", "coding")], false);
    expect(router.activeRoute).toBeNull();
    expect(said).toEqual([]);
    expect(current.endpoint.baseUrl).toBe("http://llm.local:9201");
  });

  it("用途付きの pending 項目のモデルを、裏で先に起動する (依頼ごとに 1 回)", async () => {
    const { router, host, start } = setup();
    const todos = [todo("pending", "coding")];
    await router.beforeMainCall(host, todos, true);
    await router.beforeMainCall(host, todos, false);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith({ purpose: "coding" });
  });
});

describe("ToDo の用途 (ホームだけが決められる)", () => {
  it("ホームで動いているときは書かれた用途を記録し、知らない用途は捨てる", async () => {
    const { router } = setup();
    enableTodoPurposes(router.purposes, (r) => router.effectivePurpose(r));
    await todoAppendTool.execute({
      items: [
        { content: "設計", status: "pending", purpose: "design" },
        { content: "x", status: "pending", purpose: "unknown" },
      ],
    });
    expect(getTodos().map((t) => t.purpose)).toEqual(["design", undefined]);
    const props = (
      todoAppendTool.definition.function.parameters as {
        properties: { items: { items: { properties: Record<string, { enum?: string[] }> } } };
      }
    ).properties.items.items.properties;
    expect(props.purpose?.enum).toEqual(["chat", "design", "coding"]);
  });

  it("切り替え先のモデルが書いた用途は、今の用途に置き換える", async () => {
    const { router, host } = setup();
    enableTodoPurposes(router.purposes, (r) => router.effectivePurpose(r));
    await router.beforeMainCall(host, [todo("in_progress", "design")], false);
    await todoAppendTool.execute({
      items: [
        { content: "細かい作業", status: "pending", purpose: "coding" },
        { content: "用途なし", status: "pending" },
      ],
    });
    expect(getTodos().map((t) => t.purpose)).toEqual(["design", "design"]);
  });
});

describe("メインの接続先の書き換え", () => {
  it("どのモデルかを、ポートとホスト名で見つける", () => {
    const list = [instance({ id: "a", port: 9201 }), instance({ id: "b", port: 9202 })];
    expect(findInstanceFor(HOME, list, "http://llm.local:9300")?.id).toBe("a");
    expect(findInstanceFor({ ...HOME, baseUrl: "http://127.0.0.1:9202" }, list, "http://llm.local:9300")?.id).toBe("b");
    expect(findInstanceFor({ ...HOME, baseUrl: "http://other:9201" }, list, "http://llm.local:9300")).toBeUndefined();
  });

  it("サンプリングの設定は引き継がず、画像の設定は残す。最後のプリセットを覚える", () => {
    const config = {
      mainLLM: { ...HOME, temperature: 0.2, top_k: 5, description: "古いモデル", vision: "off" as const },
      modelSelector: { url: "http://llm.local:9300" },
    } as unknown as Parameters<typeof adoptInstanceAsMain>[0];
    adoptInstanceAsMain(config, instance());
    expect(config.mainLLM).toEqual({
      providerType: "gufo",
      baseUrl: "http://llm.local:9202",
      model: "nemo",
      contextWindow: 131072,
      description: "NemoChonk",
      vision: "off",
    });
    expect(config.modelSelector?.lastPreset).toBe("nemochonk");
  });
});
