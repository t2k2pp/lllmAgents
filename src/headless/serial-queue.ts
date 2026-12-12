/**
 * プロセス内で LLM 呼び出しを厳格に直列化する FIFO 逐次実行キュー。
 * 同一ローカル LLM サーバーへの並列ファンアウトを防ぐために使用する。
 */

interface QueueEntry<T> {
  fn: () => Promise<T>;
  signal?: AbortSignal;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
  settled: boolean;
  cleanupAbort?: () => void;
}

export class SerialExecutionQueue {
  private readonly pendingQueue: Array<QueueEntry<unknown>> = [];
  private running = false;

  /** キューにタスクを登録し、先行タスク完了後に FIFO 順で実行する。 */
  enqueue<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal.reason));
    }

    return new Promise<T>((resolve, reject) => {
      const entry: QueueEntry<T> = {
        fn,
        signal,
        resolve,
        reject,
        settled: false,
      };

      if (signal) {
        const onAbort = () => {
          if (entry.settled) return;
          // 待機中のエントリーだけを即時キャンセルする。実行開始後は fn 内の signal ハンドリングに委ねる。
          const idx = this.pendingQueue.indexOf(entry as QueueEntry<unknown>);
          if (idx >= 0) {
            this.pendingQueue.splice(idx, 1);
            entry.settled = true;
            entry.cleanupAbort?.();
            reject(createAbortError(signal.reason));
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        entry.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }

      this.pendingQueue.push(entry as QueueEntry<unknown>);
      void this.drain();
    });
  }

  getStatus(): { running: boolean; pending: number } {
    return {
      running: this.running,
      pending: this.pendingQueue.length,
    };
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.pendingQueue.length > 0) {
        const entry = this.pendingQueue.shift();
        if (!entry || entry.settled) continue;
        entry.cleanupAbort?.();

        if (entry.signal?.aborted) {
          entry.settled = true;
          entry.reject(createAbortError(entry.signal.reason));
          continue;
        }

        try {
          const value = await entry.fn();
          if (!entry.settled) {
            entry.settled = true;
            entry.resolve(value);
          }
        } catch (err) {
          if (!entry.settled) {
            entry.settled = true;
            entry.reject(err);
          }
        }
      }
    } finally {
      this.running = false;
    }
  }
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "Operation aborted");
  err.name = "AbortError";
  return err;
}

/** ヘッドレス実行・MCP サーバーで共有するグローバル逐次実行キュー */
export const globalHeadlessQueue = new SerialExecutionQueue();
