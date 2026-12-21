import type { LLMEndpoint } from "../config/types.js";
import type { LLMProvider } from "../providers/base-provider.js";
import type { TodoItem } from "../tools/definitions/todo-write.js";
import { type SelectorClient, type SelectorInstance, SelectorApiError } from "./selector-client.js";

/**
 * 計画 (ToDo の用途) に沿ったモデルの切り替え。 設計: docs/model-selector-integration.md §2
 *
 * 切り替えはハーネスが決める。 モデルには選ばせない。 ホームへ戻るのは仕組みで保証する。
 */

/** 本体の呼び出しの直前に使う用途を決める (§2.1)。 null はホーム */
export function decideRoute(
  todos: readonly TodoItem[],
  firstCallOfRequest: boolean,
): { purpose: string; todoId: string } | null {
  if (firstCallOfRequest) return null;
  const step = todos.find((t) => t.status === "in_progress" && t.purpose);
  return step?.purpose && step.id ? { purpose: step.purpose, todoId: step.id } : null;
}

function sameServer(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  try {
    const x = new URL(a);
    const y = new URL(b);
    const loop = (h: string) => (["localhost", "127.0.0.1", "[::1]"].includes(h) ? "loopback" : h);
    return loop(x.hostname) === loop(y.hostname) && x.port === y.port;
  } catch {
    return false;
  }
}

/** 会話の量が切り替え先の枠のこの割合を超えたら切り替えない (§2.3) */
export const MAX_CONTEXT_RATIO = 0.8;

/** AgentLoop が ModelRouter に見せるもの */
export interface RouteHost {
  /** 今の会話の量 (直近の本体呼び出しのプロンプトのトークン数) */
  conversationTokens(): number;
  /** 本体とサブエージェントの接続先を替える。 枠の検査に通らなければ例外 */
  switchTo(provider: LLMProvider, endpoint: LLMEndpoint): void;
  aborted(): boolean;
  /** 利用者に 1 行で知らせる */
  say(message: string, level: "info" | "warn"): void;
  /** 起動待ちの表示。 null で消す */
  waiting(message: string | null): void;
}

interface Active {
  purpose: string;
  instanceId: string;
  label: string;
}

export interface ModelRouterOptions {
  client: SelectorClient;
  createProvider: (endpoint: LLMEndpoint) => LLMProvider;
  /** 起動時に取得した用途の一覧。 セッションの途中では変えない (§2.5) */
  purposes: string[];
  enabled: boolean;
}

export class ModelRouter {
  private home: { endpoint: LLMEndpoint; provider: LLMProvider } | null = null;
  private active: Active | null = null;
  /** この依頼で切り替えに失敗した「項目 ID:用途」。 同じ項目では繰り返し試さない */
  private failed = new Set<string>();
  /** この依頼で先に起動を頼んだ用途 */
  private prestarted = new Set<string>();
  enabled: boolean;

  constructor(private readonly opts: ModelRouterOptions) {
    this.enabled = opts.enabled;
  }

  get purposes(): string[] {
    return this.opts.purposes;
  }

  get client(): SelectorClient {
    return this.opts.client;
  }

  /** 今どの用途のモデルで動いているか。 ホームなら null */
  get activeRoute(): Active | null {
    return this.active;
  }

  /** ホーム (メインの LLM) を記録する。 起動時と /llm use・/model での変更時に呼ぶ */
  setHome(endpoint: LLMEndpoint, provider: LLMProvider): void {
    this.home = { endpoint, provider };
    this.active = null;
  }

  /** 新しい依頼の始まり。 失敗の記録を消す (次の依頼ではもう一度試す) */
  beginRequest(): void {
    this.failed.clear();
    this.prestarted.clear();
  }

  /**
   * 切り替え先のモデルが ToDo に書いた用途を、 今の用途に置き換える (§2.2)。
   * ホームで動いているときは書かれたとおり。 知らない用途は捨てる。
   */
  effectivePurpose(requested: string | undefined): string | undefined {
    if (this.active) return this.active.purpose;
    return requested && this.opts.purposes.includes(requested) ? requested : undefined;
  }

