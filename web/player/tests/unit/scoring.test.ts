import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { PitchData, Track } from "@contracts";
import {
  DEFAULT_SETTINGS,
  pitchClassDistance,
  rankResults,
  scoreLine,
  ScoreSession,
  SingerTrack,
  STREAK_PCT,
  type LineWindow,
} from "../../src/scoring/score";
import { loadSettings, mapFrame, saveSettings, type Segment } from "../../src/scoring/clock";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.resolve(here, "../../../../contracts/fixtures/tracks/trk_demo00000001");
const ref = JSON.parse(readFileSync(path.join(fixtureDir, "pitch.json"), "utf-8")) as PitchData;
const track = JSON.parse(readFileSync(path.join(fixtureDir, "track.json"), "utf-8")) as Track;
const lines: LineWindow[] = track.lyrics.lines.map((l) => ({ id: l.id, start: l.start, end: l.end }));
const DURATION = track.durationSec;

/** The reference pitch at a song position (0 when unvoiced or outside). */
function refAt(t: number): number {
  const k = Math.floor(t / (ref.hopMs / 1000) + 1e-9);
  return k >= 0 && k < ref.f0.length ? ref.f0[k] : 0;
}

/**
 * A singer as a phone would send it: 20 ms frames from `from` to `to` (song positions),
 * `sing(t)` giving the pitch at each frame (0 = silent), recorded `lateMs` after the reference.
 */
function sing(session: ScoreSession, clientId: string, from: number, to: number, sing: (t: number) => number, options: { lateMs?: number; rms?: number } = {}): void {
  const hopMs = 20;
  const late = (options.lateMs ?? 0) / 1000;
  const f0: number[] = [];
  const rms: number[] = [];
  for (let t = from; t < to; t += hopMs / 1000) {
    const hz = sing(t - late);
    f0.push(hz);
    rms.push(hz > 0 ? (options.rms ?? 0.1) : 0.001);
  }
  session.addFrames(clientId, from, hopMs, f0, rms);
}

const l1 = lines[0];
const tol = DEFAULT_SETTINGS.toleranceSemitones;

function pctOf(session: ScoreSession, line: LineWindow, clientId = "cli_a"): number | null {
  return session.finalizeLine(line, tol).find((u) => u.clientId === clientId)?.linePct ?? null;
}

describe("pitch distance", () => {
  it("ignores octaves and folds into -6..+6 semitones", () => {
    expect(pitchClassDistance(440, 440)).toBeCloseTo(0, 6);
    expect(pitchClassDistance(220, 440)).toBeCloseTo(0, 6);
    expect(pitchClassDistance(880 * 2, 440)).toBeCloseTo(0, 6);
    expect(pitchClassDistance(440 * 2 ** (1 / 12), 440)).toBeCloseTo(1, 6);
    expect(pitchClassDistance(440 * 2 ** (-1 / 12), 440)).toBeCloseTo(-1, 6);
    expect(Math.abs(pitchClassDistance(440 * 2 ** (6 / 12), 440))).toBeCloseTo(6, 6);
    expect(pitchClassDistance(220 * 2 ** (11 / 12), 440)).toBeCloseTo(-1, 6);
  });
});

