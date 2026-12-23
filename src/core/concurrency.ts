import { DecisionsAbortError } from "./decisions-client";

export interface AdaptivePoolOptions {
  maxConcurrency: number;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onConcurrencyChange?: (activeLimit: number) => void;
}

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DecisionsAbortError());
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DecisionsAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class AdaptiveConcurrencyPool {
  readonly maxConcurrency: number;
  private readonly externalSignal?: AbortSignal;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onConcurrencyChange?: (activeLimit: number) => void;
  private readonly runController = new AbortController();

  private currentLimit: number;
  private pauseUntilMs = 0;
  private cleanStreak = 0;

  constructor(options: AdaptivePoolOptions) {
    this.maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency));
    this.currentLimit = this.maxConcurrency;
    this.externalSignal = options.signal;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultAbortableSleep;
    this.onConcurrencyChange = options.onConcurrencyChange;
  }

  get signal(): AbortSignal {
    return this.runController.signal;
  }

  get activeLimit(): number {
    return this.currentLimit;
  }

  notifyRateLimit(delayMs: number): void {
    const currentNow = this.now();
    const alreadyInPauseWindow = currentNow < this.pauseUntilMs;
    const until = currentNow + Math.max(0, delayMs);
    if (until > this.pauseUntilMs) {
      this.pauseUntilMs = until;
    }
    this.cleanStreak = 0;

    // Halve concurrency at most once per active pause window so a single 429 burst
    // from parallel workers steps 4 -> 2 instead of crashing straight to 1.
    if (alreadyInPauseWindow) {
      return;
    }

    const next = Math.max(1, Math.floor(this.currentLimit / 2));
    if (next < this.currentLimit) {
      this.currentLimit = next;
      this.onConcurrencyChange?.(next);
    }
  }

  notifySuccess(): void {
    if (this.currentLimit >= this.maxConcurrency) {
      return;
    }
    this.cleanStreak += 1;
    const threshold = Math.max(8, this.currentLimit * 4);
    if (this.cleanStreak >= threshold) {
      this.currentLimit += 1;
      this.cleanStreak = 0;
      this.onConcurrencyChange?.(this.currentLimit);
    }
  }

  abortRun(): void {
    if (!this.runController.signal.aborted) {
      this.runController.abort();
    }
  }

  async run<T, R>(
    items: readonly T[],
    worker: (item: T, index: number, signal: AbortSignal) => Promise<R>
  ): Promise<Array<R | undefined>> {
    const results = new Array<R | undefined>(items.length);
    if (items.length === 0) {
      return results;
    }

    if (this.externalSignal?.aborted) {
      this.abortRun();
      return results;
    }

    const onExternalAbort = () => {
      this.abortRun();
    };
    this.externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

    let nextIndex = 0;
    let inFlight = 0;
    let completed = 0;

    let cleanupRunAbort = () => {};

    try {
      await new Promise<void>((resolve) => {
        let settled = false;
        let pauseWaiting = false;

        const maybeFinish = () => {
          if (settled) return;
          if (inFlight === 0 && (nextIndex >= items.length || this.runController.signal.aborted)) {
            settled = true;
            resolve();
          }
        };

        const waitForPauseGate = async (): Promise<boolean> => {
          while (!this.runController.signal.aborted) {
            const targetPause = this.pauseUntilMs;
            const waitMs = targetPause - this.now();
            if (waitMs <= 0) {
              return true;
            }
            try {
              await this.sleep(waitMs, this.runController.signal);
            } catch {
              return false;
            }
            // Prevent hot-spinning if a timer wakes slightly early or a test clock does not advance
            if (this.pauseUntilMs <= targetPause) {
              const currentNow = this.now();
              if (this.pauseUntilMs > currentNow) {
                this.pauseUntilMs = currentNow;
              }
              return !this.runController.signal.aborted;
            }
          }
          return false;
        };

        const pump = (): void => {
          if (settled) return;
          if (this.runController.signal.aborted || nextIndex >= items.length) {
            maybeFinish();
            return;
          }

          while (
            !this.runController.signal.aborted &&
            nextIndex < items.length &&
            inFlight < this.currentLimit
          ) {
            const remainingPause = this.pauseUntilMs - this.now();
            if (remainingPause > 0) {
              if (!pauseWaiting) {
                pauseWaiting = true;
                void waitForPauseGate().then((canContinue) => {
                  pauseWaiting = false;
                  if (canContinue) {
                    pump();
                  } else {
                    maybeFinish();
                  }
                });
              }
              return;
            }

            const idx = nextIndex;
            nextIndex += 1;
            const item = items[idx];
            inFlight += 1;

            void Promise.resolve()
              .then(() => worker(item, idx, this.runController.signal))
              .then((value) => {
                results[idx] = value;
              })
              .catch(() => {
                // Individual workers handle their own errors; swallow here so the pool settles cleanly.
              })
              .finally(() => {
                inFlight -= 1;
                completed += 1;
                if (completed >= items.length || this.runController.signal.aborted) {
                  maybeFinish();
                } else {
                  pump();
                }
              });
          }
        };

        const onRunAbort = () => {
          maybeFinish();
        };
        this.runController.signal.addEventListener("abort", onRunAbort, { once: true });
        cleanupRunAbort = () => {
          this.runController.signal.removeEventListener("abort", onRunAbort);
        };

        pump();
      });
    } finally {
      cleanupRunAbort();
      this.externalSignal?.removeEventListener("abort", onExternalAbort);
    }

    return results;
  }
}
