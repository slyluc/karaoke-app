/**
 * The pitch detector and the framer on synthetic signals. Everything here goes through the
 * same code the audio worklet runs: blocks of 128 samples in, batches of frames out.
 */
import { describe, expect, it } from "vitest";
import { BATCH_FRAMES, HOP_MS, MIN_RMS, PitchFramer, SampleClock, type PitchBatch } from "../../src/pitch/framer";
import { YinDetector, centsBetween } from "../../src/pitch/yin";

const BLOCK = 128;

type Signal = (t: number, n: number) => number;

/** Run a signal through a framer in render-quantum blocks, with a perfect clock. */
function run(signal: Signal, seconds: number, sampleRate = 48000, t0 = 1_000_000): { batches: PitchBatch[]; f0: number[]; rms: number[]; framer: PitchFramer } {
  const batches: PitchBatch[] = [];
  const framer = new PitchFramer({ sampleRate }, (batch) => batches.push(batch));
  const total = Math.floor(seconds * sampleRate);
  const block = new Float32Array(BLOCK);
  for (let start = 0; start < total; start += BLOCK) {
    for (let i = 0; i < BLOCK; i++) block[i] = signal((start + i) / sampleRate, start + i);
    framer.push(block, t0 + ((start + BLOCK) / sampleRate) * 1000);
  }
  return { batches, f0: batches.flatMap((batch) => batch.f0), rms: batches.flatMap((batch) => batch.rms), framer };
}

const sine =
  (hz: number, amplitude = 0.3): Signal =>
  (t) =>
    amplitude * Math.sin(2 * Math.PI * hz * t);

/** A deterministic noise source (mulberry32), so the test is the same on every run. */
function noise(seed: number, amplitude: number): Signal {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return amplitude * ((((x ^ (x >>> 14)) >>> 0) / 4294967296) * 2 - 1);
  };
}

/** Frames after the first few, whose 40 ms of sound were not yet complete. */
const settled = (values: number[]): number[] => values.slice(4);

