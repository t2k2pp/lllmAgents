import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SecurityConfig } from "../../src/config/types.js";
import { PermissionManager } from "../../src/security/permission-manager.js";
import { nonTTYReader } from "../../src/utils/non-tty-reader.js";

function makeConfig(overrides: Partial<SecurityConfig> = {}): SecurityConfig {
  return {
    allowedDirectories: [],
    blockedCommands: [],
    rules: { allow: [], deny: [], ask: [] },
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PermissionManager nonInteractive mode", () => {
  it("nonInteractive: true では要確認ツールが stdin 待ちせず即拒否される", async () => {
    const readLineSpy = vi.spyOn(nonTTYReader, "readLine");
    const pm = new PermissionManager(makeConfig(), undefined, { nonInteractive: true });
    expect(pm.isNonInteractive()).toBe(true);

    const writeRes = await pm.checkToolPermission("file_write", {
      file_path: path.join(process.cwd(), "tmp.txt"),
      content: "hello",
    });
    expect(writeRes.allowed).toBe(false);
    expect(writeRes.reason).toContain("非対話モード");

    const bashRes = await pm.checkToolPermission("bash", { command: "echo hi" });
    expect(bashRes.allowed).toBe(false);
    expect(bashRes.reason).toContain("非対話モード");

    const cuRes = await pm.checkToolPermission("computer_click", { window_id: "w1", x: 1, y: 1 });
    expect(cuRes.allowed).toBe(false);
    expect(cuRes.reason).toContain("Native Computer Use");

    expect(readLineSpy).not.toHaveBeenCalled();
  });

  it("nonInteractive + autorunMode でも破壊的コマンド・サンドボックス外・ask ルールは stdin 待ちせず拒否し、サンドボックス内非破壊書き込みは許可する", async () => {
    const readLineSpy = vi.spyOn(nonTTYReader, "readLine");
    const pm = new PermissionManager(
      makeConfig({
        rules: { allow: [], deny: [], ask: ["file_edit"] },
      }),
      undefined,
      { nonInteractive: true },
    );
    pm.setAutorunMode(true);

    const safeWrite = await pm.checkToolPermission("file_write", {
      file_path: path.join(process.cwd(), "safe-file.txt"),
      content: "ok",
    });
    expect(safeWrite.allowed).toBe(true);

    const outsideWrite = await pm.checkToolPermission("file_write", {
      file_path: path.join(os.tmpdir(), "outside-non-interactive", "x.txt"),
      content: "no",
    });
    expect(outsideWrite.allowed).toBe(false);

    const destructiveBash = await pm.checkToolPermission("bash", { command: "git reset --hard HEAD" });
    expect(destructiveBash.allowed).toBe(false);
    expect(destructiveBash.reason).toContain("非対話モード");

    const askEdit = await pm.checkToolPermission("file_edit", {
      file_path: path.join(process.cwd(), "safe-file.txt"),
      old_string: "a",
      new_string: "b",
    });
    expect(askEdit.allowed).toBe(false);

    expect(readLineSpy).not.toHaveBeenCalled();
  });
});
