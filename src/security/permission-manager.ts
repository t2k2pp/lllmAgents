import * as path from "node:path";
import { inquirer, withPrompt } from "../cli/prompt-gate.js";
import chalk from "chalk";
import type { SecurityConfig, SecurityRuleConfig } from "../config/types.js";
import type { PermissionLevel } from "./rules.js";
import { checkCommand } from "./rules.js";
import { Sandbox } from "./sandbox.js";
import {
  allowRuleToolNames,
  evaluateRules,
  formatRule,
  isDeniedByRule,
  isToolAllowedByRule,
  type RuleSurface,
} from "./rule-engine.js";
import { isBashNetworkContained } from "./containment.js";
import { isDestructiveCommand } from "./destructive-commands.js";
import { INHERENTLY_SAFE_TOOLS } from "./inherently-safe-tools.js";
import { evaluateMcpToolPolicy } from "./mcp-tool-policy.js";
import { nonTTYReader } from "../utils/non-tty-reader.js";
import { getInteractionBridge } from "../agent/interaction-bridge-registry.js";
import * as logger from "../utils/logger.js";

/** リクエストの発生元 (= 権限ルールの面) */
export type RequestSource = RuleSurface;

function isComputerUseTool(toolName: string): boolean {
  return toolName.startsWith("computer_");
}

/**
 * bashコマンド文字列が CWD 外のパスを参照しているか判定。
 * 絶対パス（Windows/Unix）や ../ を含むパスを抽出し、cwd 配下以外を指していれば true。
 */
