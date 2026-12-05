/**
 * Howl (acoustic feedback) detection.
 *
 * Feedback between a phone's microphone and the loudspeakers shows up as one narrow
 * spectral peak that stays on the same frequency and does not fade. A sung note looks
 * different: it has strong harmonics next to its fundamental and it moves. The detector
 * therefore asks, for every analysis frame:
 *
 *   1. is the strongest peak loud enough to matter?
 *   2. is it narrow (far above the bins a few steps to either side)?
 *   3. does it dominate (far above the second strongest peak anywhere in the band,
 *      harmonics included)?
 *
 * and reports a howl only when the same peak has passed all three, on the same frequency
 * and without fading, for a few hundred milliseconds.
 *
 * Pure: samples in, events out. The feedback guard feeds it from the microphone bus.
 */
import { Spectrum } from "./fft";

export interface HowlOptions {
  /** Band that is searched. */
  minHz: number;
  maxHz: number;
  /** A peak quieter than this (dBFS) is ignored. */
  minLevelDb: number;
  /** The peak must be this far above the bins 4 to 8 steps away on either side. */
  minNeighbourDb: number;
  /** The peak must be this far above the second strongest peak in the band. */
  minDominanceDb: number;
  /** How long the peak has to stay put before it is called a howl. */
  holdMs: number;
  /** A candidate that falls this far below its own maximum is fading, so not feedback. */
  maxFadeDb: number;
  /** After reporting, wait this long before listening again (the filter needs time to act). */
  cooldownMs: number;
}

export const DEFAULT_HOWL_OPTIONS: HowlOptions = {
  minHz: 150,
  maxHz: 8000,
  minLevelDb: -45,
  minNeighbourDb: 12,
  minDominanceDb: 8,
  holdMs: 300,
  maxFadeDb: 6,
  cooldownMs: 600,
};

export interface HowlEvent {
  freqHz: number;
  levelDb: number;
}

/** What one frame looks like to the detector (exposed for tests and tuning). */
export interface FrameAnalysis {
  bin: number;
  freqHz: number;
  levelDb: number;
  neighbourDb: number;
  dominanceDb: number;
  suspicious: boolean;
}

interface Candidate {
  bin: number;
  sinceMs: number;
  hits: number;
  misses: number;
  maxLevelDb: number;
  lastFreqHz: number;
  lastLevelDb: number;
}

const NEIGHBOUR_FROM = 4;
const NEIGHBOUR_TO = 8;
/** Bins around the main peak that belong to it (not counted as a "second peak"). */
const PEAK_SKIRT = 8;

export class HowlDetector {
  readonly options: HowlOptions;
  private readonly spectrum: Spectrum;
  private readonly levels: Float32Array;
  private readonly binHz: number;
  private readonly minBin: number;
  private readonly maxBin: number;
  private candidate: Candidate | null = null;
  private quietUntilMs = -Infinity;

  constructor(
    readonly sampleRate: number,
    readonly fftSize: number,
    options: Partial<HowlOptions> = {},
  ) {
    this.options = { ...DEFAULT_HOWL_OPTIONS, ...options };
    this.spectrum = new Spectrum(fftSize);
    this.levels = new Float32Array(this.spectrum.bins);
    this.binHz = sampleRate / fftSize;
    this.minBin = Math.max(NEIGHBOUR_TO + 1, Math.ceil(this.options.minHz / this.binHz));
    this.maxBin = Math.min(this.spectrum.bins - NEIGHBOUR_TO - 2, Math.floor(this.options.maxHz / this.binHz));
  }

  /** Look at one block of samples (the most recent `fftSize` are used). */
  analyse(samples: Float32Array): FrameAnalysis {
    const { levels, minBin, maxBin } = this;
    this.spectrum.levelsDb(samples, levels);

    let bin = minBin;
    for (let i = minBin + 1; i <= maxBin; i++) if (levels[i] > levels[bin]) bin = i;

    // Parabolic interpolation between the peak bin and its neighbours: better than one bin of resolution.
    const left = levels[bin - 1];
    const mid = levels[bin];
    const right = levels[bin + 1];
    const denominator = left - 2 * mid + right;
    const shift = denominator < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (left - right)) / denominator)) : 0;
    const levelDb = mid - 0.25 * (left - right) * shift;

    let neighbour = -200;
    for (let d = NEIGHBOUR_FROM; d <= NEIGHBOUR_TO; d++) {
      neighbour = Math.max(neighbour, levels[bin - d], levels[bin + d]);
    }
    let second = -200;
    for (let i = minBin; i <= maxBin; i++) {
      if (Math.abs(i - bin) > PEAK_SKIRT && levels[i] > second) second = levels[i];
    }

    const neighbourDb = mid - neighbour;
    const dominanceDb = mid - second;
    const suspicious = levelDb >= this.options.minLevelDb && neighbourDb >= this.options.minNeighbourDb && dominanceDb >= this.options.minDominanceDb;
    return { bin, freqHz: (bin + shift) * this.binHz, levelDb, neighbourDb, dominanceDb, suspicious };
  }

  /**
   * Feed the next block. `nowMs` is any monotonic clock. Returns an event the moment a howl
   * is confirmed, otherwise null.
   */
  push(samples: Float32Array, nowMs: number): HowlEvent | null {
    if (nowMs < this.quietUntilMs) return null;
    const frame = this.analyse(samples);
    const candidate = this.candidate;

    const sameSpot = candidate !== null && Math.abs(frame.bin - candidate.bin) <= 1;
    const fading = candidate !== null && frame.levelDb < candidate.maxLevelDb - this.options.maxFadeDb;
    if (frame.suspicious && sameSpot && !fading) {
      candidate.hits += 1;
      candidate.misses = 0;
      candidate.bin = frame.bin;
      candidate.maxLevelDb = Math.max(candidate.maxLevelDb, frame.levelDb);
      candidate.lastFreqHz = frame.freqHz;
      candidate.lastLevelDb = frame.levelDb;
      if (nowMs - candidate.sinceMs >= this.options.holdMs && candidate.hits >= 3) {
        this.candidate = null;
        this.quietUntilMs = nowMs + this.options.cooldownMs;
        return { freqHz: frame.freqHz, levelDb: frame.levelDb };
      }
      return null;
    }
    if (frame.suspicious && !sameSpot) {
      this.candidate = { bin: frame.bin, sinceMs: nowMs, hits: 1, misses: 0, maxLevelDb: frame.levelDb, lastFreqHz: frame.freqHz, lastLevelDb: frame.levelDb };
      return null;
    }
    // Not suspicious (or fading): one missed frame is forgiven, a second one ends the candidate.
    if (candidate) {
      candidate.misses += 1;
      if (candidate.misses > 1 || fading) this.candidate = null;
    }
    return null;
  }

  /** Forget the current candidate (the microphones went away, the monitor was switched off). */
  reset(): void {
    this.candidate = null;
    this.quietUntilMs = -Infinity;
  }
}
