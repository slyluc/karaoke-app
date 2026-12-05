import { describe, expect, it } from "vitest";
import { Spectrum } from "../../src/audio/fft";
import { GuardPolicy } from "../../src/audio/guardPolicy";
import { HowlDetector, type HowlEvent } from "../../src/audio/howl";

const RATE = 48000;
const FFT = 2048;
const HOP_MS = 50;

type Generator = (t: number, i: number) => number;

function render(seconds: number, generator: Generator): Float32Array {
  const out = new Float32Array(Math.round(seconds * RATE));
  for (let i = 0; i < out.length; i++) out[i] = generator(i / RATE, i);
  return out;
}

function makeNoise(seed = 11): () => number {
  let s = seed;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x80000000 - 1;
  };
}

const sine = (hz: number, amplitude: number): Generator => (t) => amplitude * Math.sin(2 * Math.PI * hz * t);

/** A sung note: a fundamental with its harmonics (1/h), optionally with vibrato. */
function voice(f0: number, amplitude: number, vibrato = 0): Generator {
  let phase = 0;
  return (t) => {
    const f = f0 * (1 + vibrato * Math.sin(2 * Math.PI * 5.5 * t));
    phase += (2 * Math.PI * f) / RATE;
    let v = 0;
    for (let h = 1; h <= 8; h++) v += Math.sin(h * phase) / h;
    return amplitude * v * 0.5;
  };
}

const mix =
  (...parts: Generator[]): Generator =>
  (t, i) =>
    parts.reduce((sum, part) => sum + part(t, i), 0);

/** Feed a signal to a detector the way the guard does: the latest window every 50 ms. */
function detect(signal: Float32Array, detector = new HowlDetector(RATE, FFT)): Array<HowlEvent & { atMs: number }> {
  const events: Array<HowlEvent & { atMs: number }> = [];
  const hop = Math.round((HOP_MS / 1000) * RATE);
  for (let end = hop; end <= signal.length; end += hop) {
    const atMs = (end / RATE) * 1000;
    const event = detector.push(signal.subarray(Math.max(0, end - FFT), end), atMs);
    if (event) events.push({ ...event, atMs });
  }
  return events;
}

describe("spectrum", () => {
  it("reads a sine on a bin at its true level and frequency", () => {
    const spectrum = new Spectrum(FFT);
    const levels = new Float32Array(spectrum.bins);
    const hz = (64 * RATE) / FFT; // exactly bin 64 = 1500 Hz
    spectrum.levelsDb(render(0.1, sine(hz, 0.5)), levels);
    let peak = 0;
    for (let i = 1; i < levels.length; i++) if (levels[i] > levels[peak]) peak = i;
    expect(peak).toBe(64);
    expect(levels[64]).toBeCloseTo(-6.02, 1);
    expect(levels[64] - levels[70]).toBeGreaterThan(60); // Hann side lobes are far down
  });

  it("refuses sizes that are not a power of two", () => {
    expect(() => new Spectrum(1000)).toThrow();
  });
});

