/**
 * Scoring maths, framework-free and unit-tested. Nothing here touches the audio graph.
 *
 * - Each singer's pitch is written onto a 10 ms grid indexed by song position
 *   (`SingerTrack`). The feature module maps every received frame to a song position first.
 * - A line is scored where the reference contour (`pitch.json`) is voiced inside the line's
 *   window and the singer sent data. A frame is a hit when the singer's pitch is within the
 *   tolerance of the reference, ignoring octaves. Unvoiced and very quiet frames are misses.
 * - Capture delay is forgiven by trying a constant lag per line (within +-150 ms) and
 *   keeping the best.
 * - `ScoreSession` keeps the totals, streaks and the final ranking.
 */
import type { PitchData, ScoreResult } from "@contracts";

/** Grid resolution of a singer's recorded pitch. */
export const GRID_MS = 10;
const CELLS_PER_SEC = 1000 / GRID_MS;
/** Frames quieter than this count as silence (about -50 dBFS). */
export const QUIET_RMS = 0.003;
/** The lag search: from -MAX_LAG_MS to +MAX_LAG_MS in LAG_STEP_MS steps. */
export const MAX_LAG_MS = 150;
export const LAG_STEP_MS = 25;
/** A line with fewer scorable reference frames than this (a singer who joined at its very end) is skipped. */
export const MIN_SCORABLE = 5;
/** A line at or above this counts towards the streak. */
export const STREAK_PCT = 0.6;
/** Points for a perfect line. */
export const LINE_POINTS = 1000;

export interface ScoringSettings {
  enabled: boolean;
  /** How far from the reference (in semitones, any octave) still counts as right. */
  toleranceSemitones: number;
  /** Subtracted from every frame's song position: how late the voices arrive. */
  latencyMs: number;
}

export const DEFAULT_SETTINGS: ScoringSettings = { enabled: true, toleranceSemitones: 1, latencyMs: 0 };

/** Distance in semitones between two pitches, folded into one octave: -6 .. +6. */
export function pitchClassDistance(hz: number, refHz: number): number {
  const semis = 12 * Math.log2(hz / refHz);
  return semis - 12 * Math.round(semis / 12);
}

/** One singer's pitch on the song-position grid. 0 means unvoiced or quiet; NaN means no data. */
export class SingerTrack {
  private cells: Float32Array;

  constructor(durationSec: number) {
    this.cells = new Float32Array(Math.max(1, Math.ceil(durationSec * CELLS_PER_SEC) + 1)).fill(Number.NaN);
  }

  get length(): number {
    return this.cells.length;
  }

  /** Write one frame that starts at `positionSec` and lasts `hopMs`. */
  writeFrame(positionSec: number, hopMs: number, f0: number, rms: number): void {
    const from = Math.max(0, Math.round(positionSec * CELLS_PER_SEC));
    const to = Math.min(this.cells.length, Math.round((positionSec + hopMs / 1000) * CELLS_PER_SEC));
    const value = f0 > 0 && rms >= QUIET_RMS && Number.isFinite(f0) ? f0 : 0;
    for (let i = from; i < to; i++) this.cells[i] = value;
  }

  /** Forget everything from this position on (the song was moved back to be sung again). */
  clearFrom(positionSec: number): void {
    const from = Math.max(0, Math.round(positionSec * CELLS_PER_SEC));
    if (from < this.cells.length) this.cells.fill(Number.NaN, from);
  }

  /** The pitch at a position: NaN where nothing was received. */
  at(positionSec: number): number {
    const i = Math.round(positionSec * CELLS_PER_SEC);
    return i >= 0 && i < this.cells.length ? this.cells[i] : Number.NaN;
  }

  /** True when anything was received between the two positions. */
  hasDataBetween(fromSec: number, toSec: number): boolean {
    const from = Math.max(0, Math.round(fromSec * CELLS_PER_SEC));
    const to = Math.min(this.cells.length, Math.round(toSec * CELLS_PER_SEC));
    for (let i = from; i < to; i++) if (!Number.isNaN(this.cells[i])) return true;
    return false;
  }
}

/** A line's window in song position (the lyric offset already applied). */
export interface LineWindow {
  id: string;
  start: number;
  end: number;
}

export interface LineScore {
  hits: number;
  /** Voiced reference frames inside the line for which this singer sent data. */
  scorable: number;
  /** Lag (ms) that gave the best result: positive means the singer was late. */
  lagMs: number;
}

/**
 * Score one singer on one line. Null when there is nothing to score (no voiced reference
 * in the line, or no data from this singer there).
 */
