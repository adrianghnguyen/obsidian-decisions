import { DecisionsAbortError } from "./decisions-client";

export interface RateBudgetOptions {
  maxRequestsPerMinute: number;
  maxTokensPerMinute: number;
  windowMs?: number;
}

export interface PacingChangeInfo {
  waiting: boolean;
  waitMs: number;
}

export interface AdaptivePoolOptions {
  maxConcurrency: number;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onConcurrencyChange?: (activeLimit: number) => void;
  rateBudget?: RateBudgetOptions;
  onPacingChange?: (info: PacingChangeInfo | null) => void;
}

export interface AdaptivePoolRunOptions<T> {
  estimateTokens?: (item: T) => number;
}

const DEFAULT_RATE_WINDOW_MS = 60_000;

interface RateWindowEntry {
  at: number;
  tokens: number;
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
  private readonly rateBudget?: {
    maxRequestsPerMinute: number;
    maxTokensPerMinute: number;
    windowMs: number;
  };
  private readonly onPacingChange?: (info: PacingChangeInfo | null) => void;
  private readonly runController = new AbortController();

  private currentLimit: number;
  private pauseUntilMs = 0;
  private cleanStreak = 0;
  private windowEntries: RateWindowEntry[] = [];
  private windowTokens = 0;
  private pacingActive = false;

  constructor(options: AdaptivePoolOptions) {
    this.maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency));
    this.currentLimit = this.maxConcurrency;
    this.externalSignal = options.signal;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultAbortableSleep;
    this.onConcurrencyChange = options.onConcurrencyChange;
    if (options.rateBudget) {
      this.rateBudget = {
        maxRequestsPerMinute: Math.max(1, Math.floor(options.rateBudget.maxRequestsPerMinute)),
        maxTokensPerMinute: Math.max(1, Math.floor(options.rateBudget.maxTokensPerMinute)),
        windowMs: Math.max(1, Math.floor(options.rateBudget.windowMs ?? DEFAULT_RATE_WINDOW_MS)),
      };
    }
    this.onPacingChange = options.onPacingChange;
  }

  private pruneRateWindow(currentNow: number): void {
    if (!this.rateBudget) return;
    const cutoff = currentNow - this.rateBudget.windowMs;
    while (this.windowEntries.length > 0 && this.windowEntries[0].at <= cutoff) {
      const removed = this.windowEntries.shift()!;
      this.windowTokens -= removed.tokens;
    }
    if (this.windowEntries.length === 0) {
      this.windowTokens = 0;
    }
  }

  private computeRateWaitMs(currentNow: number, estTokens: number): number {
    if (!this.rateBudget) return 0;
    this.pruneRateWindow(currentNow);
    if (this.windowEntries.length === 0) {
      // Never deadlock on a single oversized note
      return 0;
    }
    const { maxRequestsPerMinute, maxTokensPerMinute, windowMs } = this.rateBudget;
    let remainingReqs = this.windowEntries.length;
    let remainingTokens = this.windowTokens;
    if (
      remainingReqs + 1 <= maxRequestsPerMinute &&
      remainingTokens + estTokens <= maxTokensPerMinute
    ) {
      return 0;
    }

    let waitUntil = currentNow;
    for (const entry of this.windowEntries) {
      remainingReqs -= 1;
      remainingTokens -= entry.tokens;
      waitUntil = entry.at + windowMs;
      if (
        remainingReqs === 0 ||
        (remainingReqs + 1 <= maxRequestsPerMinute &&
          remainingTokens + estTokens <= maxTokensPerMinute)
      ) {
        break;
      }
    }
    return Math.max(1, waitUntil - currentNow);
  }

  private setPacing(info: PacingChangeInfo | null): void {
    if (info === null) {
      if (this.pacingActive) {
        this.pacingActive = false;
        this.onPacingChange?.(null);
      }
      return;
    }
    this.pacingActive = true;
    this.onPacingChange?.(info);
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
    worker: (item: T, index: number, signal: AbortSignal) => Promise<R>,
    runOptions?: AdaptivePoolRunOptions<T>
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
        let rateWaiting = false;

        const maybeFinish = () => {
          if (settled) return;
          if (inFlight === 0 && (nextIndex >= items.length || this.runController.signal.aborted)) {
            this.setPacing(null);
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

        const waitForRateGate = async (waitMs: number): Promise<boolean> => {
          this.setPacing({ waiting: true, waitMs });
          try {
            await this.sleep(waitMs, this.runController.signal);
            return !this.runController.signal.aborted;
          } catch {
            return false;
          }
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
            const currentNow = this.now();
            const remainingPause = this.pauseUntilMs - currentNow;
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
            const item = items[idx];
            const estTokens = this.rateBudget
              ? Math.max(1, Math.floor(runOptions?.estimateTokens?.(item) ?? 1))
              : 0;

            if (this.rateBudget) {
              const rateWaitMs = this.computeRateWaitMs(currentNow, estTokens);
              if (rateWaitMs > 0) {
                if (!rateWaiting) {
                  rateWaiting = true;
                  void waitForRateGate(rateWaitMs).then((canContinue) => {
                    rateWaiting = false;
                    if (canContinue) {
                      pump();
                    } else {
                      maybeFinish();
                    }
                  });
                }
                return;
              }
              this.setPacing(null);
              this.windowEntries.push({ at: currentNow, tokens: estTokens });
              this.windowTokens += estTokens;
            }

            nextIndex += 1;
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
      this.setPacing(null);
      cleanupRunAbort();
      this.externalSignal?.removeEventListener("abort", onExternalAbort);
    }

    return results;
  }
}