  /** ホームへ戻す。 依頼の終わり・一時停止の前に呼ぶ */
  restoreHome(host: Pick<RouteHost, "switchTo" | "say">): void {
    if (!this.active || !this.home) return;
    const from = this.active;
    this.active = null;
    try {
      host.switchTo(this.home.provider, this.home.endpoint);
    } catch (e) {
      // ホームは元々動いていた組なので通常は失敗しない。 失敗したら知らせるだけにする
      host.say(`ホームのモデルへ戻せませんでした: ${(e as Error).message}`, "warn");
      return;
    }
    host.say(`⇄ ${from.label} からホームのモデルへ戻りました`, "info");
  }

  /** 本体の呼び出しの直前に呼ぶ */
  async beforeMainCall(host: RouteHost, todos: readonly TodoItem[], firstCallOfRequest: boolean): Promise<void> {
    if (!this.enabled || !this.home) return;
    const route = decideRoute(todos, firstCallOfRequest);
    if (route === null) {
      this.restoreHome(host);
    } else if (route.purpose !== this.active?.purpose && !this.failed.has(`${route.todoId}:${route.purpose}`)) {
      if (!(await this.switchToPurpose(host, route.purpose, todos.find((t) => t.id === route.todoId)?.content ?? ""))) {
        this.failed.add(`${route.todoId}:${route.purpose}`);
      }
    }
    this.prestart(todos);
  }

  /** 用途付きの pending 項目のモデルを、 裏で先に起動しておく (§2.4) */
  private prestart(todos: readonly TodoItem[]): void {
    for (const t of todos) {
      const p = t.purpose;
      if (t.status !== "pending" || !p || p === this.active?.purpose || this.prestarted.has(p)) continue;
      this.prestarted.add(p);
      // 起動済みなら何もしない。 メモリ不足などで起動できなくても、 切り替えのときにもう一度判断する
      this.opts.client.start({ purpose: p }).catch(() => {});
    }
  }

  private async switchToPurpose(host: RouteHost, purpose: string, step: string): Promise<boolean> {
    const skip = (why: string) => {
      host.say(`⇄ 「${step}」を ${purpose} のモデルで進める予定でしたが、今のモデルで続けます: ${why}`, "warn");
      return false;
    };
    let inst: SelectorInstance;
    try {
      inst = (await this.opts.client.start({ purpose })).instance;
      if (inst.state === "starting") {
        inst = await this.opts.client.waitReady(inst.id, {
          shouldStop: () => host.aborted(),
          onWait: (s) => host.waiting(`${purpose} のモデル (${inst.label}) を起動中… ${s} 秒`),
        });
      }
    } catch (e) {
      return skip(e instanceof SelectorApiError ? e.message : String(e));
    } finally {
      host.waiting(null);
    }
    if (host.aborted()) return false;
    // 用途のモデルがホームと同じサーバーなら、 切り替えずにホームのまま進める
    if (sameServer(inst.baseUrl, this.home?.endpoint.baseUrl)) return true;
    if (inst.state !== "ready")
      return skip(`モデルを起動できませんでした (${inst.error?.split("\n")[0] ?? inst.state})`);
    if (!inst.model) return skip("モデル名を取得できませんでした");

    const window = inst.contextPerSlot ?? 0;
    const used = host.conversationTokens();
    if (window > 0 && used > window * MAX_CONTEXT_RATIO) {
      return skip(
        `会話 (約 ${Math.round(used / 1000)}K トークン) が、切り替え先の枠 ${Math.round(window / 1000)}K の 8 割を超えます`,
      );
    }
    // サンプリングはホームのものを引き継がない (§2.6)
    const endpoint: LLMEndpoint = {
      providerType: inst.engine,
      baseUrl: inst.baseUrl,
      model: inst.model,
      ...(window > 0 ? { contextWindow: window } : {}),
    };
    try {
      host.switchTo(this.opts.createProvider(endpoint), endpoint);
    } catch (e) {
      return skip((e as Error).message);
    }
    this.active = { purpose, instanceId: inst.id, label: inst.label };
    host.say(`⇄ 「${step}」を ${purpose} のモデル (${inst.label}) で進めます`, "info");
    return true;
  }
}