describe("pitch detection on synthetic signals", () => {
  const notes = [80, 98, 110, 146.83, 196, 220, 261.63, 329.63, 440, 523.25, 659.25, 783.99, 880, 1000];

  for (const sampleRate of [48000, 44100]) {
    it.each(notes)(`a pure tone of %s Hz at ${sampleRate} Hz is found within a few cents`, (hz) => {
      const { f0 } = run(sine(hz), 1, sampleRate);
      const voiced = settled(f0);
      expect(voiced.length).toBeGreaterThanOrEqual(40);
      const worst = Math.max(...voiced.map((value) => (value > 0 ? Math.abs(centsBetween(value, hz)) : Infinity)));
      expect(worst).toBeLessThan(3);
    });
  }

  it.each([16000, 22050, 24000, 32000, 96000])("works at an input rate of %s Hz", (sampleRate) => {
    for (const hz of [82.41, 220, 987.77]) {
      const voiced = settled(run(sine(hz), 0.6, sampleRate).f0);
      const worst = Math.max(...voiced.map((value) => (value > 0 ? Math.abs(centsBetween(value, hz)) : Infinity)));
      expect(worst).toBeLessThan(5);
    }
  });

  it("finds the fundamental of a tone rich in harmonics, not an octave above or below", () => {
    for (const hz of [98, 196, 392, 698.46]) {
      const rich: Signal = (t) => {
        let sum = 0;
        for (let k = 1; k <= 8; k++) sum += Math.sin(2 * Math.PI * hz * k * t + k) / k;
        return 0.15 * sum;
      };
      for (const value of settled(run(rich, 0.8).f0)) expect(Math.abs(centsBetween(value, hz))).toBeLessThan(5);
    }
  });

  it("finds the pitch when the fundamental itself is weak (as on a small phone microphone)", () => {
    const hz = 123.47;
    const weights = [0.08, 1, 0.9, 0.6, 0.5, 0.3];
    const voice: Signal = (t) => 0.12 * weights.reduce((sum, weight, index) => sum + weight * Math.sin(2 * Math.PI * hz * (index + 1) * t + index * 0.7), 0);
    for (const value of settled(run(voice, 0.8).f0)) expect(Math.abs(centsBetween(value, hz))).toBeLessThan(5);
  });

  it("follows vibrato around the note", () => {
    const centre = 220;
    const depthCents = 50;
    const rateHz = 5.5;
    // Phase is the integral of the instantaneous frequency.
    let phase = 0;
    const freqAt = (t: number) => centre * 2 ** ((depthCents / 1200) * Math.sin(2 * Math.PI * rateHz * t));
    const vibrato: Signal = (t) => {
      phase += (2 * Math.PI * freqAt(t)) / 48000;
      return 0.3 * Math.sin(phase);
    };
    const voiced = settled(run(vibrato, 2).f0);
    expect(voiced.every((value) => value > 0)).toBe(true);
    const cents = voiced.map((value) => centsBetween(value, centre));
    const mean = cents.reduce((sum, value) => sum + value, 0) / cents.length;
    expect(Math.abs(mean)).toBeLessThan(5);
    // It swings with the voice (most of the 50 cents each way) and never leaves the note.
    expect(Math.max(...cents)).toBeGreaterThan(30);
    expect(Math.min(...cents)).toBeLessThan(-30);
    expect(Math.max(...cents.map(Math.abs))).toBeLessThan(60);
  });

  it("follows a glide, and each frame's time is the middle of the sound it measured", () => {
    const from = 200;
    const octavesPerSecond = 0.5;
    const freqAt = (t: number) => from * 2 ** (octavesPerSecond * t);
    let phase = 0;
    const glide: Signal = (t) => {
      phase += (2 * Math.PI * freqAt(t)) / 48000;
      return 0.3 * Math.sin(phase);
    };
    const { f0 } = run(glide, 2);
    const errors: number[] = [];
    f0.forEach((value, index) => {
      if (index < 4) return;
      expect(value).toBeGreaterThan(0);
      // Frame i is stamped i × 20 ms after the first sample.
      errors.push(centsBetween(value, freqAt((index * HOP_MS) / 1000)));
    });
    const mean = errors.reduce((sum, value) => sum + value, 0) / errors.length;
    // 600 cents per second is 12 cents per frame: a timestamp one frame out would show here.
    expect(Math.abs(mean)).toBeLessThan(4);
    expect(Math.max(...errors.map(Math.abs))).toBeLessThan(8);
  });

  it("reports silence as unvoiced with no level", () => {
    const { f0, rms } = run(() => 0, 1);
    expect(f0.length).toBe(50);
    expect(f0.every((value) => value === 0)).toBe(true);
    expect(rms.every((value) => value === 0)).toBe(true);
  });

  it("reports noise as unvoiced, with its level", () => {
    const { f0, rms } = run(noise(42, 0.3), 4);
    const voiced = f0.filter((value) => value > 0).length;
    expect(voiced / f0.length).toBeLessThan(0.02);
    for (const value of settled(rms)) expect(value).toBeGreaterThan(0.1);
  });

  it("reports a tone that is too quiet as unvoiced, and still measures its level", () => {
    const quiet = run(sine(220, MIN_RMS * 0.9), 0.6); // rms = amplitude / √2, below the gate
    expect(quiet.f0.every((value) => value === 0)).toBe(true);
    for (const value of settled(quiet.rms)) expect(value).toBeCloseTo((MIN_RMS * 0.9) / Math.SQRT2, 3);
    const loudEnough = run(sine(220, MIN_RMS * 2), 0.6);
    expect(settled(loudEnough.f0).every((value) => Math.abs(centsBetween(value, 220)) < 3)).toBe(true);
  });

  it("measures the level of the sound, ignoring a constant offset", () => {
    const { rms, f0 } = run((t) => 0.6 + 0.2 * Math.sin(2 * Math.PI * 330 * t), 1);
    for (const value of settled(rms).slice(10)) expect(value).toBeCloseTo(0.2 / Math.SQRT2, 2);
    for (const value of settled(f0).slice(10)) expect(Math.abs(centsBetween(value, 330))).toBeLessThan(3);
  });

  it("goes unvoiced between notes and finds the next note", () => {
    const melody: Signal = (t) => (t < 0.5 ? 0.3 * Math.sin(2 * Math.PI * 262 * t) : t < 1 ? 0 : 0.3 * Math.sin(2 * Math.PI * 392 * t));
    const { f0 } = run(melody, 1.6);
    // Frame i covers 20 ms either side of i × 20 ms.
    for (let i = 6; i <= 22; i++) expect(Math.abs(centsBetween(f0[i], 262))).toBeLessThan(3);
    for (let i = 28; i <= 47; i++) expect(f0[i]).toBe(0);
    for (let i = 53; i <= 72; i++) expect(Math.abs(centsBetween(f0[i], 392))).toBeLessThan(3);
  });

  it("does not report notes outside the singing range", () => {
    expect(run(sine(50), 0.6).f0.every((value) => value === 0)).toBe(true);
    expect(run(sine(60), 0.6).f0.every((value) => value === 0)).toBe(true);
  });
});

