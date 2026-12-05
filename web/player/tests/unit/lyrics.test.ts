import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Line, Track } from "@contracts";
import {
  clampOffset,
  computeLyricView,
  COUNTDOWN_LEAD_SEC,
  countdownDot,
  describeOffset,
  followsLongGap,
  lyricTime,
  wordFill,
} from "../../src/lyrics/view";

const here = path.dirname(fileURLToPath(import.meta.url));
const demo = JSON.parse(
  readFileSync(path.resolve(here, "../../../../contracts/fixtures/tracks/trk_demo00000001/track.json"), "utf-8"),
) as Track;
const lines: Line[] = demo.lyrics.lines;

/** The word the wipe is on at lyric time `t`, or null. */
function activeWord(t: number): string | null {
  const view = computeLyricView(lines, t);
  if (view.phase !== "line" || view.wordIndex < 0) return null;
  return lines[view.mainIndex].words[view.wordIndex].text;
}

describe("lyric clock", () => {
  it("is the song position shifted by the offset: positive means later highlights", () => {
    expect(lyricTime(10, 0)).toBe(10);
    expect(lyricTime(10, 250)).toBeCloseTo(9.75, 10);
    expect(lyricTime(10, -250)).toBeCloseTo(10.25, 10);
  });

  it("moves the highlighted word with the offset", () => {
    // At 7.48 s "Every" is just ending (7.0 - 7.45); "word" starts at 7.5.
    expect(activeWord(lyricTime(7.52, 0))).toBe("word");
    // 100 ms later lyrics: at the same song position the wipe is still before "word".
    expect(activeWord(lyricTime(7.52, 100))).toBe("Every");
    // 100 ms earlier lyrics: already well into "word".
    expect(computeLyricView(lines, lyricTime(7.52, -100)).wordProgress).toBeGreaterThan(0.5);
  });

  it("clamps the offset and keeps it an integer", () => {
    expect(clampOffset(123.4)).toBe(123);
    expect(clampOffset(99999)).toBe(5000);
    expect(clampOffset(-99999)).toBe(-5000);
    expect(clampOffset(Number.NaN)).toBe(0);
  });

  it("describes the offset in words", () => {
    expect(describeOffset(0)).toBe("on time");
    expect(describeOffset(150)).toBe("0.15 s later");
    expect(describeOffset(-100)).toBe("0.10 s earlier");
  });
});

