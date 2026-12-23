import { describe, expect, it, vi } from "vitest";
import { AdaptiveConcurrencyPool } from "../concurrency";
import { DecisionsAbortError } from "../decisions-client";

describe("AdaptiveConcurrencyPool", () => {
  it("enforces maxConcurrency and preserves deterministic output ordering", async () => {
    let active = 0;
    let maxActive = 0;
    const items = Array.from({ length: 12 }, (_, i) => i);

    const pool = new AdaptiveConcurrencyPool({ maxConcurrency: 4 });
    const results = await pool.run(items, async (item) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      // Reverse latency so later items finish before earlier ones
      const delay = (12 - item) * 2;
      await new Promise((r) => setTimeout(r, delay));
      active -= 1;
      return item * 10;
    });

    expect(maxActive).toBe(4);
    expect(results).toEqual(items.map((i) => i * 10));
  });

  it("pauses new dispatches across workers while shared pause gate is active", async () => {
    let nowMs = 1000;
    const sleepCalls: number[] = [];
    const dispatchedAt: number[] = [];

    const pool = new AdaptiveConcurrencyPool({
      maxConcurrency: 2,
      now: () => nowMs,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        nowMs += ms;
      },
    });

    const results = await pool.run([0, 1, 2, 3], async (item) => {
      dispatchedAt.push(nowMs);
      if (item === 0) {
        pool.notifyRateLimit(500);
      }
      await Promise.resolve();
      return item;
    });

    expect(results).toEqual([0, 1, 2, 3]);
    expect(sleepCalls).toContain(500);
    // Items dispatched after the rate limit see advanced clock >= 1500
    expect(dispatchedAt[2]).toBeGreaterThanOrEqual(1500);
    expect(dispatchedAt[3]).toBeGreaterThanOrEqual(1500);
  });

  it("halves concurrency on 429 once per pause epoch and steps back up after sustained clean successes (AIMD)", () => {
    let nowMs = 0;
    const changes: number[] = [];
    const pool = new AdaptiveConcurrencyPool({
      maxConcurrency: 4,
      now: () => nowMs,
      onConcurrencyChange: (limit) => changes.push(limit),
    });

    expect(pool.activeLimit).toBe(4);

    // Burst within the same pause window halves only once: 4 -> 2
    pool.notifyRateLimit(100);
    expect(pool.activeLimit).toBe(2);
    pool.notifyRateLimit(100);
    expect(pool.activeLimit).toBe(2);

    // After pause window expires, next 429 halves again: 2 -> 1
    nowMs = 200;
    pool.notifyRateLimit(100);
    expect(pool.activeLimit).toBe(1);
    nowMs = 400;
    pool.notifyRateLimit(100);
    expect(pool.activeLimit).toBe(1); // floors at 1

    // Additive increase: 1 -> 2 (threshold = max(8, 1*4) = 8)
    for (let i = 0; i < 7; i += 1) pool.notifySuccess();
    expect(pool.activeLimit).toBe(1);
    pool.notifySuccess();
    expect(pool.activeLimit).toBe(2);

    // 2 -> 3 (threshold = max(8, 2*4) = 8)
    for (let i = 0; i < 8; i += 1) pool.notifySuccess();
    expect(pool.activeLimit).toBe(3);

    // 3 -> 4 (threshold = max(8, 3*4) = 12)
    for (let i = 0; i < 11; i += 1) pool.notifySuccess();
    expect(pool.activeLimit).toBe(3);
    pool.notifySuccess();
    expect(pool.activeLimit).toBe(4);

    // Caps at maxConcurrency
    for (let i = 0; i < 30; i += 1) pool.notifySuccess();
    expect(pool.activeLimit).toBe(4);

    expect(changes).toEqual([2, 1, 2, 3, 4]);
  });

  it("aborts in-flight signals immediately on abortRun() and skips remaining queued items", async () => {
    const started: number[] = [];
    let observedAbort = false;

    const pool = new AdaptiveConcurrencyPool({ maxConcurrency: 2 });
    const results = await pool.run([0, 1, 2, 3, 4], async (item, _idx, signal) => {
      started.push(item);
      if (item === 0) {
        pool.abortRun();
        if (signal.aborted) {
          observedAbort = true;
          throw new DecisionsAbortError();
        }
      }
      await new Promise((r) => setTimeout(r, 10));
      return item;
    });

    expect(observedAbort).toBe(true);
    expect(pool.signal.aborted).toBe(true);
    expect(started.length).toBeLessThan(5);
    expect(results[0]).toBeUndefined();
    expect(results[4]).toBeUndefined();
  });

  it("does not dispatch anything when external AbortSignal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const worker = vi.fn(async (item: number) => item);

    const pool = new AdaptiveConcurrencyPool({
      maxConcurrency: 4,
      signal: controller.signal,
    });
    const results = await pool.run([1, 2, 3], worker);

    expect(worker).not.toHaveBeenCalled();
    expect(results).toEqual([undefined, undefined, undefined]);
  });
});
