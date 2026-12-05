import { describe, expect, it } from "vitest";
import { limiterMakeupGain } from "../../src/audio/engine";
import { LevelWindow, fftSizeFor, measure } from "../../src/audio/levels";
import { GateCore } from "../../src/audio/worklets/mic-gate.js";

const RATE = 48000;

function tone(seconds: number, amplitude: number, hz = 440): Float32Array {
  const out = new Float32Array(Math.round(seconds * RATE));
  for (let i = 0; i < out.length; i++) out[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / RATE);
  return out;
}

function noise(seconds: number, amplitude: number, seed = 7): Float32Array {
  const out = new Float32Array(Math.round(seconds * RATE));
  let s = seed;
  for (let i = 0; i < out.length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = amplitude * (s / 0x80000000 - 1);
  }
  return out;
}

function run(gate: InstanceType<typeof GateCore>, input: Float32Array): Float32Array {
  const output = new Float32Array(input.length);
  // In blocks of one render quantum, as the worklet does.
  for (let offset = 0; offset < input.length; offset += 128) {
    const end = Math.min(input.length, offset + 128);
    gate.process(input.subarray(offset, end), output.subarray(offset, end));
  }
  return output;
}

const db = (gain: number) => 20 * Math.log10(gain);

describe("noise gate", () => {
  it("holds back noise below the threshold", () => {
    const gate = new GateCore(RATE, { openDb: -50 });
    const input = noise(1, 0.001); // about -60 dBFS peak
    const output = run(gate, input);
    expect(gate.open).toBe(false);
    expect(db(measure(output).rms / measure(input).rms)).toBeLessThan(-40);
  });

  it("opens within a few milliseconds for a voice-level signal and passes it unchanged", () => {
    const gate = new GateCore(RATE, { openDb: -50 });
    const input = tone(0.5, 0.2);
    const output = run(gate, input);
    expect(gate.open).toBe(true);
    // After 10 ms the gain is at unity.
    const settledIn = input.subarray(Math.round(0.01 * RATE));
    const settledOut = output.subarray(Math.round(0.01 * RATE));
    expect(Math.abs(db(measure(settledOut).rms / measure(settledIn).rms))).toBeLessThan(0.1);
    // And already most of the way there after 5 ms.
    const early = output.subarray(Math.round(0.005 * RATE), Math.round(0.01 * RATE));
    const earlyIn = input.subarray(Math.round(0.005 * RATE), Math.round(0.01 * RATE));
    expect(db(measure(early).rms / measure(earlyIn).rms)).toBeGreaterThan(-3);
  });

  it("stays open through the hold time after the voice stops, then closes", () => {
    const gate = new GateCore(RATE, { openDb: -50, holdMs: 250, releaseMs: 160 });
    run(gate, tone(0.3, 0.2));
    const tail = noise(1.5, 0.001);
    const output = run(gate, tail);
    const at = (seconds: number, span = 0.02) => {
      const from = Math.round(seconds * RATE);
      const to = from + Math.round(span * RATE);
      return db(measure(output.subarray(from, to)).rms / measure(tail.subarray(from, to)).rms);
    };
    expect(at(0.1)).toBeGreaterThan(-1); // inside the hold: still open
    expect(at(0.2)).toBeGreaterThan(-1);
    expect(at(1.4)).toBeLessThan(-40); // long after hold and release: closed
    expect(gate.open).toBe(false);
  });

  it("does not chatter when the level hovers between the two thresholds", () => {
    const gate = new GateCore(RATE, { openDb: -40, closeDb: -46 });
    run(gate, tone(0.2, 0.05)); // -26 dBFS: opens
    expect(gate.open).toBe(true);
    run(gate, tone(2, 0.007)); // about -43 dBFS: between close and open
    expect(gate.open).toBe(true);
    const fresh = new GateCore(RATE, { openDb: -40, closeDb: -46 });
    run(fresh, tone(2, 0.007)); // the same level never opens a closed gate
    expect(fresh.open).toBe(false);
  });

  it("follows a changed threshold", () => {
    const gate = new GateCore(RATE, { openDb: -20 });
    run(gate, tone(0.3, 0.02)); // -34 dBFS: below -20
    expect(gate.open).toBe(false);
    gate.setThreshold(-50);
    run(gate, tone(0.3, 0.02));
    expect(gate.open).toBe(true);
  });

  it("never produces NaN and leaves digital silence silent", () => {
    const gate = new GateCore(RATE);
    const output = run(gate, new Float32Array(RATE));
    expect(output.every((v) => v === 0)).toBe(true);
    const loud = run(gate, tone(0.1, 1));
    expect(loud.every((v) => Number.isFinite(v))).toBe(true);
  });
});

describe("level helpers", () => {
  it("measures rms and peak", () => {
    const level = measure(tone(1, 0.5));
    expect(level.peak).toBeCloseTo(0.5, 3);
    expect(level.rms).toBeCloseTo(0.5 / Math.SQRT2, 3);
    expect(measure(new Float32Array(0))).toEqual({ rms: 0, peak: 0 });
  });

  it("combines several readings into one window", () => {
    const window = new LevelWindow();
    window.add({ rms: 0.3, peak: 0.4 });
    window.add({ rms: 0.1, peak: 0.9 });
    const level = window.take();
    expect(level.peak).toBe(0.9);
    expect(level.rms).toBeCloseTo(Math.sqrt((0.09 + 0.01) / 2), 6);
    expect(window.take()).toEqual({ rms: 0, peak: 0 });
  });

  it("sizes analysers to cover 40 ms at any sample rate", () => {
    expect(fftSizeFor(44100)).toBe(2048);
    expect(fftSizeFor(48000)).toBe(2048);
    expect(fftSizeFor(96000)).toBe(4096);
    expect(fftSizeFor(192000)).toBe(8192);
    expect(fftSizeFor(8000)).toBe(1024);
  });

  it("knows the make-up gain a limiter setting brings with it", () => {
    // Threshold -10 dB, ratio 20: full scale comes out at -9.5 dB, make-up is 0.6 of that.
    expect(db(limiterMakeupGain(-10, 20))).toBeCloseTo(5.7, 1);
    expect(db(limiterMakeupGain(-2, 20))).toBeCloseTo(1.14, 2);
    expect(limiterMakeupGain(0, 20)).toBe(1);
  });
});
