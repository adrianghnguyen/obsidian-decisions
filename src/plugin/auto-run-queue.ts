export interface AutoRunQueueOptions<T> {
  process: (item: T, signal: AbortSignal) => Promise<void>;
  isFatalError?: (err: unknown) => boolean;
  onFatalError?: (err: unknown, droppedCount: number) => void;
  onError?: (item: T, err: unknown) => void;
  fatalNoticeCooldownMs?: number;
  now?: () => number;
}

const DEFAULT_FATAL_NOTICE_COOLDOWN_MS = 60_000;

export class AutoRunQueue<T> {
  private readonly processItem: (item: T, signal: AbortSignal) => Promise<void>;
  private readonly isFatalError: (err: unknown) => boolean;
  private readonly onFatalError?: (err: unknown, droppedCount: number) => void;
  private readonly onError?: (item: T, err: unknown) => void;
  private readonly fatalNoticeCooldownMs: number;
  private readonly now: () => number;

  private readonly pending = new Map<string, T>();
  private readonly order: string[] = [];
  private activeKey: string | null = null;
  private activeAbortController: AbortController | null = null;
  private draining = false;
  private disposed = false;
  private lastFatalNoticeAt = -Infinity;

  constructor(options: AutoRunQueueOptions<T>) {
    this.processItem = options.process;
    this.isFatalError = options.isFatalError ?? (() => false);
    this.onFatalError = options.onFatalError;
    this.onError = options.onError;
    this.fatalNoticeCooldownMs =
      options.fatalNoticeCooldownMs ?? DEFAULT_FATAL_NOTICE_COOLDOWN_MS;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.pending.size;
  }

  get isBusy(): boolean {
    return this.draining;
  }

  enqueue(key: string, item: T): void {
    if (this.disposed) {
      return;
    }

    if (this.pending.has(key)) {
      this.pending.set(key, item);
    } else {
      this.pending.set(key, item);
      this.order.push(key);
    }

    if (!this.draining) {
      void this.drain();
    }
  }

  clear(): number {
    const dropped = this.pending.size;
    this.pending.clear();
    this.order.length = 0;
    return dropped;
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
    this.activeAbortController?.abort();
    this.activeAbortController = null;
  }

  private async drain(): Promise<void> {
    if (this.draining) {
      return;
    }
    this.draining = true;

    try {
      while (!this.disposed && this.order.length > 0) {
        const key = this.order.shift();
        if (key === undefined) {
          break;
        }
        const item = this.pending.get(key);
        if (item === undefined) {
          continue;
        }
        this.pending.delete(key);

        const controller = new AbortController();
        this.activeKey = key;
        this.activeAbortController = controller;

        try {
          await this.processItem(item, controller.signal);
        } catch (err) {
          if (this.disposed || controller.signal.aborted) {
            break;
          }
          if (this.isFatalError(err)) {
            const droppedCount = this.clear();
            const timestamp = this.now();
            if (timestamp - this.lastFatalNoticeAt >= this.fatalNoticeCooldownMs) {
              this.lastFatalNoticeAt = timestamp;
              this.onFatalError?.(err, droppedCount);
            }
            break;
          }
          this.onError?.(item, err);
        } finally {
          if (this.activeKey === key) {
            this.activeKey = null;
          }
          if (this.activeAbortController === controller) {
            this.activeAbortController = null;
          }
        }
      }
    } finally {
      this.draining = false;
      if (!this.disposed && this.order.length > 0) {
        void this.drain();
      }
    }
  }
}
