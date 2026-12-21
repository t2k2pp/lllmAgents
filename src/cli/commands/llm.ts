/**
 * /llm — mcp_model_selector (ローカル LLM の起動管理サーバー) でモデルを選ぶ。 設計: docs/model-selector-integration.md §3
 *
 * - `/llm`                               モデルの一覧・メモリ・ホーム・計画に沿った切り替えの状態
 * - `/llm presets`                       選べる用途とプリセット
 * - `/llm use <用途かプリセット> [--replace]` 起動を待ってメインにする (設定に保存。 /model と同じ反映の仕方)
 * - `/llm stop <ID> [--force]`           停止
 * - `/llm route on|off`                  計画に沿った切り替えの入切
 */
import chalk from "chalk";
import { describeEndpoint } from "../../agent/model-drift.js";
import { adoptInstanceAsMain, findInstanceFor } from "../../model-selector/main-endpoint.js";
import { SelectorApiError, type SelectorInstance } from "../../model-selector/selector-client.js";
import type { ReplCommandContext, ReplCommandDef } from "./types.js";

function describeInstance(i: SelectorInstance): string {
  const use = i.busy
    ? "推論中"
    : i.lastUsedAt
      ? `最終利用 ${new Date(i.lastUsedAt).toLocaleString("ja-JP")}`
      : "利用の記録なし";
  const state = i.state === "ready" ? use : i.state;
  const purposes = i.purposes.length > 0 ? ` 用途: ${i.purposes.join(", ")}` : "";
  return `    ${i.id}  [${state}]  ${i.baseUrl}  ${i.gpuGiB ?? "-"} GiB  ${i.managed ? i.label : (i.model ?? "")}${purposes}`;
}

async function status(ctx: ReplCommandContext): Promise<void> {
  const router = ctx.agent.getModelRouter();
  if (!router) return;
  const s = await router.client.status();
  const m = s.memory;
  console.log(chalk.bold(`  管理サーバー: ${router.client.url}`));
  console.log(
    `  GPU: 使用 ${m.gpuUsedGiB} / ${m.gpuTotalGiB} GiB (起動に使える量 ${m.gpuAvailableGiB} GiB)  RAM の空き ${m.ramAvailableGiB} GiB`,
  );
  console.log(s.instances.length > 0 ? s.instances.map(describeInstance).join("\n") : "    起動中のモデルはありません");
  const home = findInstanceFor(ctx.config.mainLLM, s.instances, router.client.url);
  console.log(`  ホーム (メイン): ${describeEndpoint(ctx.config.mainLLM)}${home ? ` (${home.id})` : ""}`);
  const active = router.activeRoute;
  console.log(
    `  計画に沿った切り替え: ${router.enabled ? "入" : "切"}${active ? ` / 今は ${active.purpose} (${active.label})` : ""}` +
      (router.purposes.length > 0
        ? `  用途: ${router.purposes.join(", ")}`
        : "  (用途の一覧を起動時に取得できなかったため、ToDo に用途を書けません)"),
  );
}

async function presets(ctx: ReplCommandContext): Promise<void> {
  const router = ctx.agent.getModelRouter();
  if (!router) return;
  for (const p of await router.client.presets()) {
    const note = !p.available
      ? `起動不可: ${p.reason}`
      : (p.instance?.state ?? (p.fitsNow ? "起動できる" : "メモリ不足"));
    const purposes = p.purposes.length > 0 ? `  用途: ${p.purposes.join(", ")}` : "";
    console.log(`    ${p.id}  ${p.memoryGiB ?? "-"} GiB  [${note}]  ${p.label}${purposes}`);
  }
}