describe("howl detector", () => {
  it("catches a steady pure tone within about half a second and names its frequency", () => {
    const noise = makeNoise();
    const events = detect(render(1, mix(sine(1000, 0.1), () => 0.001 * noise())));
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0].atMs).toBeGreaterThanOrEqual(300);
    expect(events[0].atMs).toBeLessThanOrEqual(450);
    expect(Math.abs(events[0].freqHz - 1000)).toBeLessThan(4);
    expect(events[0].levelDb).toBeCloseTo(-20, 0);
  });

  it("estimates frequencies between two bins", () => {
    for (const hz of [333, 1510, 2617, 6400]) {
      const events = detect(render(0.6, sine(hz, 0.2)));
      expect(events.length, `${hz} Hz`).toBe(1);
      expect(Math.abs(events[0].freqHz - hz), `${hz} Hz`).toBeLessThan(5);
    }
  });

  it("catches a howl as it builds up, once it is loud enough to matter", () => {
    // Starts at -70 dBFS and grows 20 dB per second, as a feedback loop does.
    const growing = render(3, (t) => 10 ** ((-70 + 20 * t) / 20) * Math.sin(2 * Math.PI * 2500 * t));
    const events = detect(growing);
    expect(events.length).toBeGreaterThanOrEqual(1);
    // -45 dBFS is reached at 1.25 s; add the hold time.
    expect(events[0].atMs).toBeGreaterThan(1250);
    expect(events[0].atMs).toBeLessThan(1900);
    expect(Math.abs(events[0].freqHz - 2500)).toBeLessThan(5);
  });

  it("catches a howl that has already hit the ceiling (a clipped, square-ish tone)", () => {
    const clipped = render(1, (t) => 0.5 * Math.sign(Math.sin(2 * Math.PI * 1000 * t)));
    const events = detect(clipped);
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(Math.abs(events[0].freqHz - 1000)).toBeLessThan(5);
  });

  it("catches a howl under a singing voice", () => {
    const events = detect(render(1.2, mix(voice(220, 0.05), sine(3000, 0.3))));
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(Math.abs(events[0].freqHz - 3000)).toBeLessThan(5);
  });

  it("ignores noise", () => {
    const noise = makeNoise(3);
    expect(detect(render(3, () => 0.1 * noise()))).toEqual([]);
  });

  it("ignores a sustained sung note, with and without vibrato", () => {
    expect(detect(render(3, voice(220, 0.3)))).toEqual([]);
    expect(detect(render(3, voice(440, 0.3)))).toEqual([]);
    expect(detect(render(3, voice(440, 0.3, 0.03)))).toEqual([]);
    expect(detect(render(3, voice(880, 0.3, 0.02)))).toEqual([]);
  });

  it("ignores a chord (several equally strong tones, as music bleeding into a microphone)", () => {
    expect(detect(render(3, mix(sine(440, 0.1), sine(554.37, 0.1), sine(659.25, 0.1))))).toEqual([]);
  });

  it("ignores a tone that glides", () => {
    let phase = 0;
    const sweep = render(1, (t) => {
      phase += (2 * Math.PI * (500 + 1500 * t)) / RATE;
      return 0.2 * Math.sin(phase);
    });
    expect(detect(sweep)).toEqual([]);
  });

  it("ignores a short beep", () => {
    expect(detect(render(1.5, (t) => (t < 0.2 ? 0.2 * Math.sin(2 * Math.PI * 1000 * t) : 0)))).toEqual([]);
  });

  it("ignores a note that rings out (it fades, feedback does not)", () => {
    expect(detect(render(2, (t) => 0.4 * Math.exp(-t / 0.15) * Math.sin(2 * Math.PI * 1000 * t)))).toEqual([]);
  });

  it("ignores a tone too quiet to matter", () => {
    expect(detect(render(2, sine(1000, 0.003)))).toEqual([]); // about -50 dBFS
  });

  it("waits after reporting, then reports again if the tone is still there", () => {
    const events = detect(render(2, sine(1000, 0.1)));
    expect(events.length).toBe(2);
    expect(events[1].atMs - events[0].atMs).toBeGreaterThanOrEqual(600 + 300);
  });

  it("forgets its candidate on reset", () => {
    const detector = new HowlDetector(RATE, FFT);
    const tone = render(0.25, sine(1000, 0.1));
    expect(detect(tone, detector)).toEqual([]); // 250 ms: not long enough yet
    detector.reset();
    // Another 250 ms after a reset is again not long enough, although 500 ms in a row would be.
    const hop = Math.round((HOP_MS / 1000) * RATE);
    const events: HowlEvent[] = [];
    for (let end = hop, n = 0; end <= tone.length; end += hop, n++) {
      const event = detector.push(tone.subarray(Math.max(0, end - FFT), end), 250 + (n + 1) * HOP_MS);
      if (event) events.push(event);
    }
    expect(events).toEqual([]);
  });

  it("works at other sample rates with a window of the same duration", () => {
    const rate = 44100;
    const detector = new HowlDetector(rate, 2048);
    const signal = new Float32Array(rate);
    for (let i = 0; i < signal.length; i++) signal[i] = 0.2 * Math.sin((2 * Math.PI * 1830 * i) / rate);
    const hop = Math.round(0.05 * rate);
    let found: HowlEvent | null = null;
    for (let end = hop; end <= signal.length && !found; end += hop) {
      found = detector.push(signal.subarray(Math.max(0, end - 2048), end), (end / rate) * 1000);
    }
    expect(found).not.toBeNull();
    expect(Math.abs(found!.freqHz - 1830)).toBeLessThan(5);
  });
});

