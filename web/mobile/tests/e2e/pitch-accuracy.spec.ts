/**
 * Pitch accuracy through the real chain: Chrome's fake microphone plays a file of sung-like
 * notes (generated here, nothing is committed), the page's worklet measures them, and the
 * host stand-in receives the numbers. This file needs its own browser launch, because the
 * fake-microphone file is a command-line switch.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { DEMO_TRACK, clientId, hostPlays, micOn, openHost, openPhone, pitchFrames } from "./helpers";

const SAMPLE_RATE = 48000;
const NOTE_SEC = 1.2;
const GAP_SEC = 0.3;

/** The notes in the file, in order. The third has vibrato, as a held sung note does. */
const NOTES = [
  { name: "A3", hz: 220, vibratoCents: 0 },
  { name: "E4", hz: 329.63, vibratoCents: 0 },
  { name: "A4", hz: 440, vibratoCents: 30 },
  { name: "D3", hz: 146.83, vibratoCents: 0 },
];

/** A looping WAV (16-bit mono): each note is a tone with harmonics, like a voice, then a short silence. */
function sungNotesWav(): Buffer {
  const noteSamples = Math.round(NOTE_SEC * SAMPLE_RATE);
  const gapSamples = Math.round(GAP_SEC * SAMPLE_RATE);
  const total = NOTES.length * (noteSamples + gapSamples);
  const pcm = Buffer.alloc(total * 2);
  const weights = [1, 0.6, 0.45, 0.3, 0.2, 0.12];
  let at = 0;
  for (const note of NOTES) {
    let phase = 0;
    for (let i = 0; i < noteSamples; i++) {
      const t = i / SAMPLE_RATE;
      const hz = note.hz * 2 ** ((note.vibratoCents / 1200) * Math.sin(2 * Math.PI * 5.5 * t));
      phase += (2 * Math.PI * hz) / SAMPLE_RATE;
      let value = 0;
      weights.forEach((weight, index) => {
        value += weight * Math.sin(phase * (index + 1) + index);
      });
      const fade = Math.min(1, i / 480, (noteSamples - i) / 480); // 10 ms in and out: no clicks
      pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, 0.22 * value * fade)) * 32767), (at + i) * 2);
    }
    at += noteSamples + gapSamples;
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// Written where tools keep their caches (git-ignored), before the browser of this file starts.
const WAV = path.join(import.meta.dirname, "..", "..", "node_modules", ".cache", "karaoke-e2e", "sung-notes.wav");
mkdirSync(path.dirname(WAV), { recursive: true });
writeFileSync(WAV, sungNotesWav());

test.use({
  launchOptions: {
    args: [
      // the same three as in playwright.config.ts …
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      // … and the file the fake microphone plays, over and over
      `--use-file-for-fake-audio-capture=${WAV}`,
    ],
  },
});

const cents = (hz: number, reference: number) => 1200 * Math.log2(hz / reference);
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

test("sung notes from the microphone arrive at the host as the right pitches, in order and in time", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Aria");
  const id = await clientId(page);
  await hostPlays(host, DEMO_TRACK, 0);
  await micOn(page);

  // Two full passes through the file.
  const cycleFrames = (NOTES.length * (NOTE_SEC + GAP_SEC) * 1000) / 20;
  await expect.poll(async () => (await pitchFrames(host, id)).length * 10, { timeout: 30_000 }).toBeGreaterThan(cycleFrames * 2 + 30);
  const messages = (await pitchFrames(host, id)).slice(2);
  const frames = messages.flatMap((message) => message.payload.f0.map((f0, index) => ({ f0, rms: message.payload.rms[index], at: message.payload.startServerMs + index * 20 })));

  // Every voiced frame is one of the four notes.
  const voiced = frames.filter((frame) => frame.f0 > 0);
  const byNote = NOTES.map(() => [] as number[]);
  const strays: number[] = [];
  for (const frame of voiced) {
    const index = NOTES.findIndex((note) => Math.abs(cents(frame.f0, note.hz)) < 60);
    if (index === -1) strays.push(frame.f0);
    else byNote[index].push(cents(frame.f0, NOTES[index].hz));
  }
  // A frame that straddles the start or end of a note may be off; nothing else may.
  expect(strays.length).toBeLessThanOrEqual(8);
  expect(voiced.length / frames.length).toBeGreaterThan(0.7);
  expect(voiced.length / frames.length).toBeLessThan(0.88); // the file is 80 % notes

  NOTES.forEach((note, index) => {
    const errors = byNote[index];
    expect(errors.length, `${note.name} was heard`).toBeGreaterThan(80);
    const mid = median(errors);
    const within10 = errors.filter((error) => Math.abs(error) < 10).length / errors.length;
    console.log(`[measurement] ${note.name} ${note.hz} Hz${note.vibratoCents ? ` with ±${note.vibratoCents} cents vibrato` : ""}: ${errors.length} frames, median error ${mid.toFixed(1)} cents, ${(within10 * 100).toFixed(0)} % within 10 cents`);
    expect(Math.abs(mid)).toBeLessThan(5);
    if (note.vibratoCents === 0) expect(within10).toBeGreaterThan(0.9);
    else {
      // The vibrato is followed, not flattened: the pitch really swings.
      expect(Math.max(...errors)).toBeGreaterThan(note.vibratoCents * 0.6);
      expect(Math.min(...errors)).toBeLessThan(-note.vibratoCents * 0.6);
    }
  });

  // The notes come in the file's order, each about 1.2 s long, by the phone's own timestamps.
  const runs: Array<{ note: number; start: number; end: number }> = [];
  for (const frame of frames) {
    const note = frame.f0 > 0 ? NOTES.findIndex((candidate) => Math.abs(cents(frame.f0, candidate.hz)) < 60) : -1;
    if (note === -1) continue;
    const last = runs[runs.length - 1];
    if (last && last.note === note && frame.at - last.end < 150) last.end = frame.at;
    else runs.push({ note, start: frame.at, end: frame.at });
  }
  const whole = runs.slice(1, -1); // the first and last may be cut off
  expect(whole.length).toBeGreaterThanOrEqual(5);
  whole.forEach((run, index) => {
    if (index > 0) {
      expect(run.note).toBe((whole[index - 1].note + 1) % NOTES.length);
      // From the start of one note to the start of the next: 1.5 s.
      expect(Math.abs(run.start - whole[index - 1].start - (NOTE_SEC + GAP_SEC) * 1000)).toBeLessThanOrEqual(45);
    }
    expect(Math.abs(run.end - run.start + 20 - NOTE_SEC * 1000)).toBeLessThanOrEqual(60);
  });
  console.log(`[measurement] note lengths by the phone's timestamps (true value 1200 ms): ${whole.map((run) => (run.end - run.start + 20).toFixed(0)).join(", ")}`);
  console.log(`[measurement] note-to-note spacing (true value 1500 ms): ${whole.slice(1).map((run, index) => (run.start - whole[index].start).toFixed(0)).join(", ")}`);
  await phoneContext.close();
});