async function use(ctx: ReplCommandContext, name: string | undefined, replace: boolean): Promise<void> {
  const router = ctx.agent.getModelRouter();
  if (!router) return;
  if (!name) {
    console.log(chalk.yellow("  使い方: /llm use <用途かプリセット> [--replace]"));
    return;
  }
  if (!ctx.applyMainLLMEndpoint) {
    console.log(chalk.yellow("  この画面ではメインの LLM を替えられません"));
    return;
  }
  const client = router.client;
  const purposes = await client.purposes();
  const target = Object.hasOwn(purposes, name) ? { purpose: name } : { preset: name };
  // --replace: 前のメインのモデルを止めてから起動する (メモリを空けるため)
  const previous = findInstanceFor(ctx.config.mainLLM, (await client.status()).instances, client.url);
  const replaceIds = replace && previous?.managed ? [previous.id] : [];
  if (replace && replaceIds.length === 0)
    console.log(chalk.dim("  今のメインは管理サーバーが起動したモデルではないので、止めずに進めます"));

  const started = await client.start({ ...target, ...(replaceIds.length > 0 ? { replace: replaceIds } : {}) });
  if (started.stopped.length > 0) console.log(chalk.dim(`  停止: ${started.stopped.join(", ")}`));
  let inst = started.instance;
  if (inst.state === "starting") {
    console.log(chalk.dim(`  ${inst.label} を起動しています…`));
    inst = await client.waitReady(inst.id, {
      onWait: (s) => {
        if (s > 0 && s % 30 < 3) console.log(chalk.dim(`  起動を待っています (${s} 秒)`));
      },
    });
  }
  if (inst.state !== "ready") {
    console.log(chalk.red(`  起動できませんでした (${inst.state})`));
    if (inst.error) console.log(chalk.dim(`  ${inst.error.replaceAll("\n", "\n  ")}`));
    return;
  }
  adoptInstanceAsMain(ctx.config, inst);
  ctx.saveConfig();
  if (await ctx.applyMainLLMEndpoint()) {
    console.log(
      chalk.green(
        `  メインの LLM を ${inst.label} にしました (${inst.baseUrl}、1 スロット ${Math.round((inst.contextPerSlot ?? 0) / 1024)}K)`,
      ),
    );
  }
}

export const llmCommand: ReplCommandDef = {
  name: "/llm",
  summary: "管理サーバーでローカル LLM を選ぶ・起動する・止める",
  completions: [
    { command: "/llm", description: "モデルの一覧・メモリ・計画に沿った切り替えの状態" },
    { command: "/llm presets", description: "選べる用途とプリセット" },
    {
      command: "/llm use",
      description: "用途かプリセットのモデルを起動してメインにする (--replace で前のモデルを止める)",
      needsArg: true,
    },
    { command: "/llm stop", description: "モデルを止める (--force で推論中でも止める)", needsArg: true },
    { command: "/llm route on", description: "計画 (ToDo の用途) に沿ったモデルの切り替えを入れる" },
    { command: "/llm route off", description: "計画に沿ったモデルの切り替えを切る" },
  ],
  async handler(ctx, args) {
    const router = ctx.agent.getModelRouter();
    if (!router) {
      console.log(
        chalk.yellow(
          "  管理サーバーが設定されていません。 config.json に modelSelector を設定してください (docs/model-selector-integration.md §4)",
        ),
      );
      return;
    }
    const [sub, target, ...rest] = args;
    const flags = new Set([target, ...rest].filter((a) => a?.startsWith("--")));
    const name = target?.startsWith("--") ? undefined : target;
    try {
      switch (sub) {
        case undefined:
        case "status":
          return await status(ctx);
        case "presets":
          return await presets(ctx);
        case "use":
          return await use(ctx, name, flags.has("--replace"));
        case "stop":
          if (!name) return void console.log(chalk.yellow("  使い方: /llm stop <ID> [--force]"));
          await router.client.stop(name, flags.has("--force"));
          return void console.log(chalk.green(`  停止しました: ${name}`));
        case "route":
          if (target !== "on" && target !== "off") return void console.log(chalk.yellow("  使い方: /llm route on|off"));
          router.enabled = target === "on";
          ctx.config.modelSelector = {
            ...(ctx.config.modelSelector ?? { url: router.client.url }),
            planRouting: router.enabled,
          };
          ctx.saveConfig();
          return void console.log(
            chalk.green(`  計画に沿った切り替えを${router.enabled ? "入れ" : "切り"}ました (設定に保存)`),
          );
        default:
          console.log(chalk.yellow(`  /llm の引数が分かりません: ${sub} (status / presets / use / stop / route)`));
      }
    } catch (e) {
      const message = e instanceof SelectorApiError ? e.message : String(e);
      console.log(chalk.red(`  ${message}`));
    }
  },
};