describe("the detector on its own", () => {
  it("needs exactly `size` samples and allocates nothing per call", () => {
    const detector = new YinDetector({ sampleRate: 16000, minHz: 75, maxHz: 1070, windowSize: 425 });
    expect(detector.size).toBe(425 + detector.tauMax + 2);
    const buffer = new Float32Array(detector.size + 100);
    for (let i = 0; i < buffer.length; i++) buffer[i] = Math.sin((2 * Math.PI * 440 * i) / 16000);
    expect(Math.abs(centsBetween(detector.detect(buffer), 440))).toBeLessThan(1);
    expect(Math.abs(centsBetween(detector.detect(buffer, 100), 440))).toBeLessThan(1);
    expect(detector.clarity).toBeGreaterThan(0.95);
  });

  it("returns 0 and no clarity for silence", () => {
    const detector = new YinDetector({ sampleRate: 16000, minHz: 75, maxHz: 1070, windowSize: 425 });
    expect(detector.detect(new Float32Array(detector.size))).toBe(0);
    expect(detector.clarity).toBe(0);
  });
});

describe("frame batching and timestamps", () => {
  it("emits batches of ten contiguous 20 ms frames: five messages a second", () => {
    const { batches } = run(sine(220), 2);
    expect(batches.length).toBe(10);
    batches.forEach((batch, index) => {
      expect(batch.f0.length).toBe(BATCH_FRAMES);
      expect(batch.rms.length).toBe(BATCH_FRAMES);
      expect(batch.hopMs).toBe(20);
      expect(batch.firstFrame).toBe(index * BATCH_FRAMES);
    });
  });

  it("stamps the first frame of each batch with the time its sound was handed over", () => {
    const t0 = 1_765_000_000_000;
    const { batches } = run(sine(220), 2, 48000, t0);
    batches.forEach((batch, index) => {
      // Frame i is centred i × 20 ms after the first sample.
      expect(batch.firstFrameAtMs).toBeCloseTo(t0 + index * BATCH_FRAMES * HOP_MS, 6);
    });
  });

  it("keeps exact time at rates where 20 ms is not a whole number of samples", () => {
    const t0 = 5_000_000;
    for (const sampleRate of [44100, 11025]) {
      const { batches } = run(sine(220), 4, sampleRate, t0);
      expect(batches.length).toBe(20);
      batches.forEach((batch, index) => {
        expect(Math.abs(batch.firstFrameAtMs - (t0 + index * 200))).toBeLessThan(0.1);
      });
    }
  });

  it("is not thrown off by the audio thread handing blocks over in bursts", () => {
    // A phone's audio callback asks for several render quanta at once: here 8 blocks
    // (21 ms of sound) arrive together, stamped with the same clock reading, which is the
    // time the last of them was captured plus a few milliseconds of scheduling noise.
    const sampleRate = 48000;
    const t0 = 2_000_000;
    const batches: PitchBatch[] = [];
    const framer = new PitchFramer({ sampleRate }, (batch) => batches.push(batch));
    const block = new Float32Array(BLOCK);
    const jitter = noise(7, 3);
    let n = 0;
    for (let burst = 0; burst < 200; burst++) {
      const now = Math.floor(t0 + ((n + 8 * BLOCK) / sampleRate) * 1000 + Math.abs(jitter(0, 0)));
      for (let k = 0; k < 8; k++) {
        for (let i = 0; i < BLOCK; i++) block[i] = 0.3 * Math.sin((2 * Math.PI * 220 * (n + i)) / sampleRate);
        framer.push(block, now);
        n += BLOCK;
      }
    }
    expect(batches.length).toBeGreaterThan(15);
    for (const batch of batches.slice(2)) {
      const expected = t0 + batch.firstFrame * HOP_MS;
      // Whole-millisecond clock readings and the jitter cost at most a couple of milliseconds.
      expect(Math.abs(batch.firstFrameAtMs - expected)).toBeLessThan(2.5);
    }
  });

  it("starts again from frame 0 after a reset, with a fresh clock", () => {
    const batches: PitchBatch[] = [];
    const framer = new PitchFramer({ sampleRate: 48000 }, (batch) => batches.push(batch));
    const block = new Float32Array(BLOCK).fill(0.1);
    let n = 0;
    const feed = (count: number, t0: number) => {
      for (let i = 0; i < count; i++) {
        n += BLOCK;
        framer.push(block, t0 + (n / 48000) * 1000);
      }
    };
    feed(100, 1000); // 266 ms: one batch, and part of the next
    expect(batches.length).toBe(1);
    framer.reset();
    n = 0;
    feed(100, 90_000);
    expect(batches.length).toBe(2);
    expect(batches[1].firstFrame).toBe(0);
    expect(batches[1].firstFrameAtMs).toBeCloseTo(90_000, 6);
  });

  it("treats a missing block as silence, so frames stay contiguous", () => {
    const batches: PitchBatch[] = [];
    const framer = new PitchFramer({ sampleRate: 48000 }, (batch) => batches.push(batch));
    let n = 0;
    for (let i = 0; i < 80; i++) {
      n += BLOCK;
      framer.push(null, (n / 48000) * 1000, BLOCK);
    }
    expect(batches.length).toBe(1);
    expect(batches[0].f0).toEqual(new Array(BATCH_FRAMES).fill(0));
    expect(batches[0].rms).toEqual(new Array(BATCH_FRAMES).fill(0));
  });
});

