/**
 * ヘッドレス exec の会話の保存と読み込み (`--resume`)。 続き実行では保存したメッセージ列をそのまま先頭に使い、
 * 末尾に新しい依頼を足す (前方一致を保ち、 ローカル LLM の KV キャッシュを生かす)。
 * 設計: docs/headless-worker-efficiency-design.md §4.1
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "../providers/base-provider.js";
import type { HeadlessMode } from "./types.js";

export const SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface StoredHeadlessSession {
  schemaVersion: 1;
  sessionId: string;
  savedAt: string;
  cwd: string;
  mode: HeadlessMode;
  allowBash: boolean;
  system: string | null;
  verifyCommand: string | null;
  messages: Message[];
  changedFiles: string[];
}

export function defaultSessionStoreDir(): string {
  return path.join(os.homedir(), ".localllm", "headless-sessions");
}

function isSafeId(id: string): boolean {
  return /^[A-Za-z0-9_.-]+$/.test(id) && !id.includes("..");
}

/** 保存する。 失敗したら false (実行結果は変えない)。 古いファイルはついでに消す。 */
export function saveHeadlessSession(dir: string, session: StoredHeadlessSession): boolean {
  if (!isSafeId(session.sessionId)) return false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${session.sessionId}.json`), JSON.stringify(session), "utf-8");
  } catch {
    return false;
  }
  pruneOldSessions(dir);
  return true;
}

export function loadHeadlessSession(dir: string, sessionId: string): StoredHeadlessSession | string {
  if (!isSafeId(sessionId)) return `sessionId の形式が不正です: ${sessionId}`;
  const file = path.join(dir, `${sessionId}.json`);
  if (!fs.existsSync(file)) {
    return `続き実行の会話が見つかりません: ${sessionId}（保存は ${Math.round(SESSION_RETENTION_MS / 86_400_000)} 日で消えます）`;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as StoredHeadlessSession;
    if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.messages)) {
      return `続き実行の会話の形式が不正です: ${sessionId}`;
    }
    return parsed;
  } catch (err) {
    return `続き実行の会話を読めませんでした: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function pruneOldSessions(dir: string): void {
  try {
    const now = Date.now();
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const p = path.join(dir, name);
      if (now - fs.statSync(p).mtimeMs > SESSION_RETENTION_MS) fs.rmSync(p, { force: true });
    }
  } catch {
    // 掃除の失敗は無視
  }
}
