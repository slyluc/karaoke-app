/**
 * A small radix-2 FFT with a Hann window, for the feedback guard. The detector does its own
 * transform (rather than using AnalyserNode's) so the exact same numbers come out in the
 * browser and in the unit tests.
 */
export class Spectrum {
  readonly size: number;
  /** Number of usable bins (0 .. size/2). */
  readonly bins: number;
  private readonly window: Float32Array;
  private readonly cos: Float32Array;
  private readonly sin: Float32Array;
  private readonly reverse: Uint32Array;
  private readonly re: Float32Array;
  private readonly im: Float32Array;

  constructor(size: number) {
    if (size < 8 || (size & (size - 1)) !== 0) throw new Error("FFT size must be a power of two");
    this.size = size;
    this.bins = size / 2 + 1;
    this.window = new Float32Array(size);
    for (let i = 0; i < size; i++) this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
    this.cos = new Float32Array(size / 2);
    this.sin = new Float32Array(size / 2);
    for (let i = 0; i < size / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / size);
      this.sin[i] = Math.sin((2 * Math.PI * i) / size);
    }
    const bits = Math.log2(size);
    this.reverse = new Uint32Array(size);
    for (let i = 0; i < size; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.reverse[i] = r;
    }
    this.re = new Float32Array(size);
    this.im = new Float32Array(size);
  }

  /**
   * Level of each bin in dBFS, written to `out` (length `bins`). A full-scale sine exactly
   * on a bin reads 0 dB. Uses the last `size` samples of `samples`.
   */
  levelsDb(samples: Float32Array, out: Float32Array): void {
    const { size, re, im, window, reverse, cos, sin } = this;
    const offset = Math.max(0, samples.length - size);
    for (let i = 0; i < size; i++) {
      re[reverse[i]] = (samples[offset + i] ?? 0) * window[i];
      im[i] = 0;
    }
    for (let half = 1; half < size; half *= 2) {
      const step = size / (half * 2);
      for (let start = 0; start < size; start += half * 2) {
        for (let k = 0; k < half; k++) {
          const wr = cos[k * step];
          const wi = -sin[k * step];
          const a = start + k;
          const b = a + half;
          const tr = re[b] * wr - im[b] * wi;
          const ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
    // Hann window: a sine of amplitude A on a bin gives |X| = A * size / 4.
    const scale = 4 / size;
    for (let i = 0; i < this.bins; i++) {
      const magnitude = Math.sqrt(re[i] * re[i] + im[i] * im[i]) * scale;
      out[i] = magnitude > 1e-10 ? 20 * Math.log10(magnitude) : -200;
    }
  }
}
