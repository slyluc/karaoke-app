/**
 * YIN pitch detection (de Cheveigné and Kawahara, 2002), written for singing.
 *
 * Pure number crunching with no browser types, so the same code runs inside the audio
 * worklet and in the unit tests. Nothing is allocated per call: the detector is called
 * fifty times a second on the audio thread.
 *
 * Steps, as in the paper:
 *  1. difference function d(tau) over an integration window,
 *  2. cumulative mean normalised difference d'(tau),
 *  3. the first dip of d' below a threshold (which is what keeps it off the octave below),
 *  4. parabolic interpolation on the raw difference function for a sub-sample period.
 * When no dip gets under the threshold, the deepest dip is accepted if it is still clearly
 * periodic (a breathy or rough voice); otherwise the frame is unvoiced.
 */

export interface YinOptions {
  /** Sample rate of the buffers handed to `detect`. */
  sampleRate: number;
  /** Lowest pitch looked for, in Hz. */
  minHz: number;
  /** Highest pitch looked for, in Hz. */
  maxHz: number;
  /** Number of samples compared at each lag (the integration window). */
  windowSize: number;
  /** A dip of d' below this is taken at once. */
  threshold?: number;
  /** Without such a dip, the deepest one counts if it is below this. */
  looseThreshold?: number;
}

export const YIN_THRESHOLD = 0.15;
export const YIN_LOOSE_THRESHOLD = 0.3;

export class YinDetector {
  readonly sampleRate: number;
  readonly windowSize: number;
  /** Shortest and longest period looked for, in samples. */
  readonly tauMin: number;
  readonly tauMax: number;
  /** Samples `detect` reads: the window plus the longest lag (and two more for the look-ahead). */
  readonly size: number;
  /** How periodic the last voiced frame was: 1 is a perfect repeat, 0 is noise. */
  clarity = 0;

  private readonly threshold: number;
  private readonly looseThreshold: number;
  private readonly diff: Float64Array;
  private readonly cmnd: Float64Array;

  constructor(options: YinOptions) {
    this.sampleRate = options.sampleRate;
    this.windowSize = Math.max(8, Math.floor(options.windowSize));
    this.tauMin = Math.max(2, Math.floor(options.sampleRate / options.maxHz));
    this.tauMax = Math.max(this.tauMin + 2, Math.ceil(options.sampleRate / options.minHz));
    this.size = this.windowSize + this.tauMax + 2;
    this.threshold = options.threshold ?? YIN_THRESHOLD;
    this.looseThreshold = options.looseThreshold ?? YIN_LOOSE_THRESHOLD;
    this.diff = new Float64Array(this.tauMax + 3);
    this.cmnd = new Float64Array(this.tauMax + 3);
  }

  /**
   * The pitch of `size` samples starting at `offset`, in Hz, or 0 when they are not
   * periodic within the range (silence, noise, a note outside the range).
   */
  detect(samples: ArrayLike<number>, offset = 0): number {
    const w = this.windowSize;
    const tauMin = this.tauMin;
    const last = this.tauMax + 1; // one lag past the range, so a dip at tauMax can be recognised
    const diff = this.diff;
    const cmnd = this.cmnd;
    this.clarity = 0;

    // Energy of the window at lag 0, then slid along one sample per lag.
    let energy0 = 0;
    for (let j = 0; j < w; j++) {
      const x = samples[offset + j];
      energy0 += x * x;
    }
    if (!(energy0 > 1e-12 * w)) return 0; // digital silence

    diff[0] = 0;
    cmnd[0] = 1;
    let energyTau = energy0;
    let running = 0;
    let found = -1;
    let best = -1;
    let bestValue = Infinity;
    let computed = 0;

    for (let tau = 1; tau <= last; tau++) {
      const leaving = samples[offset + tau - 1];
      const entering = samples[offset + tau + w - 1];
      energyTau += entering * entering - leaving * leaving;
      let cross = 0;
      for (let j = 0; j < w; j++) cross += samples[offset + j] * samples[offset + j + tau];
      const d = Math.max(0, energy0 + energyTau - 2 * cross);
      diff[tau] = d;
      running += d;
      cmnd[tau] = running > 0 ? (d * tau) / running : 1;
      computed = tau;

      // Is the lag before this one the bottom of a dip?
      const candidate = tau - 1;
      if (candidate < tauMin) continue;
      const value = cmnd[candidate];
      if (value <= cmnd[candidate - 1] && value < cmnd[tau]) {
        if (value < this.threshold) {
          found = candidate;
          break;
        }
        if (value < bestValue) {
          bestValue = value;
          best = candidate;
        }
      }
    }

    let tau0 = found;
    if (tau0 < 0) {
      if (best < 0 || bestValue >= this.looseThreshold) return 0;
      tau0 = best;
    }
    if (tau0 + 1 > computed) return 0;

    // Sub-sample period: a parabola through the raw difference function around its minimum
    // (the normalised function leans slightly towards shorter lags, so the two minima can
    // be one sample apart).
    let centre = tau0;
    if (centre > 1 && diff[centre - 1] < diff[centre]) centre -= 1;
    else if (diff[centre + 1] < diff[centre]) centre += 1;
    if (centre + 1 > computed) {
      // The search stopped right after the dip: work out the one lag the parabola still needs.
      const tau = centre + 1;
      let d = 0;
      for (let j = 0; j < w; j++) {
        const delta = samples[offset + j] - samples[offset + j + tau];
        d += delta * delta;
      }
      diff[tau] = d;
      computed = tau;
    }
    let period = centre;
    if (centre >= 1) {
      const a = diff[centre - 1];
      const b = diff[centre];
      const c = diff[centre + 1];
      const curve = a - 2 * b + c;
      if (curve > 0) {
        const shift = (a - c) / (2 * curve);
        if (shift > -1 && shift < 1) period = centre + shift;
      }
    }
    if (!(period > 0)) return 0;

    this.clarity = Math.min(1, Math.max(0, 1 - cmnd[tau0]));
    return this.sampleRate / period;
  }
}

/** The distance from `reference` to `hz` in cents (hundredths of a semitone). */
export function centsBetween(hz: number, reference: number): number {
  return 1200 * Math.log2(hz / reference);
}