describe("scoring a line", () => {
  it("a perfect singer gets (nearly) every frame", () => {
    const session = new ScoreSession(ref, DURATION);
    sing(session, "cli_a", 3.5, 6.5, refAt);
    const pct = pctOf(session, l1)!;
    expect(pct).toBeGreaterThan(0.95);
  });

  it("an octave down is just as right", () => {
    const session = new ScoreSession(ref, DURATION);
    sing(session, "cli_a", 3.5, 6.5, (t) => refAt(t) / 2);
    expect(pctOf(session, l1)!).toBeGreaterThan(0.95);
    const up = new ScoreSession(ref, DURATION);
    sing(up, "cli_a", 3.5, 6.5, (t) => refAt(t) * 2);
    expect(pctOf(up, l1)!).toBeGreaterThan(0.95);
  });

  it("a semitone off is inside the default tolerance; two semitones or a fourth are not", () => {
    const semi = new ScoreSession(ref, DURATION);
    sing(semi, "cli_a", 3.5, 6.5, (t) => refAt(t) * 2 ** (0.95 / 12));
    expect(pctOf(semi, l1)!).toBeGreaterThan(0.95);

    const two = new ScoreSession(ref, DURATION);
    sing(two, "cli_a", 3.5, 6.5, (t) => refAt(t) * 2 ** (2 / 12));
    // Not zero: this melody moves in whole tones, so a shifted lag lines a few notes up with their neighbours.
    expect(pctOf(two, l1)!).toBeLessThan(0.25);

    const fourth = new ScoreSession(ref, DURATION);
    sing(fourth, "cli_a", 3.5, 6.5, (t) => refAt(t) * 2 ** (5 / 12));
    expect(pctOf(fourth, l1)!).toBeLessThan(0.05);
  });

  it("the tolerance is a setting: a semitone off fails at half a semitone", () => {
    const session = new ScoreSession(ref, DURATION);
    sing(session, "cli_a", 3.5, 6.5, (t) => refAt(t) * 2 ** (1 / 12));
    const strict = session.finalizeLine(l1, 0.5)[0];
    expect(strict.linePct).toBeLessThan(0.15);
  });

  it("100 ms late is forgiven by the lag search; 400 ms late is not", () => {
    const late = new ScoreSession(ref, DURATION);
    sing(late, "cli_a", 3.5, 6.5, refAt, { lateMs: 100 });
    expect(pctOf(late, l1)!).toBeGreaterThan(0.93);
    const singer = new SingerTrack(DURATION);
    for (let t = 3.5; t < 6.5; t += 0.02) singer.writeFrame(t, 20, refAt(t - 0.1), 0.1);
    expect(scoreLine(ref, singer, l1, tol)!.lagMs).toBe(100);

    // A note-by-note melody with every note sung 400 ms late lands mostly on the wrong notes.
    const veryLate = new ScoreSession(ref, DURATION);
    sing(veryLate, "cli_a", 6.5, 10, refAt, { lateMs: 400 });
    expect(pctOf(veryLate, lines[1])!).toBeLessThan(0.6);
  });

  it("silence and very quiet singing are misses, not errors", () => {
    const silent = new ScoreSession(ref, DURATION);
    sing(silent, "cli_a", 3.5, 6.5, () => 0);
    const update = silent.finalizeLine(l1, tol)[0];
    expect(update.linePct).toBe(0);
    expect(update.points).toBe(0);

    const whisper = new ScoreSession(ref, DURATION);
    sing(whisper, "cli_a", 3.5, 6.5, refAt, { rms: 0.001 });
    expect(pctOf(whisper, l1)).toBe(0);
  });

  it("no data from a singer in a line means the line is skipped for them, not zero", () => {
    const session = new ScoreSession(ref, DURATION);
    sing(session, "cli_a", 3.5, 6.5, refAt);
    expect(session.finalizeLine(lines[1], tol)).toEqual([]);
  });

  it("a singer who joins in the middle of a line is scored from where they joined", () => {
    const session = new ScoreSession(ref, DURATION);
    // Joins at the third word of line 1 (4.99 s) and sings it right.
    sing(session, "cli_a", 4.99, 6.5, refAt);
    const result = session.finalizeLine(l1, tol)[0];
    expect(result.linePct).toBeGreaterThan(0.95);
    const full = scoreLine(ref, (() => {
      const s = new SingerTrack(DURATION);
      for (let t = 3.5; t < 6.5; t += 0.02) s.writeFrame(t, 20, refAt(t), 0.1);
      return s;
    })(), l1, tol)!;
    const partial = new SingerTrack(DURATION);
    for (let t = 4.99; t < 6.5; t += 0.02) partial.writeFrame(t, 20, refAt(t), 0.1);
    expect(scoreLine(ref, partial, l1, tol)!.scorable).toBeLessThan(full.scorable * 0.6);
  });

  it("lines without voiced reference are skipped", () => {
    const session = new ScoreSession(ref, DURATION);
    sing(session, "cli_a", 16, 21, () => 300);
    expect(session.finalizeLine({ id: "gap", start: 16, end: 21 }, tol)).toEqual([]);
  });
});

