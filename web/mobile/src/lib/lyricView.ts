/**
 * What the lyric display shows at a given moment, worked out from the contracts'
 * `locateLyric`. Pure, so the choices (what counts as a break, when the next line appears)
 * are testable and the component only draws.
 */
import { locateLyric, type Line } from "@contracts";

/**
 * A gap between lines longer than this is shown as a break, with a countdown that runs until
 * the next line starts. (So is any wait longer than this, e.g. a long intro or a large offset.)
 */
export const BREAK_SEC = 4;

export interface LyricView {
  /**
   * `singing`: a line is being sung. `waiting`: between lines, the next one is shown ready.
   * `break`: a long instrumental stretch before the next line. `done`: after the last line.
   */
  phase: "singing" | "waiting" | "break" | "done";
  /** Index of the line in the main slot (being sung, or about to be), or -1. */
  lineIndex: number;
  /** Index of the line shown underneath, or -1. */
  nextIndex: number;
  /** In the main line: words fully sung, the word being sung (-1: none), and how far into it (0..1). */
  wordsDone: number;
  wordIndex: number;
  wordProgress: number;
  /** Whole seconds until the main line starts (0 while singing). */
  countdown: number;
}

/** `tSec` is the lyric clock: song position minus `lyrics.offsetMs / 1000`. */
export function lyricView(lines: readonly Line[], tSec: number): LyricView {
  const at = locateLyric(lines, tSec);
  if (at.lineIndex !== -1) {
    return {
      phase: "singing",
      lineIndex: at.lineIndex,
      nextIndex: at.nextLineIndex,
      wordsDone: at.wordsDone,
      wordIndex: at.wordIndex,
      wordProgress: at.wordProgress,
      countdown: 0,
    };
  }
  if (at.nextLineIndex === -1) {
    return { phase: "done", lineIndex: -1, nextIndex: -1, wordsDone: 0, wordIndex: -1, wordProgress: 0, countdown: 0 };
  }
  const following = at.nextLineIndex + 1 < lines.length ? at.nextLineIndex + 1 : -1;
  const previousEnd = at.nextLineIndex > 0 ? lines[at.nextLineIndex - 1].end : 0;
  const longGap = lines[at.nextLineIndex].start - previousEnd > BREAK_SEC;
  return {
    phase: longGap || at.untilNextSec > BREAK_SEC ? "break" : "waiting",
    lineIndex: at.nextLineIndex,
    nextIndex: following,
    wordsDone: 0,
    wordIndex: -1,
    wordProgress: 0,
    countdown: Math.max(0, Math.ceil(at.untilNextSec)),
  };
}

/** Everything that changes what is drawn, except the progress inside the current word. */
export function lyricKey(view: LyricView): string {
  return `${view.phase}:${view.lineIndex}:${view.nextIndex}:${view.wordsDone}:${view.wordIndex}:${view.countdown}`;
}
