/**
 * Turns a stream of microphone samples into pitch frames: one every 20 ms, in batches of
 * ten (five messages a second). Pure, so it runs in the audio worklet and in unit tests.
 *
 * Per sample it does very little: a DC blocker and a cheap low-pass before thinning the
 * signal to about 16 kHz (pitch up to 1000 Hz does not need more, and the detector's cost
 * falls with the square of the rate). Per frame it measures the level and, only when the
 * frame is loud enough to be someone singing into this phone, runs the detector.
 *
 * Each frame describes the 40 ms of sound that ended when the frame was made; its time is
 * the middle of that span. The framer also keeps a mapping from sample count to wall-clock
 * time (see `SampleClock`), so a batch can say when its first frame was captured.
 */
import { YinDetector } from "./yin";

/** Singing range looked for. The detector is given a little more room at both ends. */
export const PITCH_MIN_HZ = 80;
export const PITCH_MAX_HZ = 1000;
const RANGE_MARGIN = 1.07;

export const HOP_MS = 20;
/** Frames per message: 10 × 20 ms = five messages a second. */
export const BATCH_FRAMES = 10;
/** Sound analysed for one frame, in hops. */
const SPAN_HOPS = 2;
/** The detector works at the first rate at or above this that divides the input rate. */
const TARGET_RATE = 14000;
/** Below this level (linear, 1.0 is full scale) a frame is "too quiet": no pitch is reported. */
export const MIN_RMS = 0.01;
/** Corner of the DC blocker. Also keeps handling noise and mains hum out of the level. */
const HIGHPASS_HZ = 50;

export interface PitchBatch {
  /** Hz per frame; 0 for unvoiced or too quiet. */
  f0: number[];
  /** Level per frame (linear, of the same 40 ms the pitch was measured on). */
  rms: number[];
  hopMs: number;
  /**
   * Wall-clock time (the scale of `Date.now()`) at which the middle of the first frame's
   * sound reached the detector. Capture delay before that is the caller's to subtract.
   */
  firstFrameAtMs: number;
  /** Index of the first frame since the last reset: consecutive batches are contiguous. */
  firstFrame: number;
  /** Wall-clock time at which the block that completed this batch was processed. */
  producedAtMs: number;
}

export interface FramerOptions {
  sampleRate: number;
  minRms?: number;
  batchFrames?: number;
}

/**
 * Sample count → wall-clock time. The audio thread hands over samples in bursts, so the
 * clock reading taken with one block says little about that block; but a sample can never
 * be processed before it was captured, so the earliest "clock − elapsed audio" seen
 * recently is the best estimate of when sample 0 happened. A slow leak follows clock
 * drift, and a jump (a glitch, a suspended context) starts the estimate afresh.
 */
export class SampleClock {
  private base = Number.NaN;
  private lastSamples = 0;
  private readonly msPerSample: number;

  /** How fast the estimate may creep later, in ms per second of audio (clock drift is far smaller). */
  static readonly LEAK_MS_PER_S = 1;
  /** A block this much later than expected means the stream was interrupted. */
  static readonly JUMP_MS = 250;

  constructor(sampleRate: number) {
    this.msPerSample = 1000 / sampleRate;
  }

  /** `samplesSoFar` samples have been handed over in total; the clock reads `nowMs`. */
  observe(samplesSoFar: number, nowMs: number): void {
    const candidate = nowMs - samplesSoFar * this.msPerSample;
    if (Number.isNaN(this.base) || candidate < this.base || candidate - this.base > SampleClock.JUMP_MS) {
      this.base = candidate;
    } else {
      const leak = ((samplesSoFar - this.lastSamples) * this.msPerSample * SampleClock.LEAK_MS_PER_S) / 1000;
      this.base = Math.min(candidate, this.base + leak);
    }
    this.lastSamples = samplesSoFar;
  }

  /** Wall-clock time of the given sample index. NaN before the first observation. */
  timeOf(sampleIndex: number): number {
    return this.base + sampleIndex * this.msPerSample;
  }

  reset(): void {
    this.base = Number.NaN;
    this.lastSamples = 0;
  }
}

export class PitchFramer {
  readonly sampleRate: number;
  /** Input samples per frame. Not always a whole number (20 ms of 11025 Hz is 220.5). */
  readonly hopSamples: number;
  /** Rate the detector works at. */
  readonly analysisRate: number;

  private readonly emit: (batch: PitchBatch) => void;
  private readonly minRms: number;
  private readonly batchFrames: number;
  private readonly decimation: number;
  private readonly detector: YinDetector;
  private readonly clock: SampleClock;

  // DC blocker
  private readonly hpCoeff: number;
  private hpPrevIn = 0;
  private hpPrevOut = 0;
  // two moving averages in a row (a triangular low-pass) before keeping every Mth sample
  private readonly box1: Float64Array;
  private readonly box2: Float64Array;
  private boxAt = 0;
  private phase = 0;
  // The most recent analysis samples. Twice the detector's size, so that the newest `size`
  // samples are always one contiguous stretch ending at `recentEnd` (moved back to the front
  // only once per `size` samples).
  private readonly recent: Float32Array;
  private readonly span: number;
  private recentEnd = 0;
  private recentCount = 0;

  private samplesIn = 0;
  private nextHopEnd: number;
  private hopEnergy = 0;
  private hopCount = 0;
  private prevEnergy = 0;
  private prevCount = 0;
  private frames = 0;
  private batchF0: number[] = [];
  private batchRms: number[] = [];
  private batchFirstFrame = 0;
  private batchFirstCentre = 0;

