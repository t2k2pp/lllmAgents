import chalk from "chalk";
import { inquirer, withPrompt } from "../cli/prompt-gate.js";
import type { Config } from "../config/types.js";
import { adoptInstanceAsMain, findInstanceFor } from "./main-endpoint.js";
import { type SelectorClient, SelectorApiError } from "./selector-client.js";

/**
 * 起動時、 メインのモデルにつながらないときの確認 (docs/model-selector-integration.md §5)。
 * 管理サーバーが設定されているときだけ呼ぶ。
 *
 * 戻り値: "changed" = config.mainLLM を書き換えた (呼び出し側が保存し、 provider を作り直す) / "unchanged" = そのまま続ける
 */
export async function ensureMainModelAtStartup(
  config: Config,
  client: SelectorClient,
): Promise<"changed" | "unchanged"> {
  let status: Awaited<ReturnType<SelectorClient["status"]>>;
  let presets: Awaited<ReturnType<SelectorClient["presets"]>>;
  try {
    [status, presets] = await Promise.all([client.status(), client.presets()]);
  } catch (e) {
    console.log(chalk.yellow(`  メインのモデルにつながらず、管理サーバーにもつながりません: ${(e as Error).message}`));
    return "unchanged";
  }

  // 起動中なら待つだけ
  const running = findInstanceFor(config.mainLLM, status.instances, client.url);
  if (running?.state === "starting") {
    console.log(chalk.dim(`  メインのモデル (${running.label}) は起動中です。準備ができるまで待ちます…`));
    const inst = await client.waitReady(running.id);
    return inst.state === "ready" ? "unchanged" : "unchanged";
  }

  const startable = presets.filter((p) => p.available);
  const last = config.modelSelector?.lastPreset;
  const defaultPreset = startable.find((p) => p.id === last)?.id ?? startable.find((p) => p.fitsNow)?.id;
  const { choice } = await withPrompt(() =>
    inquirer.prompt([
      {
        type: "list",
        name: "choice",
        message: `メインのモデル (${config.mainLLM.model} @ ${config.mainLLM.baseUrl}) につながりません。起動しますか？`,
        default: defaultPreset,
        choices: [
          ...startable.map((p) => ({
            name: `${p.label}  [${p.id}${p.purposes.length > 0 ? ` / 用途: ${p.purposes.join(", ")}` : ""}]  ${p.memoryGiB ?? "-"} GiB${p.instance ? ` (${p.instance.state})` : p.fitsNow ? "" : "  メモリ不足"}`,
            value: p.id,
          })),
          { name: "起動せずに続ける (あとで /llm use で起動できます)", value: "" },
        ],
      },
    ]),
  );
  if (!choice) return "unchanged";

  try {
    let inst = (await client.start({ preset: choice })).instance;
    if (inst.state === "starting") {
      console.log(chalk.dim(`  ${inst.label} を起動しています…`));
      inst = await client.waitReady(inst.id);
    }
    if (inst.state !== "ready") {
      console.log(
        chalk.red(
          `  起動できませんでした (${inst.state})${inst.error ? `\n  ${inst.error.replaceAll("\n", "\n  ")}` : ""}`,
        ),
      );
      return "unchanged";
    }
    adoptInstanceAsMain(config, inst);
    console.log(chalk.green(`  ${inst.label} を起動し、メインの LLM にしました (${inst.baseUrl})`));
    return "changed";
  } catch (e) {
    console.log(chalk.red(`  起動できませんでした: ${e instanceof SelectorApiError ? e.message : String(e)}`));
    return "unchanged";
  }
}