describe("SampleClock", () => {
  it("takes the earliest reading as the truth", () => {
    const clock = new SampleClock(48000);
    clock.observe(480, 1010 + 4); // 10 ms of audio, seen 4 ms late
    clock.observe(960, 1020 + 1); // seen 1 ms late: closer to the truth
    clock.observe(1440, 1030 + 6);
    expect(clock.timeOf(0)).toBeCloseTo(1001, 1);
    expect(clock.timeOf(48000)).toBeCloseTo(2001, 1);
  });

  it("follows a clock that runs slower than the audio only slowly", () => {
    const clock = new SampleClock(48000);
    clock.observe(48000, 2000);
    // One second of audio later the clock says 1.0005 s have passed (500 ppm).
    clock.observe(96000, 3000.5);
    expect(clock.timeOf(0)).toBeCloseTo(1000.5, 3);
    // A burst of lateness is not followed: at most 1 ms per second of audio.
    clock.observe(144000, 4040);
    expect(clock.timeOf(0)).toBeCloseTo(1001.5, 3);
  });

  it("starts afresh after an interruption", () => {
    const clock = new SampleClock(48000);
    clock.observe(48000, 2000);
    clock.observe(96000, 8000); // five seconds vanished: the context was suspended
    expect(clock.timeOf(96000)).toBeCloseTo(8000, 6);
  });

  it("has no time before the first observation", () => {
    expect(Number.isNaN(new SampleClock(48000).timeOf(0))).toBe(true);
  });
});