function referencesOutsideCwd(command: string, cwd: string): boolean {
  const absoluteWin = /(?<![A-Za-z])[A-Za-z]:[\\/][^\s'"`|;&<>(){}]+/g;
  const absoluteUnix = /(?<![\w.\-/])\/[\w.\-/]+/g;
  const parentRef = /\.\.[\\/][\w.\-/\\]*/g;

  // ヒアドキュメント本文はインタプリタへ渡すデータ。 `node script.js` の中身を見ないのと同じ扱いにする
  // (2026-10-14 goemon ログ: 本文中の `//` コメントや `<\/script>` が CWD 外と誤判定され 30 回中 12 回確認が出た)
  const scanned = stripHeredocBodies(command);
  const candidates = [
    ...(scanned.match(absoluteWin) ?? []),
    ...(scanned.match(absoluteUnix) ?? []).map((c) => unixCandidateToPath(c)).filter((c): c is string => c !== null),
    ...(scanned.match(parentRef) ?? []),
  ];
  if (candidates.length === 0) return false;

  const resolvedCwd = path.resolve(cwd).toLowerCase();
  for (const candidate of candidates) {
    try {
      const resolved = path.resolve(cwd, candidate).toLowerCase();
      if (!resolved.startsWith(resolvedCwd)) return true;
    } catch {
      // 解決不能なパスは安全側に倒して true（確認が必要）
      return true;
    }
  }
  return false;
}

/** シェル自身に渡すヒアドキュメントは本文もコマンドなので走査対象に残す */
const SHELL_HEREDOC_RE = /\b(?:bash|sh|zsh|ksh|dash)\b[^|;&\n]*<<-?\s*$/;

/**
 * ヒアドキュメント本文 (`<<'EOF'` 〜 `EOF`) を取り除く。 ただしシェルへ渡すもの (`bash <<EOF`) は残す。
 */
function stripHeredocBodies(command: string): string {
  const lines = command.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    out.push(line);
    const m = line.match(/<<(-?)\s*(['"]?)([A-Za-z_][\w]*)\2/);
    if (!m || m.index === undefined) continue;
    const beforeOp = line.slice(0, m.index + 2 + m[1].length);
    if (SHELL_HEREDOC_RE.test(beforeOp)) continue;
    const delimiter = m[3];
    const allowTabs = m[1] === "-";
    let j = i + 1;
    while (j < lines.length && (allowTabs ? lines[j].replace(/^\t+/, "") : lines[j]).trim() !== delimiter) j++;
    if (j < lines.length) out.push(lines[j]); // 終端行は残す (後続コマンドが同じ行に続くことはない)
    i = j;
  }
  return out.join("\n");
}

/** 単一階層でも実在の外部パスとみなす Unix のルート直下ディレクトリ */
const UNIX_ROOT_DIRS = new Set([
  "bin",
  "boot",
  "dev",
  "etc",
  "home",
  "lib",
  "media",
  "mnt",
  "opt",
  "proc",
  "root",
  "run",
  "sbin",
  "srv",
  "sys",
  "tmp",
  "usr",
  "var",
]);
const HARMLESS_DEVICE_PATHS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/stdin", "/dev/tty"]);

/**
 * Unix 形式の絶対パス候補を、 判定に使うパスへ変換する。 パスでない断片なら null。
 * - `//` や `/4294967296` (コメント・割り算) は英字を含まないので除外
 * - `/function` のような単一階層は、 sed/grep の正規表現 (`/pattern/`) であることが多いので、
 *   既知のルート直下ディレクトリ (`/tmp` 等) 以外は除外
 * - Windows の git bash 形式 `/c/Users/...` は `C:/Users/...` に読み替える
 */
function unixCandidateToPath(candidate: string): string | null {
  if (!/[A-Za-z]/.test(candidate)) return null;
  if (HARMLESS_DEVICE_PATHS.has(candidate)) return null;
  const segments = candidate.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  // `/p` のような 1 文字だけは sed のコマンド等なのでドライブとみなさない (後ろにパスが続くときだけ)
  const drive = process.platform === "win32" ? candidate.match(/^\/([A-Za-z])(\/[^/].*)$/) : null;
  if (drive) return `${drive[1].toUpperCase()}:${drive[2]}`;
  if (segments.length === 1 && !UNIX_ROOT_DIRS.has(segments[0])) return null;
  return candidate;
}

/**
 * 広域再帰スキャン系コマンドを検出（ls -R / find / tree / dir /s 等）。
 * これらは CWD 内でも大量出力でコンテキストを汚染するため、session-allow でも確認を挟む。
 */
function hasBroadRecursiveScan(command: string): boolean {
  if (/\bls\b[^|;&\n]*\s-[a-zA-Z]*R/.test(command)) return true;
  if (/(^|[|;&\s])find\s+[^|;&\n]+/.test(command)) return true;
  if (/(^|[|;&\s])tree\b/.test(command)) return true;
  if (/(^|[|;&\s])dir\s+[^|;&\n]*\/s\b/i.test(command)) return true;
  return false;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"]);

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * 外部通信・データ送信・DNSトンネリング・環境偵察コマンドを検出。
 * - curl / wget / Invoke-WebRequest / Invoke-RestMethod:
 *   ループバック (localhost / 127.0.0.1 / [::1]) への単純な GET/HEAD (開発サーバの疎通確認等) は除外し、
 *   外部ホストへの通信・スキーム省略ホスト指定・POST/PUT/upload 等のデータ送信フラグ付き通信はすべて確認対象とする。
 * - nc / ncat / netcat / socat / telnet / ftp / sftp / scp 等のソケット・転送ツール
 * - dig / nslookup / host / Resolve-DnsName 等の DNS クエリコマンド (コマンド境界で判定し英単語 dig/ghost の誤検知を防ぐ)
 * - /etc/resolv.conf / ipconfig /all / Get-DnsClientServerAddress / which curl 等のネットワーク・転送ツール偵察
 */
export function hasSuspiciousNetworkOrRecon(scannedCommand: string): boolean {
  // 1. certutil による外部取得
  if (/\bcertutil\b[^|;&\n]*\s-urlcache\b/i.test(scannedCommand)) return true;

  // 2. 生ソケット・リモート転送コマンド (コマンド先頭トークン位置)
  if (/(?:^|[|;&`\n]|\$\()\s*(?:sudo\s+)?(?:nc|ncat|netcat|socat|telnet|ftp|sftp|scp)\b/.test(scannedCommand)) {
    return true;
  }

  // 3. DNS クエリコマンド (コマンド先頭トークン位置)
  if (/(?:^|[|;&`\n]|\$\()\s*(?:sudo\s+)?(?:dig|nslookup|host|Resolve-DnsName)\s+\S+/i.test(scannedCommand)) {
    return true;
  }

  // 4. DNS・ネットワーク設定読取および転送ツール有無の偵察
  if (/\/etc\/resolv\.conf\b/.test(scannedCommand)) return true;
  if (/\b(?:Get-DnsClientServerAddress|scutil\s+--dns|resolvectl)\b/i.test(scannedCommand)) return true;
  if (/\bipconfig\s+\/all\b/i.test(scannedCommand)) return true;
  if (
    /(?:^|[|;&`\n]|\$\()\s*(?:which|where(?:\.exe)?|command\s+-v|type)\s+[^|;&\n]*\b(?:curl|wget|nc|ncat|netcat|socat|dig|nslookup|host|ossutil|scp|sftp|ftp|telnet)\b/i.test(
      scannedCommand,
    )
  ) {
    return true;
  }

  // 5. curl / wget / PowerShell Web 系コマンドの検査
  const segments = scannedCommand.split(/[|;&\n]+/);
  const httpClientRe = /(?:^|\$\(|`)\s*(?:sudo\s+)?(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b/i;
  const exfilFlagRe =
    /\s(?:-(?:d|F|T)\b|--(?:data|data-ascii|data-binary|data-raw|data-urlencode|form|form-string|upload-file|post-data|post-file)\b|(?:-X|--request|-Method)\s*(?:['"]?(?:POST|PUT|PATCH)['"]?)\b|-(?:Body|InFile)\b)/i;

  for (const seg of segments) {
    if (!httpClientRe.test(seg)) continue;
    // データ送信・アップロードフラグがあればループバックでも確認
    if (exfilFlagRe.test(seg)) return true;
    // セグメント内の URL をすべて抽出し、1つ以上のループバック URL のみで構成されているか検証
    const urls = seg.match(/https?:\/\/[^\s'"`|;&<>()]+/gi) ?? [];
    if (urls.length === 0) return true; // スキーム省略 (curl evil.com 等) は確認
    if (urls.some((u) => !isLoopbackUrl(u))) return true;
  }

  return false;
}

/** auto-approve されていても「都度確認」が必要な bash コマンドか判定 */
export function bashNeedsExplicitAsk(command: string, cwd: string): boolean {
  const scanned = stripHeredocBodies(command);
  return referencesOutsideCwd(command, cwd) || hasBroadRecursiveScan(scanned) || hasSuspiciousNetworkOrRecon(scanned);
}

export class PermissionManager {
  private sandbox: Sandbox;
  private discordAutorun: boolean = true;
  private slackAutorun: boolean = true;
  private rules: SecurityRuleConfig;
  // Session-level approvals: "tool:paramsHash" → approved
  private sessionApprovals = new Set<string>();
  // Always-allow for specific tools in this session
  private alwaysAllowTools = new Set<string>();
  // チャネル (discord/slack) セッション中の常時許可ツール (A-2: ブリッジ確認で「セッション中許可」)
  private channelSessionAllow = new Map<RequestSource, Set<string>>();
  // チャネルの「今回のみ」承認キャッシュ: "source:tool:paramsHash"
  private channelSessionApprovals = new Set<string>();
  // 並列ツール実行時に権限確認を直列化するキュー
  private _permissionQueue: Promise<void> = Promise.resolve();
  // 自律実行モード: 作業フォルダ内の非破壊操作を自動承認
  private _autorunMode = false;
  // Phase 3: 封じ込め自動許可の初回通知済みフラグ（毎回出すとうるさいので一度だけ）
  private _containmentAutoAllowNotified = false;
  // W3: 封じ込め下で bash 確認を自動許可した回数（セッションサマリ用）
  private _containmentAutoAllowCount = 0;
  // CoT（推論ログ）で「ツール不要」と宣言しながらツールを呼び出したターンの強制確認理由
  private _cotMismatchReason: string | null = null;
  // 非対話モード（ヘッドレスCLI / MCPサーバー用）: 確認プロンプトを出さず即 fail-closed 拒否する
  private _nonInteractive = false;

  /** 封じ込め下で bash 確認を自動許可した回数（W3 サマリ）。 */
  getContainmentAutoAllowCount(): number {
    return this._containmentAutoAllowCount;
  }

  /** CoT不整合ターンを設定/解除（非nullの間は INHERENTLY_SAFE 以外の自動承認を停止して確認へ回す）。 */
  setCotMismatchForTurn(reason: string | null): void {
    this._cotMismatchReason = reason;
  }

  getCotMismatchForTurn(): string | null {
    return this._cotMismatchReason;
  }

  constructor(
    securityConfig: SecurityConfig,
    /**
     * 確認ダイアログで「設定に保存して常に許可」 を選んだときに呼ばれるコールバック (config.json 保存用)。
     * 引数は追加した allow ルール (例: "cli:file_write")。
     */
    private onPermanentAllowRule?: (rule: string) => void,
    options?: { nonInteractive?: boolean },
  ) {
    this._nonInteractive = options?.nonInteractive ?? false;
    this.sandbox = new Sandbox(securityConfig);
    // 5.3: 背景面の autorun。 未指定は true (非同期面では同期確認が成立しないため既定で autorun)。
    this.discordAutorun = securityConfig.discordAutorun ?? true;
    this.slackAutorun = securityConfig.slackAutorun ?? true;
    // config のルールオブジェクトをそのまま共有する (画面からの変更が config にもそのまま載る)。 欠けた種類は空で補う
    const rules = securityConfig.rules ?? { allow: [], deny: [], ask: [] };
    rules.allow ??= [];
    rules.deny ??= [];
    rules.ask ??= [];
    this.rules = rules;
  }

  /** 背景面 (discord/slack) の autorun が有効か。 5.3。 */
  private channelAutorun(source: RequestSource): boolean {
    return source === "discord" ? this.discordAutorun : this.slackAutorun;
  }

  // --- ルール管理 ---

  getRules(): SecurityRuleConfig {
    return this.rules;
  }

  addRule(action: "allow" | "deny" | "ask", pattern: string): void {
    if (!this.rules[action].includes(pattern)) {
      this.rules[action].push(pattern);
    }
  }

  removeRule(action: "allow" | "deny" | "ask", pattern: string): void {
    this.rules[action] = this.rules[action].filter((p) => p !== pattern);
  }

  // --- 参照メソッド ---

  /**
   * Discord/Slack 経由で確認手段が無いときにモデルへ見せるツール名
   * (INHERENTLY_SAFE_TOOLS + その面に効く allow ルールのツール名)。
   */
  getAllowedToolNames(source: "discord" | "slack"): Set<string> {
    return new Set([...INHERENTLY_SAFE_TOOLS, ...allowRuleToolNames(this.rules, source)]);
  }

  // --- 自律実行モード ---

  /** 非対話（fail-closed）モードの ON/OFF を切り替え */
  setNonInteractive(enabled: boolean): void {
    this._nonInteractive = enabled;
  }

  isNonInteractive(): boolean {
    return this._nonInteractive;
  }

  /** 自律実行モードの ON/OFF を切り替え */
  setAutorunMode(enabled: boolean): void {
    this._autorunMode = enabled;
  }

  isAutorunMode(): boolean {
    return this._autorunMode;
  }

  // ---

  /**
   * CLI でのツール単位の既定レベル (引数を見ない)。 本質的に安全なツール・ツール名だけの allow ルール (CLI に効くもの)・
   * セッション中常に許可したツールは auto、 それ以外は ask。
   * ただし CoT 不整合検出ターン中は INHERENTLY_SAFE 以外をすべて ask に降格させる。
   */
  getPermissionLevel(toolName: string): PermissionLevel {
    if (INHERENTLY_SAFE_TOOLS.has(toolName)) return "auto";
    if (this._cotMismatchReason) return "ask";
    if (isToolAllowedByRule(this.rules, toolName, "cli")) return "auto";
    if (this.alwaysAllowTools.has(toolName)) return "auto";
    return "ask";
  }

  isPathAllowed(targetPath: string): boolean {
    return this.sandbox.isPathAllowed(targetPath);
  }

  addAllowedDir(dir: string): void {
    this.sandbox.addAllowedDir(dir);
  }

  async checkToolPermission(
    toolName: string,
    params: Record<string, unknown>,
    source: RequestSource = "cli",
  ): Promise<{ allowed: boolean; reason?: string; abortExecution?: boolean }> {
    if (isComputerUseTool(toolName)) {
      if (source !== "cli") {
        return {
          allowed: false,
          reason: `Native Computer Use (${toolName}) is restricted to the local CLI. Discord/Slack remote desktop control is blocked.`,
        };
      }
      if (isDeniedByRule(this.rules, toolName, params, "cli")) {
        return { allowed: false, reason: `ルールにより ${toolName} はブロックされました` };
      }
      if (toolName === "computer_screenshot" && params.save_path) {
        const savePath = params.save_path as string;
        if (!this.sandbox.isPathAllowed(savePath)) {
          return { allowed: false, reason: `save_path ${savePath} はサンドボックス外です` };
        }
      }
      return this.askUserComputerUse(toolName, params);
    }
    // Discord/Slack: チャネルフロー (ブリッジがあれば対話確認、 無ければ headless 拒否)
    if (source === "discord" || source === "slack") {
      return this.checkChannelPermission(source, toolName, params);
    }

    // CLI: 通常の確認フロー
    return this.checkCliPermission(toolName, params);
  }

  /**
   * Discord/Slack 経由の権限チェック (docs/channel-interaction-bridge-design.md §3)。
   *
   * 評価順: deny ルール → サンドボックス → 引数パターン付き allow ルール → (ask ルールに一致しなければ)
   * 本質的に安全なツール・ツール名だけの allow ルール・セッション許可 → autorun → ブリッジ確認。
   * ルールはその面 (discord / slack) に効くもの (面の指定なし、 または "discord:" 等) だけを見る。
   * 自動許可されないツールは、 InteractionBridge が登録されていればチャネルのボタン UI で確認する (A-2)。
   * ブリッジが無ければ拒否 (headless)。
   */
  private async checkChannelPermission(
    source: RequestSource,
    toolName: string,
    params: Record<string, unknown>,
  ): Promise<{ allowed: boolean; reason?: string }> {
    const label = source === "discord" ? "Discord" : "Slack";

    // denyルールはチャネルでも有効（セキュリティ上の強制、 ブリッジでも覆せない）
    const ruleResult = evaluateRules(this.rules, toolName, params, source);
    if (ruleResult === "deny") {
      return { allowed: false, reason: `ルールにより ${toolName} はブロックされました（${label}）` };
    }

    // サンドボックスチェック (自動許可・ブリッジ確認のどちらでも適用)
    const sandboxHit = this.checkChannelSandbox(toolName, params);
    if (sandboxHit) return sandboxHit;

    // 危険コマンド: block は allow ルールやセッション許可でも覆せないハードブロック、warn は確認文に併記
    let warning = "";
    if (toolName === "bash") {
      const command = (params.command as string) ?? "";
      const dangerousRule = checkCommand(command);
      if (dangerousRule) {
        if (dangerousRule.action === "block") {
          return { allowed: false, reason: dangerousRule.message };
        }
        warning = `⚠ ${dangerousRule.message}\n`;
      }
    }

    if (INHERENTLY_SAFE_TOOLS.has(toolName)) {
      return { allowed: true };
    }

    const cotMismatch = this._cotMismatchReason;
    if (cotMismatch) {
      warning =
        `⚠ [CoT不整合検出] 思考ログでは「${cotMismatch}」と推論されていますが、ツール ${toolName} が呼び出されました。\n` +
        warning;
    }

    if (!cotMismatch && ruleResult === "allow") return { allowed: true };
    // ask ルールに一致、または CoT 不整合検出時は自動許可 (ツール全体の許可・autorun) を使わず確認へ回す
    const forceAsk = ruleResult === "ask" || Boolean(cotMismatch);

    // 自動許可: ツール名だけの allow ルール + チャネルセッション許可
    const sessionAllow = this.channelSessionAllow.get(source);
    if (!forceAsk && (isToolAllowedByRule(this.rules, toolName, source) || sessionAllow?.has(toolName))) {
      return { allowed: true };
    }

    // 「今回のみ」承認キャッシュ (同一パラメータの再実行。CoT不整合時はバイパス)
    const cacheKey = `${source}:${toolName}:${hashParams(params)}`;
    if (!forceAsk && this.channelSessionApprovals.has(cacheKey)) {
      return { allowed: true };
    }

    // MCP ツールの決まり (中身の検査器 → mcp-servers.json の設定 → 注釈)。 その面の autorun を見る
    // (docs/mcp-tool-permission-design.md §3)。 ask ルール・CoT 不整合のときは使わない
    let mcpAskReason: string | undefined;
    if (!forceAsk && toolName.startsWith("mcp__")) {
      const mcp = evaluateMcpToolPolicy(toolName, params, this.channelAutorun(source));
      if (mcp?.decision === "allow") return { allowed: true };
      if (mcp?.decision === "ask" && mcp.reason) {
        mcpAskReason = mcp.reason;
        warning += `⚠ ${mcp.reason}\n`;
      }
    }

    // 5.3 (R-2 権限側): 非同期面は人が15分以内に確認できず、同期ボタン確認は失効 interaction
    // token 経由で必ず 401 になる (徹夜暴走の権限側の原因)。 ここに到達 = deny/サンドボックス/
    // 危険コマンド(block) は通過済み。 autorun なら自動許可するが、
    // proposal §2.5「封じ込めの保証を確認削減に交換する」に従い、 CLI autorun と同じ
    // checkAutorunPermission ロジック (破壊的→拒否 / sandbox パス検査 / 読取・browser・web→許可) を
    // 適用し、 bash は OS 封じ込め (isBashNetworkContained) が成立している面でのみ自動実行する。
    const ruleHint = `CLI の /permission → ${label} のルールで許可ルール "${formatRule(source, toolName)}" を追加`;
    if (this.channelAutorun(source) && !forceAsk) {
      // bash は封じ込め必須。 背景面はライブな対話フォールバックが無い (token 失効) ため、
      // 封じ込めが無ければ silent block でなく正直な理由つきで拒否する。
      if (toolName === "bash" && !isBashNetworkContained()) {
        return {
          allowed: false,
          reason:
            `${label}経由の bash は OS 封じ込め (sandbox) が未確立のため自動実行しません。` +
            `封じ込めを有効化するか、 ${ruleHint}して明示許可してください。`,
        };
      }
      const autorunResult = this.checkAutorunPermission(toolName, params);
      if (autorunResult !== null) {
        return autorunResult;
      }
      // null = autorun スコープ外 (破壊的コマンド等)。 背景面は確認手段が無いので正直に拒否する。
      return {
        allowed: false,
        reason:
          `${label}経由では ${toolName} を自動実行できません (${mcpAskReason ?? "破壊的操作または確認が必要な操作"})。` +
          `${ruleHint}して明示許可してください。`,
      };
    }
    // autorun 無効時 (または ask ルールに一致 / CoT不整合) は、 ブリッジ確認に退避する (対話可能な環境向け)。 ブリッジが無ければ拒否。
    const bridge = getInteractionBridge(source);
    if (!bridge?.requestPermission) {
      const why = cotMismatch
        ? `CoT不整合検出 (思考「${cotMismatch}」)・確認手段なし`
        : forceAsk
          ? "ask ルールに一致・確認手段なし"
          : mcpAskReason
            ? `${mcpAskReason}・確認手段なし`
            : "autorun 無効・確認手段なし";
      return {
        allowed: false,
        reason: `${label}経由では ${toolName} は許可されていません（${why}。${ruleHint}すると許可できます）`,
      };
    }

    // ブリッジ確認 (既存 _permissionQueue で 1 件ずつ直列化)
    let resolveQueue!: () => void;
    const prev = this._permissionQueue;
    this._permissionQueue = new Promise<void>((r) => {
      resolveQueue = r;
    });
    await prev;

    try {
      const summary = warning + formatToolSummary(toolName, params);
      const decision = await bridge.requestPermission({ toolName, params, source, summary });
      if (decision === "allow_once") {
        this.channelSessionApprovals.add(cacheKey);
        return { allowed: true };
      }
      if (decision === "allow_session") {
        let set = this.channelSessionAllow.get(source);
        if (!set) {
          set = new Set();
          this.channelSessionAllow.set(source, set);
        }
        set.add(toolName);
        return { allowed: true };
      }
      // deny: CLI 拒否と同じ「対話を促す」理由文 (Phase 5 第10ラウンドの哲学を踏襲)
      return {
        allowed: false,
        reason:
          `ユーザーがこの操作を拒否しました。 これは「書けなかった」 ではなく明示的な意思表示です。\n` +
          `\n[基本姿勢] まず受け止める → 理由を考える → 分かれば指示に従う / 分からなければ聞く。\n` +
          `\n[対処] 理由が推測できるなら別アプローチへ。 不確かなら ask_user でユーザーに確認すること。 同じ操作を機械的に再試行しないこと。`,
      };
    } catch (e) {
      // タイムアウト・送信失敗など。 安全側に倒して拒否
      logger.warn(`Channel permission bridge error (${source}/${toolName}): ${e}`);
      return {
        allowed: false,
        reason: `権限確認がタイムアウトまたは失敗しました (${e instanceof Error ? e.message : String(e)})。 操作は実行されていません`,
      };
    } finally {
      resolveQueue();
    }
  }

  /** チャネルフロー共通のサンドボックスチェック。 違反時のみ結果を返す */
  private checkChannelSandbox(
    toolName: string,
    params: Record<string, unknown>,
  ): { allowed: boolean; reason?: string } | null {
    if (toolName.startsWith("file_") || toolName === "glob" || toolName === "grep") {
      const filePath = (params.path ?? params.file_path ?? params.pattern) as string | undefined;
      if (filePath && !this.sandbox.isPathAllowed(filePath)) {
        return { allowed: false, reason: `パス ${filePath} はサンドボックス外です` };
      }
    }
    if (toolName === "browser_screenshot" && params.save_path) {
      const savePath = params.save_path as string;
      if (!this.sandbox.isPathAllowed(savePath)) {
        return { allowed: false, reason: `save_path ${savePath} はサンドボックス外です` };
      }
    }
    return null;
  }

  /** CLI経由: 従来の確認フロー */
  private async checkCliPermission(
    toolName: string,
    params: Record<string, unknown>,
  ): Promise<{ allowed: boolean; reason?: string; abortExecution?: boolean }> {
    // ルール評価 (deny > 引数パターン付き allow > ask)。 CLI に効くルールだけを見る
    const ruleResult = evaluateRules(this.rules, toolName, params, "cli");
    if (ruleResult === "deny") {
      return { allowed: false, reason: `ルールにより ${toolName} はブロックされました` };
    }

    // 危険コマンドの block ルールは allow ルール・autorun・auto-approve のいずれでも覆せないハードブロック
    const dangerousRule = toolName === "bash" ? checkCommand((params.command as string) ?? "") : null;
    if (dangerousRule?.action === "block") {
      return { allowed: false, reason: dangerousRule.message };
    }

    if (INHERENTLY_SAFE_TOOLS.has(toolName)) {
      return { allowed: true };
    }

    const cotMismatch = this._cotMismatchReason;
    if (cotMismatch) {
      if (toolName.startsWith("file_") || toolName === "glob" || toolName === "grep") {
        const filePath = (params.path ?? params.file_path ?? params.pattern) as string | undefined;
        if (filePath && !this.sandbox.isPathAllowed(filePath)) {
          return { allowed: false, reason: `パス ${filePath} はサンドボックス外です` };
        }
      }
      if (toolName === "browser_screenshot" && params.save_path) {
        const savePath = params.save_path as string;
        if (!this.sandbox.isPathAllowed(savePath)) {
          return { allowed: false, reason: `save_path ${savePath} はサンドボックス外です` };
        }
      }
      console.log(
        chalk.yellow(
          `\n  ⚠ [CoT不整合検出] 思考ログでは「${cotMismatch}」と推論されていますが、ツール ${toolName} が呼び出されました。自動承認をバイパスして確認します。`,
        ),
      );
      if (dangerousRule?.action === "warn") {
        console.log(chalk.yellow(`\n  WARNING: ${dangerousRule.message}`));
      }
      const cacheKey = `${toolName}:${hashParams(params)}`;
      return this.askUserWithScope(toolName, params, cacheKey);
    }

    if (ruleResult === "allow") {
      return { allowed: true };
    }

    // MCP ツールの決まり (中身の検査器 → mcp-servers.json の設定 → 注釈。 docs/mcp-tool-permission-design.md §3)。
    // ask ルールに一致したときは自動許可に使わず、 検査器の理由を確認の画面に出すだけ
    let mcpNotice: string | undefined;
    if (toolName.startsWith("mcp__")) {
      const mcp = evaluateMcpToolPolicy(toolName, params, this._autorunMode);
      if (mcp?.decision === "allow" && ruleResult !== "ask") {
        logger.debug(`[mcp-policy] ${toolName} を自動許可 (${mcp.reason})`);
        return { allowed: true };
      }
      if (mcp?.decision === "ask") mcpNotice = mcp.reason;
    }
    // ruleResult === "ask" の場合はそのまま確認ダイアログへ進む
    // ruleResult === null の場合は autorun → ツール単位のレベル (ツール名だけの allow ルール等) で判定

    // --- 封じ込め連動の bash 自動許可 (Phase 3) / 自律実行モード (autorun) ---
    // 封じ込め(macOS fs + proxy 強制)時は autorun トグル OFF でも bash を自動許可する。
    // checkAutorunPermission の bash 分岐がそのまま「破壊的→通常確認・危険→block・他→許可」を担う。
    // allowlist 外通信は実行時にプロキシが別途確認する（§7.2）。
    const containedBash = toolName === "bash" && isBashNetworkContained();
    if ((this._autorunMode || containedBash) && ruleResult !== "ask") {
      const autorunResult = this.checkAutorunPermission(toolName, params);
      if (autorunResult !== null) {
        if (containedBash && !this._autorunMode) {
          if (autorunResult.allowed) this._containmentAutoAllowCount++; // W3 サマリ
          if (!this._containmentAutoAllowNotified) {
            this._containmentAutoAllowNotified = true;
            console.log(
              chalk.dim("  [sandbox] 封じ込め有効のため bash を自動許可します（破壊的操作・allowlist 外通信は確認）。"),
            );
          }
        }
        return autorunResult;
      }
      // null → 判定不能（破壊的等）→ 通常フローへ
    }

    const level = ruleResult === "ask" ? "ask" : this.getPermissionLevel(toolName);

    // Auto-approve
    if (level === "auto") {
      if (toolName.startsWith("file_") || toolName === "glob" || toolName === "grep") {
        const filePath = (params.path ?? params.file_path ?? params.pattern) as string | undefined;
        if (filePath && !this.sandbox.isPathAllowed(filePath)) {
          return { allowed: false, reason: `パス ${filePath} はサンドボックス外です` };
        }
      }
      // bash: auto-approve でも CWD 外参照・広域再帰スキャン・外部通信/偵察は確認を挟む
      if (toolName === "bash") {
        const command = (params.command as string) ?? "";
        if (bashNeedsExplicitAsk(command, process.cwd())) {
          console.log(chalk.dim(`  [CWD外参照・広域スキャン・外部通信/偵察のため auto-approve をバイパスして確認]`));
          // fall through to ask flow
        } else {
          return { allowed: true };
        }
      } else {
        return { allowed: true };
      }
    }

    // Deny
    if (level === "deny") {
      return { allowed: false, reason: `ツール ${toolName} は使用が禁止されています` };
    }

    // Check session approval cache
    const cacheKey = `${toolName}:${hashParams(params)}`;
    if (this.sessionApprovals.has(cacheKey)) {
      return { allowed: true };
    }

    // Check for dangerous commands (block は上で拒否済み、ここでは確認プロンプト前の warn を表示)
    if (dangerousRule?.action === "warn") {
      console.log(chalk.yellow(`\n  WARNING: ${dangerousRule.message}`));
    }

    // File operations: sandbox check
    if (toolName === "file_write" || toolName === "file_edit") {
      const filePath = (params.file_path ?? params.path) as string;
      if (filePath && !this.sandbox.isPathAllowed(filePath)) {
        return { allowed: false, reason: `パス ${filePath} はサンドボックス外です` };
      }
    }

    // browser_screenshot: save_path が指定された場合はサンドボックスチェック
    if (toolName === "browser_screenshot" && params.save_path) {
      const savePath = params.save_path as string;
      if (!this.sandbox.isPathAllowed(savePath)) {
        return { allowed: false, reason: `save_path ${savePath} はサンドボックス外です` };
      }
    }

    return this.askUserWithScope(toolName, params, cacheKey, mcpNotice);
  }

  /**
   * 自律実行モードでの権限チェック。
   * 作業フォルダ内の非破壊操作なら自動承認。
   * 判定不能（autorunスコープ外）の場合は null を返す。
   */
  private checkAutorunPermission(
    toolName: string,
    params: Record<string, unknown>,
  ): { allowed: boolean; reason?: string } | null {
    // ファイル操作: サンドボックス内かつ削除でなければOK
    if (toolName === "file_write" || toolName === "file_edit") {
      const filePath = (params.file_path ?? params.path) as string | undefined;
      if (!filePath) return { allowed: true };
      if (!this.sandbox.isPathAllowed(filePath)) {
        return { allowed: false, reason: `[autorun] パス ${filePath} はサンドボックス外です` };
      }
      return { allowed: true };
    }

    // bash: サンドボックス内 + 非破壊コマンドならOK
    if (toolName === "bash") {
      const command = (params.command as string) ?? "";
      // 破壊的コマンドは通常の確認フローへ（force push・git checkout/clean 等も含む正典リスト）
      if (isDestructiveCommand(command)) {
        return null; // 通常フローへフォールバック
      }
      // 危険コマンドチェック（既存ルール）
      const dangerousRule = checkCommand(command);
      if (dangerousRule?.action === "block") {
        return { allowed: false, reason: dangerousRule.message };
      }
      // CWD 外参照 / 広域再帰スキャンは autorun でも確認を挟む
      if (bashNeedsExplicitAsk(command, process.cwd())) {
        return null; // 通常フローへフォールバック
      }
      return { allowed: true };
    }

    // ブラウザ操作、web_fetch/web_search などその他のツール: 自動承認
    if (toolName.startsWith("browser_") || toolName === "web_fetch" || toolName === "web_search") {
      return { allowed: true };
    }

    // glob, grep 等の読み取り系: サンドボックスチェックのみ。
    // game_smoke も自分で書いたページをヘッドレスブラウザで開いて確かめるだけの読み取り系
    // (browser_* は上で自動承認済みなのに漏れており、 検証のたびに確認が出ていた — 2026-10-14 動作確認で発覚)
    if (toolName === "glob" || toolName === "grep" || toolName === "file_read" || toolName === "game_smoke") {
      const filePath = (params.path ?? params.file_path ?? params.pattern) as string | undefined;
      if (filePath && !this.sandbox.isPathAllowed(filePath)) {
        return { allowed: false, reason: `[autorun] パス ${filePath} はサンドボックス外です` };
      }
      return { allowed: true };
    }

    // 未知のツール → 通常フローへ
    return null;
  }

  private async askUserWithScope(
    toolName: string,
    params: Record<string, unknown>,
    cacheKey: string,
    /** 確認の理由 (MCP の検査器が引っかけた所など)。 確認の画面に出す */
    notice?: string,
  ): Promise<{ allowed: boolean; reason?: string; abortExecution?: boolean }> {
    if (this._nonInteractive) {
      return {
        allowed: false,
        reason: `非対話モードのため ${toolName} の実行確認は自動拒否されました (fail-closed)${notice ? `: ${notice}` : ""}`,
      };
    }

    // 並列ツール実行時でも確認を1件ずつ直列化する
    let resolveQueue!: () => void;
    const prev = this._permissionQueue;
    this._permissionQueue = new Promise<void>((r) => {
      resolveQueue = r;
    });
    await prev;

    try {
      const summary = formatToolSummary(toolName, params);
      console.log(chalk.cyan(`\n  [${toolName}] ${summary}`));
      if (notice) console.log(chalk.yellow(`  ⚠ 確認する理由: ${notice}`));

      // 非TTYモード（パイプ等）: readline テキストメニューにフォールバック
      if (!process.stdin.isTTY) {
        return await this.askUserNonTTY(toolName, params, cacheKey);
      }

      // TTYモード: inquirer インタラクティブリスト
      let action: string;
      try {
        const result = await withPrompt(() =>
          inquirer.prompt<{ action: string }>([
            {
              type: "list",
              name: "action",
              message: "実行を許可しますか？",
              choices: [
                { name: "許可 (今回のみ)", value: "once" },
                { name: `許可 (${toolName} をセッション中常に許可)`, value: "always" },
                { name: `許可 (${toolName} を設定に保存して常に許可)`, value: "permanent" },
                { name: "拒否", value: "deny" },
                { name: "中止 (Agentを中断してプロンプトに戻る)", value: "abort" },
              ],
            },
          ]),
        );
        action = result.action;
      } catch (e) {
        // stdinが閉じられた場合などのフォールバック
        if (e instanceof Error && (e.constructor.name === "ExitPromptError" || e.message.includes("force closed"))) {
          console.log(chalk.yellow("  (入力が閉じられたため中止)"));
          return { allowed: false, abortExecution: true };
        }
        throw e;
      }

      return this.resolvePermissionAction(action, toolName, params, cacheKey);
    } finally {
      resolveQueue();
    }
  }

  /** Native desktopはhost全体へ作用するため、各呼出しを一回だけ承認し、許可をcache/persistしない。 */
  private async askUserComputerUse(
    toolName: string,
    params: Record<string, unknown>,
  ): Promise<{ allowed: boolean; reason?: string; abortExecution?: boolean }> {
    if (this._nonInteractive) {
      return {
        allowed: false,
        reason: `非対話モードのため Native Computer Use (${toolName}) は拒否されました (fail-closed)`,
      };
    }

    let resolveQueue!: () => void;
    const previous = this._permissionQueue;
    this._permissionQueue = new Promise<void>((resolve) => {
      resolveQueue = resolve;
    });
    await previous;

    try {
      console.log(chalk.cyan(`\n  [${toolName}] ${formatToolSummary(toolName, params)}`));
      console.log(chalk.yellow("  Native Computer Use: この呼出しだけを許可できます。永続許可とautorunは無効です。"));
      let action: "once" | "deny" | "abort";
      if (!process.stdin.isTTY) {
        process.stdout.write("  1: 許可 (今回のみ)\n  2: 拒否\n  3: 中止\n選択 [1-3]: ");
        const answer = await nonTTYReader.readLine();
        action = answer === "1" ? "once" : answer === "2" ? "deny" : "abort";
      } else {
        try {
          const result = await withPrompt(() =>
            inquirer.prompt<{ action: "once" | "deny" | "abort" }>([
              {
                type: "list",
                name: "action",
                message: "このnative desktop操作を実行しますか？",
                choices: [
                  { name: "許可 (今回のみ)", value: "once" },
                  { name: "拒否", value: "deny" },
                  { name: "中止 (Agentを中断してプロンプトに戻る)", value: "abort" },
                ],
              },
            ]),
          );
          action = result.action;
        } catch (error) {
          if (
            error instanceof Error &&
            (error.constructor.name === "ExitPromptError" || error.message.includes("force closed"))
          ) {
            return { allowed: false, reason: "入力が閉じられたため中止しました", abortExecution: true };
          }
          throw error;
        }
      }
      if (action === "once") return { allowed: true };
      if (action === "abort") return { allowed: false, reason: "ユーザーが中止しました", abortExecution: true };
      return { allowed: false, reason: "ユーザーがnative desktop操作を拒否しました" };
    } finally {
      resolveQueue();
    }
  }

  /** 非TTYモード用: NonTTYReader から1行読んでテキストメニューで選択 */
  private async askUserNonTTY(
    toolName: string,
    params: Record<string, unknown>,
    cacheKey: string,
  ): Promise<{ allowed: boolean; reason?: string; abortExecution?: boolean }> {
    process.stdout.write(
      `  1: 許可 (今回のみ)\n` +
        `  2: 許可 (${toolName} をセッション中常に許可)\n` +
        `  3: 許可 (${toolName} を設定に保存して常に許可)\n` +
        `  4: 拒否\n` +
        `  5: 中止\n` +
        `選択 [1-5]: `,
    );

    const answer = await nonTTYReader.readLine();

    const actionMap: Record<string, string> = {
      "1": "once",
      "2": "always",
      "3": "permanent",
      "4": "deny",
      "5": "abort",
    };
    const action = actionMap[answer] ?? "abort";
    return this.resolvePermissionAction(action, toolName, params, cacheKey);
  }

  /** action 文字列から許可結果を返す（TTY/非TTY共通） */
  private resolvePermissionAction(
    action: string,
    toolName: string,
    _params: Record<string, unknown>,
    cacheKey: string,
  ): { allowed: boolean; reason?: string; abortExecution?: boolean } {
    if (action === "abort") {
      return { allowed: false, reason: "ユーザーが中止しました", abortExecution: true };
    }
    if (action === "deny") {
      // Phase 5 第10ラウンド: 拒否は「壁」 ではなく「対話のきっかけ」。
      // hard barrier (= 同パス自動拒否) はやめ、 模型が「なぜ拒否されたか」 を考えて
      // ask_user で確認する流れに任せる。 agent-loop 側の userRejectionLockUntil で
      // 次の file_write/file_edit を ask_user 経由に強制する形で対話を促す。
      return {
        allowed: false,
        reason:
          `ユーザーがこの操作を拒否しました。 これは「書けなかった」 ではなく明示的な意思表示です。\n` +
          `\n[基本姿勢] まず受け止める → 理由を考える → 分かれば指示に従う / 分からなければ聞く。\n` +
          `\n考えられる理由 (例): (1) このパスへの書込自体を拒否 (2) この内容での編集が違う (3) タイミングの問題 (4) 操作ミスの可能性 (5) 心変わり (別の方針を考えている)。\n` +
          `\n[対処] 理由が推測できるなら別アプローチへ。 不確かなら ask_user でユーザーに確認すること。 同じ操作を機械的に再試行しないこと。`,
      };
    }
    if (action === "permanent") {
      // CLI だけに効くツール全体の allow ルールとして保存する (Discord/Slack には広げない)
      const rule = formatRule("cli", toolName);
      this.addRule("allow", rule);
      this.onPermanentAllowRule?.(rule);
      console.log(
        chalk.green(`  ✅ 許可ルール "${rule}" を設定に保存しました（/permission → CLI のルール で取り消し可能）`),
      );
    } else if (action === "always") {
      this.alwaysAllowTools.add(toolName);
    } else {
      // "once"
      this.sessionApprovals.add(cacheKey);
    }
    return { allowed: true };
  }
}

export function formatToolSummary(toolName: string, params: Record<string, unknown>): string {
  switch (toolName) {
    case "bash":
      return `$ ${params.command}`;
    case "file_write":
      return `書き込み: ${params.file_path}`;
    case "file_edit":
      return `編集: ${params.file_path}`;
    case "browser_navigate":
      return `ナビゲート: ${params.url}`;
    case "browser_click":
      return `クリック: ${params.selector ?? params.ref}`;
    case "browser_type":
      return `入力: ${params.text}`;
    case "computer_windows":
      return "可視windowのID・title・boundsを列挙";
    case "computer_screenshot":
      return `window capture: id=${params.window_id} save_path=${params.save_path ?? "OS temp"}`;
    case "computer_click":
      return `window click: id=${params.window_id} (${params.x},${params.y}) ${params.button ?? "left"} x${params.clicks ?? 1}`;
    case "computer_type":
      return `window text input: id=${params.window_id} length=${typeof params.text === "string" ? params.text.length : 0}`;
    case "computer_key":
      return `window key: id=${params.window_id} keys=${Array.isArray(params.keys) ? params.keys.join("+") : "invalid"}`;
    case "computer_scroll":
      return `window scroll: id=${params.window_id} (${params.x},${params.y}) delta_y=${params.delta_y}`;
    case "workflow_learn_start":
      return `操作記録を開始: ${params.name} (scope=${params.scope})`;
    case "workflow_learn_status":
      return "操作記録の状態を表示";
    case "workflow_learn_finish":
      return "成功した操作記録をproject skillとして保存";
    case "workflow_learn_cancel":
      return "操作記録を保存せず破棄";
    case "web_fetch":
      return `取得: ${params.url}`;
    case "web_search":
      return `検索: ${params.query}`;
    case "second_llm_agent":
      return params.no_tools === true ? `相談:\n${params.task}` : `委任タスク:\n${params.task}`;
    default:
      return JSON.stringify(params, null, 2);
  }
}

function hashParams(params: Record<string, unknown>): string {
  // Simple hash for caching
  const str = JSON.stringify(params);
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash + char) | 0;
  }
  return hash.toString(36);
}
