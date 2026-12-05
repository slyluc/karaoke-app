/**
 * Rate limiting for values that change continuously while a finger drags a slider.
 * The first value goes out at once, later ones at most every `intervalMs`, and the last
 * value is always delivered — so the host ends up exactly where the finger stopped.
 */

export interface TimerApi {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realTimers: TimerApi = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class RateLimiter<T> {
  private readonly emit: (value: T) => void;
  private readonly intervalMs: number;
  private readonly timers: TimerApi;
  private lastSentAt = Number.NEGATIVE_INFINITY;
  private pending: { value: T } | null = null;
  private timer: unknown = null;

  constructor(emit: (value: T) => void, intervalMs: number, timers: TimerApi = realTimers) {
    this.emit = emit;
    this.intervalMs = intervalMs;
    this.timers = timers;
  }

  push(value: T): void {
    const now = this.timers.now();
    const wait = this.lastSentAt + this.intervalMs - now;
    if (wait <= 0 && this.timer === null) {
      this.lastSentAt = now;
      this.emit(value);
      return;
    }
    this.pending = { value };
    if (this.timer === null) {
      this.timer = this.timers.setTimeout(() => {
        this.timer = null;
        this.flush();
      }, Math.max(0, wait));
    }
  }

  /** Send the waiting value now (finger lifted). */
  flush(): void {
    if (this.timer !== null) {
      this.timers.clearTimeout(this.timer);
      this.timer = null;
    }
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    this.lastSentAt = this.timers.now();
    this.emit(pending.value);
  }

  /** Forget the waiting value without sending it. */
  cancel(): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
    this.pending = null;
  }
}

/** One limiter per key (for example per mixer path), created on first use. */
export class KeyedRateLimiter<T> {
  private readonly limiters = new Map<string, RateLimiter<T>>();
  private readonly emit: (key: string, value: T) => void;
  private readonly intervalMs: number;
  private readonly timers: TimerApi;

  constructor(emit: (key: string, value: T) => void, intervalMs: number, timers: TimerApi = realTimers) {
    this.emit = emit;
    this.intervalMs = intervalMs;
    this.timers = timers;
  }

  push(key: string, value: T): void {
    let limiter = this.limiters.get(key);
    if (!limiter) {
      limiter = new RateLimiter<T>((v) => this.emit(key, v), this.intervalMs, this.timers);
      this.limiters.set(key, limiter);
    }
    limiter.push(value);
  }

  flush(key?: string): void {
    if (key !== undefined) this.limiters.get(key)?.flush();
    else for (const limiter of this.limiters.values()) limiter.flush();
  }
}
