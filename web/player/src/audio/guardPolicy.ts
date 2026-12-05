/**
 * What the feedback guard does once a howl has been detected. Pure decision logic:
 *
 * - First choice is a narrow notch filter at the howl's frequency: it removes the ringing
 *   and leaves the voices almost untouched. There are a handful of notch slots.
 * - If the howl comes back on a frequency that already has a notch, or every slot is in
 *   use, the notch is not enough: the monitor (the voices in the speakers) is turned down
 *   in 6 dB steps instead.
 * - Notches stay (they describe the room and where the phones are). The turn-down eases
 *   back by itself after a quiet while.
 */

export type GuardAction =
  | { kind: "notch"; index: number; freqHz: number }
  | { kind: "duck"; duckDb: number; replacedIndex?: number; freqHz?: number }
  | { kind: "release"; duckDb: number };

export interface GuardPolicyOptions {
  slots: number;
  /** Two frequencies closer than this (as a fraction) count as the same howl. */
  sameFrequencyRatio: number;
  duckStepDb: number;
  maxDuckDb: number;
  /** Seconds without a howl before the turn-down starts easing back. */
  releaseAfterMs: number;
  releaseStepDb: number;
  releaseEveryMs: number;
}

export const DEFAULT_GUARD_POLICY: GuardPolicyOptions = {
  slots: 6,
  sameFrequencyRatio: 0.02,
  duckStepDb: 6,
  maxDuckDb: 24,
  releaseAfterMs: 15_000,
  releaseStepDb: 3,
  releaseEveryMs: 5_000,
};

export class GuardPolicy {
  readonly options: GuardPolicyOptions;
  private notches: Array<number | null>;
  private order: number[] = [];
  private duck = 0;
  private lastHowlMs = -Infinity;
  private lastReleaseMs = -Infinity;
  private count = 0;

  constructor(options: Partial<GuardPolicyOptions> = {}) {
    this.options = { ...DEFAULT_GUARD_POLICY, ...options };
    this.notches = new Array<number | null>(this.options.slots).fill(null);
  }

  /** Frequencies of the notch slots (null = free). */
  get slots(): ReadonlyArray<number | null> {
    return this.notches;
  }

  /** Current turn-down of the monitor in dB (0 = none, negative = quieter). */
  get duckDb(): number {
    return this.duck;
  }

  /** Howls caught since the last reset. */
  get howls(): number {
    return this.count;
  }

  onHowl(freqHz: number, nowMs: number): GuardAction {
    this.count += 1;
    this.lastHowlMs = nowMs;
    const { sameFrequencyRatio, duckStepDb, maxDuckDb } = this.options;

    const already = this.notches.findIndex((f) => f !== null && Math.abs(f - freqHz) / freqHz < sameFrequencyRatio);
    if (already !== -1) {
      // The notch is there and it still howls: turn the voices down.
      this.duck = Math.max(-maxDuckDb, this.duck - duckStepDb);
      return { kind: "duck", duckDb: this.duck };
    }

    const free = this.notches.indexOf(null);
    if (free !== -1) {
      this.notches[free] = freqHz;
      this.order.push(free);
      return { kind: "notch", index: free, freqHz };
    }

    // Every slot is taken: reuse the oldest one for the new frequency, and turn down as well.
    const oldest = this.order.shift() ?? 0;
    this.notches[oldest] = freqHz;
    this.order.push(oldest);
    this.duck = Math.max(-maxDuckDb, this.duck - duckStepDb);
    return { kind: "duck", duckDb: this.duck, replacedIndex: oldest, freqHz };
  }

  /** Call regularly. Returns a release step when the turn-down may ease back. */
  tick(nowMs: number): GuardAction | null {
    if (this.duck >= 0) return null;
    const { releaseAfterMs, releaseEveryMs, releaseStepDb } = this.options;
    if (nowMs - this.lastHowlMs < releaseAfterMs || nowMs - this.lastReleaseMs < releaseEveryMs) return null;
    this.lastReleaseMs = nowMs;
    this.duck = Math.min(0, this.duck + releaseStepDb);
    return { kind: "release", duckDb: this.duck };
  }

  reset(): void {
    this.notches.fill(null);
    this.order = [];
    this.duck = 0;
    this.count = 0;
    this.lastHowlMs = -Infinity;
    this.lastReleaseMs = -Infinity;
  }
}
