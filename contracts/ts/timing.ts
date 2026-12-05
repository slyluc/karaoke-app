/**
 * Shared timing maths, so the player and the phone agree on "where in the song are we"
 * and "which word is being sung".
 */
import type { Line, PlaybackState } from "./types";

/** Live song position in seconds, derived from the last playback.state and the server clock. */
export function livePosition(state: PlaybackState, serverNowMs: number): number {
  if (state.status !== "playing") return state.positionSec;
  return Math.max(0, state.positionSec + ((serverNowMs - state.atServerMs) / 1000) * state.rate);
}

export interface LyricPosition {
  /** Index of the line being sung, or -1 when between lines / before the first / after the last. */
  lineIndex: number;
  /** Index of the word being sung inside that line, or -1 when between words. */
  wordIndex: number;
  /** 0..1 progress through the current word (0 when wordIndex is -1). */
  wordProgress: number;
  /** Number of words in the current line that are fully sung. */
  wordsDone: number;
  /** Index of the next line to start, or -1 when there is none. */
  nextLineIndex: number;
  /** Seconds until the next line starts (Infinity when there is none). */
  untilNextSec: number;
}

/**
 * Locate a time inside timed lyrics. `tSec` should already include the track's
 * `lyrics.offsetMs` (pass `position - offsetMs / 1000`).
 */
export function locateLyric(lines: readonly Line[], tSec: number): LyricPosition {
  // Binary search for the last line that starts at or before tSec.
  let lo = 0;
  let hi = lines.length - 1;
  let last = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].start <= tSec) {
      last = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const nextLineIndex = last + 1 < lines.length ? last + 1 : -1;
  const untilNextSec = nextLineIndex === -1 ? Infinity : lines[nextLineIndex].start - tSec;
  if (last === -1 || tSec >= lines[last].end) {
    return { lineIndex: -1, wordIndex: -1, wordProgress: 0, wordsDone: 0, nextLineIndex, untilNextSec };
  }

  const words = lines[last].words;
  let wordIndex = -1;
  let wordProgress = 0;
  let wordsDone = 0;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (tSec >= word.end) {
      wordsDone = i + 1;
    } else if (tSec >= word.start) {
      wordIndex = i;
      wordProgress = word.end > word.start ? (tSec - word.start) / (word.end - word.start) : 1;
      break;
    } else {
      break;
    }
  }
  return { lineIndex: last, wordIndex, wordProgress, wordsDone, nextLineIndex, untilNextSec };
}
