import { readFileSync } from "node:fs";

/**
 * mcp_model_selector (ローカル LLM の起動管理サーバー) の HTTP API。
 * 設計: docs/model-selector-integration.md
 */

export interface SelectorInstance {
  id: string;
  preset: string | null;
  label: string;
  purposes: string[];
  state: "starting" | "ready" | "stopping" | "failed";
  managed: boolean;
  engine: "llamacpp" | "gufo" | "vllm";
  baseUrl: string;
  port: number;
  model: string | null;
  contextPerSlot: number | null;
  parallel: number | null;
  busy: boolean | null;
  lastUsedAt: string | null;
  gpuGiB: number | null;
  error: string | null;
}

export interface SelectorPreset {
  id: string;
  label: string;
  description: string;
  purposes: string[];
  available: boolean;
  reason?: string;
  memoryGiB?: number;
  fitsNow?: boolean;
  instance: { state: string; baseUrl: string } | null;
}

export interface SelectorStatus {
  memory: { gpuTotalGiB: number; gpuUsedGiB: number; gpuAvailableGiB: number; ramAvailableGiB: number };
  purposes: Record<string, string>;
  instances: SelectorInstance[];
}

export interface StartResult {
  alreadyRunning: boolean;
  stopped: string[];
  instance: SelectorInstance;
}

/** 管理サーバーが返したエラー。 code は "insufficient_memory" など */
export class SelectorApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** 平文・env:VAR・file:/path のどれか */
export function resolveSelectorToken(token: string | undefined): string {
  if (!token) throw new Error("modelSelector.token が設定されていません");
  if (token.startsWith("env:")) {
    const v = process.env[token.slice(4)];
    if (!v) throw new Error(`環境変数 ${token.slice(4)} がありません (modelSelector.token)`);
    return v.trim();
  }
  if (token.startsWith("file:")) return readFileSync(token.slice(5), "utf8").trim();
  return token;
}

/** config.modelSelector から作る。 設定が無ければ null。 トークンを読めなければ知らせて null */
export function createSelectorClient(config: {
  modelSelector?: { url: string; token?: string };
}): SelectorClient | null {
  const s = config.modelSelector;
  if (!s?.url) return null;
  try {
    return new SelectorClient(s.url, resolveSelectorToken(s.token));
  } catch (e) {
    console.warn(`  モデルの管理サーバーを使えません: ${(e as Error).message}`);
    return null;
  }
}

export class SelectorClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  get url(): string {
    return this.baseUrl;
  }

  private async call<T>(method: string, path: string, body?: unknown, timeoutMs = 15_000): Promise<T> {
    let res: Response;
    try {
      res = await fetch(new URL(`/api/v1/${path}`, this.baseUrl), {
        method,
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (e) {
      throw new SelectorApiError(
        "unreachable",
        `管理サーバー (${this.baseUrl}) につながりません: ${(e as Error).message}`,
        0,
      );
    }
    const data = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
    if (!res.ok) {
      throw new SelectorApiError(
        data.error?.code ?? "http_error",
        data.error?.message ?? `HTTP ${res.status}`,
        res.status,
      );
    }
    return data as T;
  }

  status(): Promise<SelectorStatus> {
    return this.call("GET", "status");
  }

  async presets(): Promise<SelectorPreset[]> {
    return (await this.call<{ presets: SelectorPreset[] }>("GET", "presets", undefined, 60_000)).presets;
  }

  async purposes(timeoutMs?: number): Promise<Record<string, string>> {
    return (await this.call<{ purposes: Record<string, string> }>("GET", "purposes", undefined, timeoutMs)).purposes;
  }

  /** 起動を頼む。 準備完了は待たない (waitReady で待つ) */
  start(req: { preset?: string; purpose?: string; replace?: string[] }): Promise<StartResult> {
    return this.call("POST", "instances", { ...req, wait: 0 }, 60_000);
  }

  instance(id: string, waitSeconds = 0): Promise<SelectorInstance> {
    return this.call(
      "GET",
      `instances/${encodeURIComponent(id)}?wait=${waitSeconds}`,
      undefined,
      (waitSeconds + 15) * 1000,
    );
  }

  async stop(id: string, force = false): Promise<void> {
    await this.call("DELETE", `instances/${encodeURIComponent(id)}${force ? "?force=true" : ""}`, undefined, 60_000);
  }

  /**
   * 準備完了・失敗のどちらかまで待つ。 1 回の要求を長く開かないよう、 短く区切って待つ。
   * shouldStop が true を返したら、 起動は続けたまま待つのをやめる。
   */
  async waitReady(
    id: string,
    opts: { timeoutMs?: number; shouldStop?: () => boolean; onWait?: (seconds: number) => void } = {},
  ): Promise<SelectorInstance> {
    const started = Date.now();
    const deadline = started + (opts.timeoutMs ?? 900_000);
    for (;;) {
      const inst = await this.instance(id, 2);
      if (inst.state !== "starting") return inst;
      if (opts.shouldStop?.() || Date.now() >= deadline) return inst;
      opts.onWait?.(Math.round((Date.now() - started) / 1000));
    }
  }
}