describe("what the screen shows (demo fixture)", () => {
  it("highlights the fixture's words at their times", () => {
    const samples: Array<[number, string]> = [
      [4.0, "Testing"],
      [4.2, "Testing"],
      [4.6, "one"],
      [5.9, "three"],
      [7.6, "word"],
      [8.8, "time"],
      [11.6, "join"],
      [14.8, "by"],
      [22.1, "After"],
      [23.3, "we"],
      [26.5, "hear"],
      [30.0, "line"],
    ];
    for (const [t, word] of samples) expect(activeWord(t), `t=${t}`).toBe(word);
  });

  it("tracks every word start and end of the fixture exactly", () => {
    for (const [lineIndex, line] of lines.entries()) {
      for (const [wordIndex, word] of line.words.entries()) {
        const mid = computeLyricView(lines, (word.start + word.end) / 2);
        expect(mid.phase).toBe("line");
        expect(mid.mainIndex).toBe(lineIndex);
        expect(mid.wordIndex).toBe(wordIndex);
        expect(mid.wordProgress).toBeCloseTo(0.5, 5);
        expect(mid.wordsDone).toBe(wordIndex);
        const atStart = computeLyricView(lines, word.start);
        expect(atStart.wordIndex).toBe(wordIndex);
        expect(atStart.wordProgress).toBe(0);
      }
    }
  });

  it("shows no active word in the small gap between two words, but keeps the sung ones lit", () => {
    const view = computeLyricView(lines, 4.47); // between "Testing" (ends 4.45) and "one" (starts 4.5)
    expect(view.phase).toBe("line");
    expect(view.wordIndex).toBe(-1);
    expect(view.wordsDone).toBe(1);
    expect(wordFill(view, 0)).toBe(1);
    expect(wordFill(view, 1)).toBe(0);
  });

  it("fills words as the wipe passes", () => {
    const view = computeLyricView(lines, 8.1); // "light" 8.0 - 8.45
    expect(wordFill(view, 0)).toBe(1);
    expect(wordFill(view, 2)).toBe(1);
    expect(wordFill(view, 3)).toBeCloseTo(0.1 / 0.45, 5);
    expect(wordFill(view, 4)).toBe(0);
  });

  it("opens with the title, then counts in the first line", () => {
    const intro = computeLyricView(lines, 0.5);
    expect(intro.phase).toBe("intro");
    expect(intro.mainIndex).toBe(-1);
    expect(intro.nextIndex).toBe(0);
    expect(intro.waitRemainingSec).toBeCloseTo(3.5, 10);

    const counting = computeLyricView(lines, 1.5);
    expect(counting.phase).toBe("countdown");
    expect(counting.mainIndex).toBe(0);
    expect(counting.countdownSec).toBeCloseTo(2.5, 10);
    expect(counting.nextIndex).toBe(1);

    expect(computeLyricView(lines, 3.99).phase).toBe("countdown");
    expect(computeLyricView(lines, 4.0).phase).toBe("line");
  });

  it("brings the next line up during a short breath, without a countdown", () => {
    const view = computeLyricView(lines, 6.4); // line 1 ended 5.95, line 2 starts 7.0
    expect(view.phase).toBe("gap");
    expect(view.mainIndex).toBe(1);
    expect(view.nextIndex).toBe(2);
    expect(view.countdownSec).toBe(0);
  });

  it("marks the instrumental break and counts back in after it", () => {
    // Line 4 ends at 15.45, line 5 starts at 22.0.
    const early = computeLyricView(lines, 16);
    expect(early.phase).toBe("break");
    expect(early.mainIndex).toBe(-1);
    expect(early.nextIndex).toBe(4);
    expect(early.waitRemainingSec).toBeCloseTo(6, 10);
    expect(early.waitProgress).toBeCloseTo((16 - 15.45) / (22 - 15.45), 5);

    expect(computeLyricView(lines, 18.9).phase).toBe("break");
    const counting = computeLyricView(lines, 19.5);
    expect(counting.phase).toBe("countdown");
    expect(counting.mainIndex).toBe(4);
    expect(counting.countdownSec).toBeCloseTo(2.5, 10);
    expect(computeLyricView(lines, 22.05).phase).toBe("line");
  });

  it("does not preview a line that is still a long break away", () => {
    const view = computeLyricView(lines, 14); // singing line 4; line 5 is after the break
    expect(view.phase).toBe("line");
    expect(view.mainIndex).toBe(3);
    expect(view.nextIndex).toBe(-1);
    expect(followsLongGap(lines, 4)).toBe(true);
    expect(followsLongGap(lines, 1)).toBe(false);
    expect(followsLongGap(lines, 0)).toBe(true);
  });

  it("ends with an outro after the last line", () => {
    const view = computeLyricView(lines, 31);
    expect(view.phase).toBe("outro");
    expect(view.mainIndex).toBe(-1);
    expect(view.nextIndex).toBe(-1);
  });

  it("has nothing to show for a track without lyrics", () => {
    expect(computeLyricView([], 3).phase).toBe("none");
  });

  it("lets the countdown dots go out one per second", () => {
    expect([0, 1, 2].map((i) => countdownDot(COUNTDOWN_LEAD_SEC, i))).toEqual([1, 1, 1]);
    expect([0, 1, 2].map((i) => countdownDot(2.5, i))).toEqual([1, 1, 0.5]);
    expect([0, 1, 2].map((i) => countdownDot(1.0, i))).toEqual([1, 0, 0]);
    expect([0, 1, 2].map((i) => countdownDot(0.25, i))).toEqual([0.25, 0, 0]);
    expect([0, 1, 2].map((i) => countdownDot(0, i))).toEqual([0, 0, 0]);
  });
});