describe("totals, streaks and ranks", () => {
  it("adds up points, counts the streak, and a re-sung line replaces its result", () => {
    const session = new ScoreSession(ref, DURATION);
    sing(session, "cli_a", 3.5, 16, refAt);
    const u1 = session.finalizeLine(lines[0], tol)[0];
    const u2 = session.finalizeLine(lines[1], tol)[0];
    expect(u1.points).toBe(Math.round(u1.linePct * 1000));
    expect(u2.total).toBe(u1.points + u2.points);
    expect(u2.streak).toBe(2);
    // Line 3 sung wrong: the streak is broken.
    session.restartAt(10);
    sing(session, "cli_a", 10, 13, (t) => refAt(t) * 2 ** (5 / 12));
    const u3 = session.finalizeLine(lines[2], tol)[0];
    expect(u3.linePct).toBeLessThan(STREAK_PCT);
    expect(u3.streak).toBe(0);
    // Back to line 3 and sung right: replaces the bad result, the total goes up by the difference.
    session.restartAt(10);
    sing(session, "cli_a", 10, 13, refAt);
    const again = session.finalizeLine(lines[2], tol)[0];
    expect(again.total).toBe(u1.points + u2.points + again.points);
    expect(again.streak).toBe(1);
  });

  it("restartAt forgets what was recorded after the restart point only", () => {
    const track = new SingerTrack(DURATION);
    track.writeFrame(5, 20, 300, 0.1);
    track.writeFrame(8, 20, 300, 0.1);
    track.clearFrom(7);
    expect(track.at(5)).toBe(300);
    expect(Number.isNaN(track.at(8))).toBe(true);
  });

  it("ranks by total, ties share a rank, accuracy is hits over scorable frames", () => {
    const session = new ScoreSession(ref, DURATION);
    sing(session, "cli_good", 3.5, 6.5, refAt);
    sing(session, "cli_bad", 3.5, 6.5, (t) => refAt(t) * 2 ** (5 / 12));
    sing(session, "cli_twin", 3.5, 6.5, refAt);
    session.finalizeLine(l1, tol);
    const names: Record<string, string> = { cli_good: "Ada", cli_bad: "Bo", cli_twin: "Cy" };
    const results = session.results((id) => names[id]);
    expect(results.map((r) => [r.name, r.rank])).toEqual([
      ["Ada", 1],
      ["Cy", 1],
      ["Bo", 3],
    ]);
    expect(results[0].accuracyPct).toBeGreaterThan(0.95);
    expect(results[2].accuracyPct).toBeLessThan(0.05);
    for (const r of results) {
      expect(Number.isInteger(r.total)).toBe(true);
      expect(r.accuracyPct).toBeGreaterThanOrEqual(0);
      expect(r.accuracyPct).toBeLessThanOrEqual(1);
    }
  });

  it("rankResults: 1, 1, 3", () => {
    const ranked = rankResults([
      { clientId: "a", name: "A", total: 10, accuracyPct: 0.1 },
      { clientId: "b", name: "B", total: 30, accuracyPct: 0.3 },
      { clientId: "c", name: "C", total: 30, accuracyPct: 0.3 },
    ]);
    expect(ranked.map((r) => r.rank)).toEqual([1, 1, 3]);
    expect(ranked[2].clientId).toBe("a");
  });

  it("singers with nothing scored are left out of the results", () => {
    const session = new ScoreSession(ref, DURATION);
    sing(session, "cli_a", 16, 20, () => 0);
    session.finalizeLine(l1, tol);
    expect(session.hasSingers).toBe(true);
    expect(session.hasResults).toBe(false);
    expect(session.results(() => "x")).toEqual([]);
  });
});

describe("mapping frames to the song", () => {
  const segment: Segment = { fromServerMs: 1_000_000, toServerMs: null, positionSec: 10, atServerMs: 1_000_100 };

  it("maps capture time through the playback clock, minus the latency setting", () => {
    expect(mapFrame([segment], 1_000_100, 0)).toBeCloseTo(10, 9);
    expect(mapFrame([segment], 1_001_100, 0)).toBeCloseTo(11, 9);
    expect(mapFrame([segment], 1_001_100, 120)).toBeCloseTo(10.88, 9);
  });

  it("drops frames captured before playing started, after it stopped, and before the start position", () => {
    expect(mapFrame([segment], 999_000, 0)).toBeNull();
    // Inside the segment but before the position the song was started from (the lead-in).
    expect(mapFrame([segment], 1_000_050, 0)).toBeNull();
    const closed: Segment = { ...segment, toServerMs: 1_002_000 };
    expect(mapFrame([closed], 1_001_999, 0)).toBeCloseTo(11.899, 6);
    expect(mapFrame([closed], 1_002_000, 0)).toBeNull();
    // A frame from an earlier segment still in flight lands in that segment.
    const later: Segment = { fromServerMs: 1_005_000, toServerMs: null, positionSec: 2, atServerMs: 1_005_000 };
    expect(mapFrame([closed, later], 1_001_000, 0)).toBeCloseTo(10.9, 6);
    expect(mapFrame([closed, later], 1_006_000, 0)).toBeCloseTo(3, 6);
    expect(mapFrame([closed, later], 1_003_000, 0)).toBeNull();
  });

  it("settings survive in storage and bad values fall back to the defaults", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    expect(loadSettings(storage)).toEqual(DEFAULT_SETTINGS);
    saveSettings({ enabled: false, toleranceSemitones: 2, latencyMs: 80 }, storage);
    expect(loadSettings(storage)).toEqual({ enabled: false, toleranceSemitones: 2, latencyMs: 80 });
    store.set("karaoke.player.scoring", JSON.stringify({ enabled: "yes", toleranceSemitones: -3, latencyMs: 1e9 }));
    const fallback = loadSettings(storage);
    expect(fallback.enabled).toBe(true);
    expect(fallback.toleranceSemitones).toBeGreaterThan(0);
    expect(Math.abs(fallback.latencyMs)).toBeLessThanOrEqual(500);
    store.set("karaoke.player.scoring", "{not json");
    expect(loadSettings(storage)).toEqual(DEFAULT_SETTINGS);
  });
});
