import { describe, expect, it, vi } from "vitest";
import { DecisionsApiError } from "../../core/decisions-client";
import { AutoRunQueue } from "../auto-run-queue";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("AutoRunQueue", () => {
  it("serializes a burst of 5 items strictly FIFO with deduplication by key", async () => {
    let active = 0;
    let maxConcurrent = 0;
    const processed: string[] = [];

    const queue = new AutoRunQueue<string>({
      process: async (item) => {
        active += 1;
        maxConcurrent = Math.max(maxConcurrent, active);
        processed.push(item);
        await new Promise((r) => setTimeout(r, 5));
        active -= 1;
      },
    });

    queue.enqueue("a.md", "a-v1");
    queue.enqueue("b.md", "b");
    queue.enqueue("c.md", "c");
    queue.enqueue("b.md", "b-updated");
    queue.enqueue("d.md", "d");
    queue.enqueue("e.md", "e");

    // Wait for drain to finish
    await new Promise((r) => setTimeout(r, 120));

    expect(maxConcurrent).toBe(1);
    expect(processed).toEqual(["a-v1", "b-updated", "c", "d", "e"]);
  });

  it("drops remaining burst on fatal error, notifies once, and still runs future edits after recovery", async () => {
    const processed: string[] = [];
    const onFatalError = vi.fn();
    let shouldFail = true;

    const queue = new AutoRunQueue<string>({
      isFatalError: (err) => err instanceof DecisionsApiError && err.kind === "auth",
      onFatalError,
      fatalNoticeCooldownMs: 60_000,
      process: async (item) => {
        processed.push(item);
        if (shouldFail) {
          throw new DecisionsApiError(401, "Bad API key", {
            kind: "auth",
            retryable: false,
          });
        }
      },
    });

    queue.enqueue("1.md", "1.md");
    queue.enqueue("2.md", "2.md");
    queue.enqueue("3.md", "3.md");

    await new Promise((r) => setTimeout(r, 20));

    expect(processed).toEqual(["1.md"]);
    expect(queue.size).toBe(0);
    expect(onFatalError).toHaveBeenCalledTimes(1);
    expect(onFatalError.mock.calls[0][1]).toBe(2);

    // Recover and ensure subsequent enqueue executes normally
    shouldFail = false;
    queue.enqueue("4.md", "4.md");
    await new Promise((r) => setTimeout(r, 20));
    expect(processed).toEqual(["1.md", "4.md"]);
  });

  it("aborts in-flight signal and drops queued items on dispose()", async () => {
    const gate = deferred<void>();
    let observedAborted = false;
    const processed: string[] = [];

    const queue = new AutoRunQueue<string>({
      process: async (item, signal) => {
        processed.push(item);
        signal.addEventListener(
          "abort",
          () => {
            observedAborted = true;
            gate.resolve();
          },
          { once: true }
        );
        await gate.promise;
      },
    });

    queue.enqueue("1.md", "1.md");
    queue.enqueue("2.md", "2.md");
    queue.enqueue("3.md", "3.md");

    // Yield once so item 1 starts processing
    await Promise.resolve();
    expect(queue.size).toBe(2);

    queue.dispose();
    await gate.promise;

    expect(observedAborted).toBe(true);
    expect(queue.size).toBe(0);
    expect(processed).toEqual(["1.md"]);
  });
});
