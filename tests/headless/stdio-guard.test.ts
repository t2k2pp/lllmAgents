import { describe, expect, it } from "vitest";
import { installStdoutGuard, withStdoutGuard } from "../../src/headless/stdio-guard.js";

describe("stdio-guard", () => {
  it("console.log/info/warn/debug を stderr へ送り、生 stdout と分離して restore で元に戻す", async () => {
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const beforeLog = console.log;

    const result = await withStdoutGuard(
      async (writeRawStdout) => {
        console.log("log line", 1);
        console.info("info line");
        console.warn("warn line");
        console.debug("debug line");
        writeRawStdout('{"ok":true}\n');
        return "done";
      },
      {
        stdoutWrite: (chunk) => stdoutChunks.push(chunk),
        stderrWrite: (chunk) => stderrChunks.push(chunk),
      },
    );

    expect(result).toBe("done");
    expect(stdoutChunks).toEqual(['{"ok":true}\n']);
    expect(stderrChunks).toEqual(["log line 1\n", "info line\n", "warn line\n", "debug line\n"]);
    expect(console.log).toBe(beforeLog);
  });

  it("例外が発生しても restore() され、多重 restore() も安全に動作する", async () => {
    const beforeWarn = console.warn;
    const stderrChunks: string[] = [];

    const guard = installStdoutGuard({
      stdoutWrite: () => {},
      stderrWrite: (chunk) => stderrChunks.push(chunk),
    });

    console.warn("inside");
    expect(stderrChunks).toEqual(["inside\n"]);
    guard.restore();
    guard.restore();
    expect(console.warn).toBe(beforeWarn);

    await expect(
      withStdoutGuard(
        async () => {
          throw new Error("failure");
        },
        { stdoutWrite: () => {}, stderrWrite: () => {} },
      ),
    ).rejects.toThrow("failure");
    expect(console.warn).toBe(beforeWarn);
  });
});