export function scoreLine(ref: PitchData, singer: SingerTrack, line: LineWindow, toleranceSemitones: number): LineScore | null {
  const hop = ref.hopMs / 1000;
  if (!(hop > 0)) return null;
  const first = Math.max(0, Math.ceil(line.start / hop - 1e-9));
  const last = Math.min(ref.f0.length - 1, Math.floor(line.end / hop - 1e-9));
  const times: number[] = [];
  const refs: number[] = [];
  for (let k = first; k <= last; k++) {
    const r = ref.f0[k];
    if (!(r > 0)) continue;
    const t = k * hop;
    // Only where this singer was listened to: before they joined, or after a seek away, is not theirs.
    if (Number.isNaN(singer.at(t))) continue;
    times.push(t);
    refs.push(r);
  }
  if (times.length < MIN_SCORABLE) return null;

  let best: LineScore = { hits: -1, scorable: times.length, lagMs: 0 };
  for (let lagMs = -MAX_LAG_MS; lagMs <= MAX_LAG_MS; lagMs += LAG_STEP_MS) {
    const lag = lagMs / 1000;
    let hits = 0;
    for (let i = 0; i < times.length; i++) {
      const sung = singer.at(times[i] + lag);
      if (sung > 0 && Math.abs(pitchClassDistance(sung, refs[i])) <= toleranceSemitones) hits++;
    }
    // Ties go to the smaller lag, so a perfect singer reports 0.
    if (hits > best.hits || (hits === best.hits && Math.abs(lagMs) < Math.abs(best.lagMs))) best = { hits, scorable: times.length, lagMs };
  }
  return best;
}

export interface LineResult {
  lineId: string;
  linePct: number;
  points: number;
  hits: number;
  scorable: number;
}

export interface SingerUpdate {
  clientId: string;
  lineId: string;
  linePct: number;
  points: number;
  total: number;
  streak: number;
}

interface SingerState {
  track: SingerTrack;
  /** Latest result per line: singing a line again replaces its earlier result. */
  lines: Map<string, LineResult>;
  streak: number;
}

/** Competition ranking: equal totals share a rank, the next rank skips (1, 1, 3). */
export function rankResults(entries: Array<Omit<ScoreResult, "rank">>): ScoreResult[] {
  const sorted = [...entries].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  return sorted.map((entry, i) => {
    let rank = i + 1;
    for (let j = i - 1; j >= 0 && sorted[j].total === entry.total; j--) rank = j + 1;
    return { ...entry, rank };
  });
}

/** The scores of everyone singing one song. */
export class ScoreSession {
  private singers = new Map<string, SingerState>();

  constructor(
    readonly ref: PitchData,
    readonly durationSec: number,
  ) {}

  private singer(clientId: string): SingerState {
    let state = this.singers.get(clientId);
    if (!state) {
      state = { track: new SingerTrack(this.durationSec), lines: new Map(), streak: 0 };
      this.singers.set(clientId, state);
    }
    return state;
  }

  /** Frames from one singer, the first starting at `positionSec`. */
  addFrames(clientId: string, positionSec: number, hopMs: number, f0: readonly number[], rms: readonly number[]): void {
    const track = this.singer(clientId).track;
    for (let i = 0; i < f0.length; i++) track.writeFrame(positionSec + (i * hopMs) / 1000, hopMs, f0[i], rms[i] ?? 0);
  }

  /** Add one frame at a known position (the feature maps frames one by one). */
  addFrame(clientId: string, positionSec: number, hopMs: number, f0: number, rms: number): void {
    this.singer(clientId).track.writeFrame(positionSec, hopMs, f0, rms);
  }

  /** Playback restarted at this position: what was recorded from here on belongs to the past. */
  restartAt(positionSec: number): void {
    for (const state of this.singers.values()) state.track.clearFrom(positionSec);
  }

  /** Score a line that has just ended, for every singer with data in it. */
  finalizeLine(line: LineWindow, toleranceSemitones: number): SingerUpdate[] {
    const updates: SingerUpdate[] = [];
    for (const [clientId, state] of this.singers) {
      const score = scoreLine(this.ref, state.track, line, toleranceSemitones);
      if (!score) continue;
      const linePct = score.scorable > 0 ? Math.max(0, score.hits) / score.scorable : 0;
      const points = Math.round(linePct * LINE_POINTS);
      state.lines.set(line.id, { lineId: line.id, linePct, points, hits: Math.max(0, score.hits), scorable: score.scorable });
      state.streak = linePct >= STREAK_PCT ? state.streak + 1 : 0;
      updates.push({ clientId, lineId: line.id, linePct, points, total: this.total(clientId), streak: state.streak });
    }
    return updates;
  }

  total(clientId: string): number {
    let sum = 0;
    for (const result of this.singers.get(clientId)?.lines.values() ?? []) sum += result.points;
    return sum;
  }

  /** True once at least one line was scored for someone. */
  get hasResults(): boolean {
    for (const state of this.singers.values()) if (state.lines.size > 0) return true;
    return false;
  }

  /** True once any frame from anyone was recorded. */
  get hasSingers(): boolean {
    return this.singers.size > 0;
  }

  /** The final ranking of everyone who has at least one scored line. */
  results(nameOf: (clientId: string) => string): ScoreResult[] {
    const entries: Array<Omit<ScoreResult, "rank">> = [];
    for (const [clientId, state] of this.singers) {
      if (state.lines.size === 0) continue;
      let hits = 0;
      let scorable = 0;
      for (const result of state.lines.values()) {
        hits += result.hits;
        scorable += result.scorable;
      }
      entries.push({ clientId, name: nameOf(clientId), total: this.total(clientId), accuracyPct: scorable > 0 ? hits / scorable : 0 });
    }
    return rankResults(entries);
  }
}