  constructor(options: FramerOptions, emit: (batch: PitchBatch) => void) {
    this.emit = emit;
    this.sampleRate = options.sampleRate;
    this.minRms = options.minRms ?? MIN_RMS;
    this.batchFrames = options.batchFrames ?? BATCH_FRAMES;
    this.hopSamples = (this.sampleRate * HOP_MS) / 1000;
    this.nextHopEnd = this.hopSamples;

    this.decimation = Math.max(1, Math.floor(this.sampleRate / TARGET_RATE));
    this.analysisRate = this.sampleRate / this.decimation;
    this.box1 = new Float64Array(this.decimation);
    this.box2 = new Float64Array(this.decimation);

    const minHz = PITCH_MIN_HZ / RANGE_MARGIN;
    const maxHz = Math.min(PITCH_MAX_HZ * RANGE_MARGIN, this.analysisRate / 4);
    const span = Math.floor((this.analysisRate * HOP_MS * SPAN_HOPS) / 1000);
    const tauMax = Math.ceil(this.analysisRate / minHz);
    this.detector = new YinDetector({ sampleRate: this.analysisRate, minHz, maxHz, windowSize: span - tauMax - 2 });
    this.span = this.detector.size;
    this.recent = new Float32Array(this.span * 2);

    this.hpCoeff = Math.exp((-2 * Math.PI * HIGHPASS_HZ) / this.sampleRate);
    this.clock = new SampleClock(this.sampleRate);
  }

  /** Forget everything: the next sample is the start of a new, unrelated stretch of sound. */
  reset(): void {
    this.hpPrevIn = this.hpPrevOut = 0;
    this.box1.fill(0);
    this.box2.fill(0);
    this.boxAt = this.phase = 0;
    this.recent.fill(0);
    this.recentEnd = this.recentCount = 0;
    this.samplesIn = 0;
    this.nextHopEnd = this.hopSamples;
    this.hopEnergy = this.prevEnergy = 0;
    this.hopCount = this.prevCount = 0;
    this.frames = 0;
    this.batchF0 = [];
    this.batchRms = [];
    this.clock.reset();
  }

  /**
   * Hand over the next block of mono samples. `nowMs` is the wall clock at the moment the
   * block is processed. A null block stands for `length` samples of silence.
   */
  push(samples: ArrayLike<number> | null, nowMs: number, length: number = samples ? samples.length : 0): void {
    const m = this.decimation;
    const box1 = this.box1;
    const box2 = this.box2;
    const recent = this.recent;
    const span = this.span;

    for (let i = 0; i < length; i++) {
      const input = samples ? samples[i] : 0;
      // DC blocker: y[n] = x[n] − x[n−1] + R·y[n−1]
      const x = input - this.hpPrevIn + this.hpCoeff * this.hpPrevOut;
      this.hpPrevIn = input;
      this.hpPrevOut = x;

      this.hopEnergy += x * x;
      this.hopCount += 1;

      // low-pass, then keep every Mth sample
      let filtered = x;
      if (m > 1) {
        box1[this.boxAt] = x;
        let sum1 = 0;
        for (let k = 0; k < m; k++) sum1 += box1[k];
        box2[this.boxAt] = sum1 / m;
        let sum2 = 0;
        for (let k = 0; k < m; k++) sum2 += box2[k];
        filtered = sum2 / m;
        this.boxAt = (this.boxAt + 1) % m;
      }
      this.phase += 1;
      if (this.phase >= m) {
        this.phase = 0;
        if (this.recentEnd === recent.length) {
          recent.copyWithin(0, recent.length - span + 1);
          this.recentEnd = span - 1;
        }
        recent[this.recentEnd++] = filtered;
        if (this.recentCount < span) this.recentCount += 1;
      }

      this.samplesIn += 1;
      if (this.samplesIn >= this.nextHopEnd) this.frame();
    }
    this.clock.observe(this.samplesIn, nowMs);
    this.flush(nowMs);
  }

  private frame(): void {
    const energy = this.hopEnergy + this.prevEnergy;
    const count = this.hopCount + this.prevCount;
    const rms = count > 0 ? Math.sqrt(energy / count) : 0;
    this.prevEnergy = this.hopEnergy;
    this.prevCount = this.hopCount;
    this.hopEnergy = 0;
    this.hopCount = 0;

    let f0 = 0;
    if (rms >= this.minRms && this.recentCount >= this.span) {
      f0 = this.detector.detect(this.recent, this.recentEnd - this.span);
      if (f0 < PITCH_MIN_HZ / RANGE_MARGIN || f0 > PITCH_MAX_HZ * RANGE_MARGIN) f0 = 0;
    }

    if (this.batchF0.length === 0) {
      this.batchFirstFrame = this.frames;
      // The middle of the analysed span: one hop before the sample that completed this frame.
      this.batchFirstCentre = this.nextHopEnd - this.hopSamples * (SPAN_HOPS / 2);
    }
    this.batchF0.push(Math.round(f0 * 10) / 10);
    this.batchRms.push(Math.round(rms * 10000) / 10000);
    this.frames += 1;
    this.nextHopEnd += this.hopSamples;
  }

  /** Emit finished batches. Called once per block, after the clock has seen that block. */
  private flush(nowMs: number): void {
    while (this.batchF0.length >= this.batchFrames) {
      const f0 = this.batchF0.splice(0, this.batchFrames);
      const rms = this.batchRms.splice(0, this.batchFrames);
      this.emit({
        f0,
        rms,
        hopMs: HOP_MS,
        firstFrameAtMs: this.clock.timeOf(this.batchFirstCentre),
        firstFrame: this.batchFirstFrame,
        producedAtMs: nowMs,
      });
      this.batchFirstFrame += this.batchFrames;
      this.batchFirstCentre += this.hopSamples * this.batchFrames;
    }
  }
}
