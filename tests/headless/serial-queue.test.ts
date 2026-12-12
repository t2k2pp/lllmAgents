import { describe, expect, it } from "vitest";
import { SerialExecutionQueue } from "../../src/headless/serial-queue.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("SerialExecutionQueue", () => {
  it("FIFO 順で 1 件ずつ直列実行し、同時実行数を 1 に保つ", async () => {
    const queue = new SerialExecutionQueue();
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];

    const gate1 = deferred<void>();
    const p1 = queue.enqueue(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push("start:1");
      await gate1.promise;
      order.push("end:1");
      active--;
      return "one";
    });

    const p2 = queue.enqueue(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push("start:2");
      order.push("end:2");
      active--;
      return "two";
    });

    const p3 = queue.enqueue(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push("start:3");
      order.push("end:3");
      active--;
      return "three";
    });

    expect(queue.getStatus()).toEqual({ running: true, pending: 2 });
    gate1.resolve();

    await expect(Promise.all([p1, p2, p3])).resolves.toEqual(["one", "two", "three"]);
    expect(maxActive).toBe(1);
    expect(order).toEqual(["start:1", "end:1", "start:2", "end:2", "start:3", "end:3"]);
    expect(queue.getStatus()).toEqual({ running: false, pending: 0 });
  });

  it("先行ジョブが失敗しても後続ジョブを継続して実行する", async () => {
    const queue = new SerialExecutionQueue();
    const p1 = queue.enqueue(async () => {
      throw new Error("boom");
    });
    const p2 = queue.enqueue(async () => "ok");

    await expect(p1).rejects.toThrow("boom");
    await expect(p2).resolves.toBe("ok");
    expect(queue.getStatus()).toEqual({ running: false, pending: 0 });
  });

  it("待機中に AbortSignal が中断されたタスクは実行せず reject し、後続を阻害しない", async () => {
    const queue = new SerialExecutionQueue();
    const gate = deferred<void>();
    const ac = new AbortController();
    let cancelledRan = false;

    const p1 = queue.enqueue(async () => {
      await gate.promise;
      return "first";
    });
    const p2 = queue.enqueue(async () => {
      cancelledRan = true;
      return "second";
    }, ac.signal);
    const p3 = queue.enqueue(async () => "third");

    ac.abort("user cancelled");
    await expect(p2).rejects.toThrow("user cancelled");

    gate.resolve();
    await expect(p1).resolves.toBe("first");
    await expect(p3).resolves.toBe("third");
    expect(cancelledRan).toBe(false);
  });

  it("既に aborted な signal を渡した場合は即 reject する", async () => {
    const queue = new SerialExecutionQueue();
    const ac = new AbortController();
    ac.abort("already aborted");
    let ran = false;

    await expect(
      queue.enqueue(async () => {
        ran = true;
        return 1;
      }, ac.signal),
    ).rejects.toThrow("already aborted");
    expect(ran).toBe(false);
  });
});
