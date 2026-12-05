/**
 * What the karaoke screen should show at a given moment. Pure: time in, description out.
 * Word-level lookup is `locateLyric` from the contracts (shared with the phones); this adds
 * the screen's own decisions on top: which line is large, when to count in, when to show
 * the instrumental-break indicator.
 */
import { locateLyric, type Line } from "@contracts";

/** A line that follows at least this much silence gets a countdown. */
export const COUNTDOWN_GAP_SEC = 3.9;
/** The countdown runs for the last three seconds before the line. */
export const COUNTDOWN_LEAD_SEC = 3;
export const COUNTDOWN_DOTS = 3;
/** Largest offset the nudge control allows, either way. */
export const MAX_OFFSET_MS = 5000;
export const OFFSET_STEP_MS = 50;

/**
 * The lyric clock: the heard song position shifted by the track's user-set offset.
 * A positive offset makes the highlights come later.
 */
export function lyricTime(positionSec: number, offsetMs: number): number {
  return positionSec - offsetMs / 1000;
}

export function clampOffset(offsetMs: number): number {
  if (!Number.isFinite(offsetMs)) return 0;
  return Math.round(Math.min(MAX_OFFSET_MS, Math.max(-MAX_OFFSET_MS, offsetMs)));
}

/**
 * - none:      the track has no timed lyrics
 * - intro:     before the first line, too early for the countdown (the title is shown)
 * - break:     a long gap between lines, too early for the countdown
 * - countdown: the last seconds before a line that follows a long silence
 * - gap:       a short breath between two lines; the coming line is already up
 * - line:      a line is being sung
 * - outro:     after the last line
 */
export type LyricPhase = "none" | "intro" | "break" | "countdown" | "gap" | "line" | "outro";

export interface LyricView {
  phase: LyricPhase;
  /** Line shown large, or -1. */
  mainIndex: number;
  /** Line shown dimmer below (or previewed during a break), or -1. */
  nextIndex: number;
  /** Inside the main line while it is sung. */
  wordIndex: number;
  wordProgress: number;
  wordsDone: number;
  /** Seconds until the main line starts, during the countdown (0 otherwise). */
  countdownSec: number;
  /** During intro and break: 0..1 of the wait that has passed, and the seconds left until singing resumes. */
  waitProgress: number;
  waitRemainingSec: number;
}

const EMPTY: LyricView = {
  phase: "none",
  mainIndex: -1,
  nextIndex: -1,
  wordIndex: -1,
  wordProgress: 0,
  wordsDone: 0,
  countdownSec: 0,
  waitProgress: 0,
  waitRemainingSec: 0,
};

/** True when the line at `index` comes after a silence long enough to deserve a countdown. */
export function followsLongGap(lines: readonly Line[], index: number): boolean {
  if (index < 0 || index >= lines.length) return false;
  const previousEnd = index > 0 ? lines[index - 1].end : 0;
  return lines[index].start - previousEnd >= COUNTDOWN_GAP_SEC;
}

/** The line to preview under line `index`: the following one, unless a long break separates them. */
function previewAfter(lines: readonly Line[], index: number): number {
  const next = index + 1;
  if (next >= lines.length) return -1;
  return followsLongGap(lines, next) ? -1 : next;
}

/** `tSec` is the lyric clock (see `lyricTime`). */
export function computeLyricView(lines: readonly Line[], tSec: number): LyricView {
  if (lines.length === 0) return EMPTY;
  const located = locateLyric(lines, tSec);

  if (located.lineIndex >= 0) {
    return {
      ...EMPTY,
      phase: "line",
      mainIndex: located.lineIndex,
      nextIndex: previewAfter(lines, located.lineIndex),
      wordIndex: located.wordIndex,
      wordProgress: located.wordProgress,
      wordsDone: located.wordsDone,
    };
  }

  const coming = located.nextLineIndex;
  if (coming === -1) return { ...EMPTY, phase: "outro" };

  const until = located.untilNextSec;
  if (!followsLongGap(lines, coming)) {
    return { ...EMPTY, phase: "gap", mainIndex: coming, nextIndex: previewAfter(lines, coming) };
  }
  if (until <= COUNTDOWN_LEAD_SEC) {
    return { ...EMPTY, phase: "countdown", mainIndex: coming, nextIndex: previewAfter(lines, coming), countdownSec: Math.max(0, until) };
  }
  const previousEnd = coming > 0 ? lines[coming - 1].end : 0;
  const total = lines[coming].start - previousEnd;
  return {
    ...EMPTY,
    phase: coming === 0 ? "intro" : "break",
    nextIndex: coming,
    waitProgress: total > 0 ? Math.min(1, Math.max(0, (tSec - previousEnd) / total)) : 1,
    waitRemainingSec: until,
  };
}

/** How full countdown dot `index` (0 = the last one to go out) is, 0..1. */
export function countdownDot(countdownSec: number, index: number): number {
  return Math.min(1, Math.max(0, countdownSec - index));
}

/** The words of the wipe as fractions: 1 = sung, 0 = not yet, in between = being sung. */
export function wordFill(view: LyricView, wordIndex: number): number {
  if (view.phase !== "line") return 0;
  if (wordIndex < view.wordsDone) return 1;
  if (wordIndex === view.wordIndex) return view.wordProgress;
  return 0;
}

/** "0.15 s later" / "0.10 s earlier" / "on time". */
export function describeOffset(offsetMs: number): string {
  if (offsetMs === 0) return "on time";
  return `${(Math.abs(offsetMs) / 1000).toFixed(2)} s ${offsetMs > 0 ? "later" : "earlier"}`;
}