describe("guard policy", () => {
  it("answers the first howls with notch filters, one slot each", () => {
    const policy = new GuardPolicy();
    expect(policy.onHowl(1000, 0)).toEqual({ kind: "notch", index: 0, freqHz: 1000 });
    expect(policy.onHowl(2500, 1000)).toEqual({ kind: "notch", index: 1, freqHz: 2500 });
    expect(policy.slots.slice(0, 3)).toEqual([1000, 2500, null]);
    expect(policy.duckDb).toBe(0);
    expect(policy.howls).toBe(2);
  });

  it("turns the voices down when a howl returns on a frequency that already has a notch", () => {
    const policy = new GuardPolicy();
    policy.onHowl(1000, 0);
    expect(policy.onHowl(1010, 1000)).toEqual({ kind: "duck", duckDb: -6 }); // within 2 %: the same howl
    expect(policy.onHowl(995, 2000)).toEqual({ kind: "duck", duckDb: -12 });
    expect(policy.slots.filter((f) => f !== null)).toEqual([1000]);
  });

  it("reuses the oldest notch and turns down once every slot is taken", () => {
    const policy = new GuardPolicy({ slots: 3 });
    policy.onHowl(500, 0);
    policy.onHowl(1000, 1);
    policy.onHowl(2000, 2);
    expect(policy.onHowl(4000, 3)).toEqual({ kind: "duck", duckDb: -6, replacedIndex: 0, freqHz: 4000 });
    expect(policy.slots).toEqual([4000, 1000, 2000]);
    expect(policy.onHowl(6000, 4)).toEqual({ kind: "duck", duckDb: -12, replacedIndex: 1, freqHz: 6000 });
  });

  it("never turns down by more than the limit", () => {
    const policy = new GuardPolicy();
    policy.onHowl(1000, 0);
    for (let i = 1; i <= 10; i++) policy.onHowl(1000, i);
    expect(policy.duckDb).toBe(-24);
  });

  it("eases the turn-down back after a quiet while, in steps", () => {
    const policy = new GuardPolicy();
    policy.onHowl(1000, 0);
    policy.onHowl(1000, 1000); // -6 dB
    expect(policy.tick(5_000)).toBeNull(); // too soon after the last howl
    expect(policy.tick(16_000)).toEqual({ kind: "release", duckDb: -3 });
    expect(policy.tick(17_000)).toBeNull(); // one step every five seconds
    expect(policy.tick(21_000)).toEqual({ kind: "release", duckDb: 0 });
    expect(policy.tick(60_000)).toBeNull();
    expect(policy.slots[0]).toBe(1000); // the notch stays
  });

  it("starts the quiet period again when a howl comes back", () => {
    const policy = new GuardPolicy();
    policy.onHowl(1000, 0);
    policy.onHowl(1000, 1000);
    policy.onHowl(1000, 14_000); // -12 dB
    expect(policy.tick(20_000)).toBeNull();
    expect(policy.tick(29_500)).toEqual({ kind: "release", duckDb: -9 });
  });

  it("clears everything on reset", () => {
    const policy = new GuardPolicy();
    policy.onHowl(1000, 0);
    policy.onHowl(1000, 1);
    policy.reset();
    expect(policy.slots.every((f) => f === null)).toBe(true);
    expect(policy.duckDb).toBe(0);
    expect(policy.howls).toBe(0);
    expect(policy.onHowl(1000, 2)).toEqual({ kind: "notch", index: 0, freqHz: 1000 });
  });
});
