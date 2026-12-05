/** Level measurement helpers shared by the meters, the tests and the feedback guard. */

export interface Level {
  /** Root mean square, linear (1.0 = full scale). */
  rms: number;
  /** Largest absolute sample, linear. */
  peak: number;
}

export const SILENT: Level = { rms: 0, peak: 0 };

/** RMS and peak of a block of samples. */
export function measure(samples: Float32Array): Level {
  let sum = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    sum += v * v;
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
  }
  return { rms: samples.length ? Math.sqrt(sum / samples.length) : 0, peak };
}

/** A reusable reader for one AnalyserNode (allocates its buffer once). */
export class LevelTap {
  private readonly buffer: Float32Array<ArrayBuffer>;

  constructor(readonly analyser: AnalyserNode) {
    this.buffer = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
  }

  /** The most recent `fftSize` samples that passed through the analyser. */
  samples(): Float32Array {
    this.analyser.getFloatTimeDomainData(this.buffer);
    return this.buffer;
  }

  read(): Level {
    return measure(this.samples());
  }
}

/** The power-of-two analyser size that covers at least `seconds` of audio at this sample rate. */
export function fftSizeFor(sampleRate: number, seconds = 0.04): number {
  let size = 1024;
  while (size < sampleRate * seconds && size < 32768) size *= 2;
  return size;
}

/** Create an analyser used purely as a measuring point (its output goes nowhere). */
export function createTap(ctx: BaseAudioContext, source: AudioNode, fftSize: number = fftSizeFor(ctx.sampleRate)): LevelTap {
  const analyser = ctx.createAnalyser();
  analyser.fftSize = fftSize;
  analyser.smoothingTimeConstant = 0;
  source.connect(analyser);
  return new LevelTap(analyser);
}

/** Accumulates levels over a window (for example the 200 ms between two `mic.level` messages). */
export class LevelWindow {
  private sumSquares = 0;
  private count = 0;
  private peak = 0;

  add(level: Level): void {
    this.sumSquares += level.rms * level.rms;
    this.count += 1;
    if (level.peak > this.peak) this.peak = level.peak;
  }

  /** Returns the level over the window and starts a new one. */
  take(): Level {
    const level = { rms: this.count ? Math.sqrt(this.sumSquares / this.count) : 0, peak: this.peak };
    this.sumSquares = 0;
    this.count = 0;
    this.peak = 0;
    return level;
  }
}
