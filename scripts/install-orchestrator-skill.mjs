#!/usr/bin/env node
/**
 * オーケストレーター向けスキル (integrations/orchestrator-skills/<name>/) を各 AI のスキル置き場へ配る。
 *
 *   node scripts/install-orchestrator-skill.mjs                 # 既定: gemini と claude (置き場の親フォルダがあるものだけ)
 *   node scripts/install-orchestrator-skill.mjs --target claude # 1 つだけ
 *   node scripts/install-orchestrator-skill.mjs --target D:\x\skills --cli C:\tools\localllm.exe
 *   node scripts/install-orchestrator-skill.mjs --check         # 配布先が正本と同じかだけ確かめる (書き込まない)
 *
 * 置き場: gemini = ~/.gemini/config/skills (Antigravity)、 claude = ~/.claude/skills (Claude Code)。
 * スクリプト中の __LOCALLLM_CLI__ を、 このリポジトリの dist/index.js (または --cli) の絶対パスに置き換える。
 * 配布先に正本と違う内容があれば <file>.bak-<日付>（既にあれば .2, .3 …）に残してから上書きする。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skillsRoot = path.join(repoRoot, "integrations", "orchestrator-skills");
const PLACEHOLDER = "__LOCALLLM_CLI__";

const KNOWN_TARGETS = {
  gemini: path.join(os.homedir(), ".gemini", "config", "skills"),
  claude: path.join(os.homedir(), ".claude", "skills"),
};

function parseArgs(argv) {
  const opts = { targets: [], cli: path.join(repoRoot, "dist", "index.js"), check: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--target") opts.targets.push(argv[++i]);
    else if (a === "--cli") opts.cli = path.resolve(argv[++i]);
    else if (a === "--check") opts.check = true;
    else if (a === "-h" || a === "--help") opts.help = true;
    else throw new Error(`不明な引数です: ${a}`);
  }
  return opts;
}

function resolveTargets(names) {
  if (names.length === 0) {
    // 既定: その AI を使っている (置き場の親フォルダがある) ものだけ
    return Object.entries(KNOWN_TARGETS)
      .filter(([, dir]) => fs.existsSync(path.dirname(dir)))
      .map(([name, dir]) => ({ name, dir }));
  }
  return names.map((n) => ({ name: n, dir: KNOWN_TARGETS[n] ?? path.resolve(n) }));
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p, base));
    else out.push(path.relative(base, p));
  }
  return out;
}

/** 既にある退避ファイルは上書きしない (同じ日に 2 回配ると 1 回目の退避が消えた 2026-12-14 の反省) */
function freeBackupPath(base) {
  if (!fs.existsSync(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}.${n}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
}

function render(srcFile, cli) {
  const raw = fs.readFileSync(srcFile, "utf-8");
  return srcFile.endsWith(".ps1") ? raw.split(PLACEHOLDER).join(cli) : raw;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf-8").split("*/")[0]);
    return 0;
  }
  if (!opts.check && !fs.existsSync(opts.cli)) {
    console.error(`localllm CLI が見つかりません: ${opts.cli}（先に npm run build するか --cli で指定してください）`);
    return 2;
  }
  const targets = resolveTargets(opts.targets);
  if (targets.length === 0) {
    console.error("配布先がありません（--target gemini|claude|<フォルダ> で指定してください）");
    return 2;
  }
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  let drift = 0;
  for (const skill of fs.readdirSync(skillsRoot)) {
    const srcDir = path.join(skillsRoot, skill);
    if (!fs.statSync(srcDir).isDirectory()) continue;
    for (const { name, dir } of targets) {
      for (const rel of listFiles(srcDir)) {
        const want = render(path.join(srcDir, rel), opts.cli);
        const dest = path.join(dir, skill, rel);
        const have = fs.existsSync(dest) ? fs.readFileSync(dest, "utf-8") : null;
        if (have === want) continue;
        if (opts.check) {
          drift++;
          console.log(`[差分] ${name}: ${dest}`);
          continue;
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (have !== null) fs.copyFileSync(dest, freeBackupPath(`${dest}.bak-${stamp}`));
        fs.writeFileSync(dest, want, "utf-8");
        console.log(`[配布] ${name}: ${dest}${have !== null ? "（前の内容は .bak に残しました）" : ""}`);
      }
    }
  }
  if (opts.check) {
    console.log(drift === 0 ? "配布先はすべて正本と同じです。" : `${drift} 件が正本と違います。`);
    return drift === 0 ? 0 : 1;
  }
  return 0;
}

process.exitCode = main();
