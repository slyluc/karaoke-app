import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Line, Track } from "@contracts";
import {
  deleteLine,
  docsEqual,
  estimateDuration,
  explainRejection,
  insertLine,
  joinLines,
  lineConfidence,
  lineSureness,
  linesFromText,
  lyricsText,
  MIN_WORD_SEC,
  newLineId,
  nextLineToReview,
  nudgeLine,
  nudgeWord,
  repairLines,
  replaceText,
  setLineText,
  setOffset,
  splitLine,
  spreadWords,
  summarizeSureness,
  sureness,
  tapLineEnd,
  tapLineStart,
  tapWordEnd,
  tapWordStart,
  validateLines,
  type EditorDoc,
} from "../../src/editor/doc";
import { History } from "../../src/editor/history";

const here = path.dirname(fileURLToPath(import.meta.url));
const demo = JSON.parse(
  readFileSync(path.resolve(here, "../../../../contracts/fixtures/tracks/trk_demo00000001/track.json"), "utf-8"),
) as Track;
const DURATION = demo.durationSec;

const fresh = (): EditorDoc => ({ lines: structuredClone(demo.lyrics.lines), offsetMs: 0 });
const texts = (line: Line) => line.words.map((w) => w.text);
const timing = (line: Line) => line.words.map((w) => [w.start, w.end]);

/** Everything wrong with these lines: the track rules with no slack at all, the millisecond grid, the song's bounds. */
function problemsIn(lines: readonly Line[], durationSec: number): string[] {
  const out = validateLines(lines, durationSec, 0);
  for (const line of lines) {
    if (line.text.trim() === "") out.push(`${line.id}: empty text`);
    const times = [line.start, line.end];
    for (const word of line.words) times.push(word.start, word.end);
    for (const t of times) {
      if (Math.abs(t * 1000 - Math.round(t * 1000)) > 1e-6) out.push(`${line.id}: ${t} is off the millisecond grid`);
      if (!(t >= 0 && t <= durationSec)) out.push(`${line.id}: ${t} is outside the song`);
    }
  }
  return out;
}

function expectValid(lines: readonly Line[], durationSec: number, what = ""): void {
  expect(problemsIn(lines, durationSec), what).toEqual([]);
}

describe("the track rules", () => {
  it("accepts the fixture and names each kind of violation", () => {
    expect(validateLines(demo.lyrics.lines, DURATION)).toEqual([]);

    const broken = fresh().lines;
    broken[1] = { ...broken[1], start: 5.0, words: broken[1].words.map((w, i) => (i === 0 ? { ...w, start: 5.0 } : w)) }; // before l1 ends (5.95)
    expect(validateLines(broken, DURATION)).toEqual(["lyrics.lines[1]: starts before the previous line ends"]);

    const overlap = fresh().lines;
    overlap[0].words[1] = { ...overlap[0].words[1], start: 4.3 }; // "Testing" ends at 4.45
    expect(validateLines(overlap, DURATION)).toEqual(["lyrics.lines[0].words[1]: overlaps the previous word"]);

    const edges = fresh().lines;
    edges[2] = { ...edges[2], start: 10.4, end: 12.6 };
    expect(validateLines(edges, DURATION)).toEqual([
      "lyrics.lines[2]: start must equal its first word's start",
      "lyrics.lines[2]: end must equal its last word's end",
    ]);

    const empty = fresh().lines;
    empty[3] = { ...empty[3], words: [] };
    empty[4] = { ...empty[4], id: "l1" };
    empty[6].words[4] = { ...empty[6].words[4], end: 40 };
    empty[6].end = 40;
    expect(validateLines(empty, DURATION)).toEqual([
      "lyrics.lines[3]: has no words",
      "lyrics.lines[4]: duplicate id 'l1'",
      "lyrics.lines[6]: ends after the track does",
    ]);
  });

  it("allows the server's one millisecond of slack, and none when asked for none", () => {
    const lines = fresh().lines;
    lines[1] = { ...lines[1], start: 5.9495, words: lines[1].words.map((w, i) => (i === 0 ? { ...w, start: 5.9495 } : w)) };
    expect(validateLines(lines, DURATION)).toEqual([]);
    expect(validateLines(lines, DURATION, 0)).toEqual(["lyrics.lines[1]: starts before the previous line ends"]);
  });
});

describe("repair", () => {
  it("leaves a valid document alone, object for object", () => {
    const lines = fresh().lines;
    const repaired = repairLines(lines, DURATION);
    expect(repaired).toHaveLength(lines.length);
    repaired.forEach((line, i) => expect(line).toBe(lines[i]));
  });

  it("drops empty words and lines, fixes ids, order, overlap and times outside the song", () => {
    const mess: Line[] = [
      { id: "a", start: 3, end: 5, text: "one two", words: [{ text: "one", start: 3, end: 4.2, confidence: 0.4 }, { text: "two", start: 4.0004, end: 5, confidence: null }] },
      { id: "a", start: 4.5, end: 6, text: "three", words: [{ text: " three ", start: 4.5, end: 6, confidence: 7 }] },
      { id: "b", start: 7, end: 8, text: "", words: [{ text: "  ", start: 7, end: 8, confidence: null }] },
      { id: "", start: -2, end: Number.NaN, text: "", words: [{ text: "late", start: 31.5, end: 99, confidence: null }, { text: "later", start: 30, end: 29, confidence: null }] },
    ];
    const repaired = repairLines(mess, 32);
    expectValid(repaired, 32);
    expect(repaired.map((l) => l.text)).toEqual(["one two", "three", "late later"]);
    expect(new Set(repaired.map((l) => l.id)).size).toBe(3);
    // "two" started inside "one": it now starts where "one" ends.
    expect(timing(repaired[0])).toEqual([[3, 4.2], [4.2, 5]]);
    // The second line started before the first ended: moved whole, keeping its length.
    expect(timing(repaired[1])).toEqual([[5, 6.5]]);
    expect(repaired[1].words[0]).toMatchObject({ text: "three", confidence: 1 });
    expect(timing(repaired[2])).toEqual([[31.5, 32], [32, 32]]);
    // Repairing twice changes nothing more.
    expect(repairLines(repaired, 32)).toEqual(repaired);
  });
});

describe("sharing time out between words", () => {
  it("is back to back, on the millisecond grid, longer words longer, ending exactly at the end", () => {
    const words = spreadWords(["I", "love", "everything"], 10, 12.5);
    expect(words.map((w) => w.text)).toEqual(["I", "love", "everything"]);
    expect(words[0].start).toBe(10);
    expect(words[2].end).toBe(12.5);
    expect(words[1].start).toBe(words[0].end);
    expect(words[2].start).toBe(words[1].end);
    const lengths = words.map((w) => w.end - w.start);
    expect(lengths[0]).toBeLessThan(lengths[1]);
    expect(lengths[1]).toBeLessThan(lengths[2]);
    // Even a one-letter word gets a real share.
    expect(lengths[0]).toBeGreaterThan(0.3);
    expect(words.every((w) => w.confidence === null)).toBe(true);
    // No time at all is still a valid answer.
    expect(spreadWords(["a", "b"], 5, 5).map((w) => [w.start, w.end])).toEqual([[5, 5], [5, 5]]);
    expect(spreadWords(["a"], 5, 4, 0)).toEqual([{ text: "a", start: 5, end: 5, confidence: 0 }]);
  });
});

describe("editing text", () => {
  it("keeps the timing of every word when one word is corrected", () => {
    const doc = fresh();
    const next = setLineText(doc, 1, "Every word should shine on time");
    expect(next.lines[1].text).toBe("Every word should shine on time");
    expect(timing(next.lines[1])).toEqual(timing(doc.lines[1]));
    expect(next.lines[1].id).toBe("l2");
    // Untouched lines are the same objects, so the screen does not redraw them.
    expect(next.lines[0]).toBe(doc.lines[0]);
    expectValid(next.lines, DURATION);
  });

  it("ignores case and punctuation when deciding what changed", () => {
    const doc = fresh();
    const next = setLineText(doc, 0, "testing, ONE two three!");
    expect(texts(next.lines[0])).toEqual(["testing,", "ONE", "two", "three!"]);
    expect(timing(next.lines[0])).toEqual(timing(doc.lines[0]));
    expect(setLineText(next, 0, "  testing,   ONE two three!  ")).toBe(next);
  });

  it("spreads a different number of words over the time of the words they replace", () => {
    const doc = fresh();
    // "should light" (7.75 - 8.45) becomes three words.
    const next = setLineText(doc, 1, "Every word must be bright on time");
    const words = next.lines[1].words;
    expect(texts(next.lines[1])).toEqual(["Every", "word", "must", "be", "bright", "on", "time"]);
    expect([words[0].start, words[1].start, words[5].start, words[6].end]).toEqual([7.0, 7.5, 8.5, 9.2]);
    expect(words[2].start).toBe(7.75);
    expect(words[4].end).toBe(8.45);
    expect(words[2].end).toBe(words[3].start);
    // Longer words get more of the time.
    expect(words[4].end - words[4].start).toBeGreaterThan(words[3].end - words[3].start);
    expect(words[2].confidence).toBeNull();
    expect(words[0].confidence).toBe(1);
    expectValid(next.lines, DURATION);
  });

  it("puts typed-in words into the silence next to them, or shares a neighbour's time when there is none", () => {
    const doc = fresh();
    // The line ends at 5.95 inside its own span; a new last word has no gap: it shares "three".
    const tail = setLineText(doc, 0, "Testing one two three four");
    expect(tail.lines[0].start).toBe(4.0);
    expect(tail.lines[0].end).toBe(5.95);
    expect(tail.lines[0].words[3].start).toBe(5.5);
    expect(tail.lines[0].words[4].end).toBe(5.95);
    expectValid(tail.lines, DURATION);

    // A new first word: shares the time of "Testing".
    const head = setLineText(doc, 0, "Now testing one two three");
    expect(head.lines[0].start).toBe(4.0);
    expect(head.lines[0].words[1].end).toBe(4.45);
    expect(head.lines[0].words[2]).toEqual(doc.lines[0].words[1]);
    expectValid(head.lines, DURATION);

    // Words between two that have a real gap between them go into that gap.
    const gappy: EditorDoc = {
      offsetMs: 0,
      lines: [{ id: "l1", start: 1, end: 4, text: "a b", words: [{ text: "a", start: 1, end: 1.5, confidence: 1 }, { text: "b", start: 3, end: 4, confidence: 1 }] }],
    };
    const mid = setLineText(gappy, 0, "a new words b");
    expect(mid.lines[0].words[0]).toEqual(gappy.lines[0].words[0]);
    expect(mid.lines[0].words[3]).toEqual(gappy.lines[0].words[1]);
    expect([mid.lines[0].words[1].start, mid.lines[0].words[2].end]).toEqual([1.5, 3]);
  });

  it("deleting words keeps the others, and empty text changes nothing", () => {
    const doc = fresh();
    const next = setLineText(doc, 0, "one two");
    expect(timing(next.lines[0])).toEqual([[4.5, 4.95], [5.0, 5.45]]);
    expect([next.lines[0].start, next.lines[0].end]).toEqual([4.5, 5.45]);
    expect(setLineText(doc, 0, "   ")).toBe(doc);
    expect(setLineText(doc, 99, "x")).toBe(doc);
    expectValid(next.lines, DURATION);
  });
});

describe("lines", () => {
  it("splits at the caret and joins back to exactly what it was", () => {
    const doc = fresh();
    const text = doc.lines[1].text; // "Every word should light on time"
    const split = splitLine(doc, 1, text, text.indexOf("light"));
    expect(split.lines).toHaveLength(8);
    expect(split.lines[1].text).toBe("Every word should");
    expect(split.lines[2].text).toBe("light on time");
    expect([split.lines[1].start, split.lines[1].end, split.lines[2].start, split.lines[2].end]).toEqual([7.0, 7.975, 8.0, 9.2]);
    expect(split.lines[1].id).toBe("l2");
    expect(split.lines[2].id).toBe("l8");
    expectValid(split.lines, DURATION);

    const joined = joinLines(split, 1);
    expect(docsEqual(joined, doc)).toBe(true);
  });

  it("a caret inside a word cuts the word, and a caret at either end only changes the text", () => {
    const doc = fresh();
    const cut = splitLine(doc, 0, "Testing one two three", 3); // "Tes|ting"
    expect(cut.lines[0].text).toBe("Tes");
    expect(cut.lines[1].text).toBe("ting one two three");
    expect(cut.lines[0].start).toBe(4.0);
    expect(cut.lines[0].end).toBe(cut.lines[1].start);
    expect(cut.lines[1].words[0].end).toBe(4.45);
    expectValid(cut.lines, DURATION);

    expect(splitLine(doc, 0, "Testing one two three", 0)).toBe(doc);
    const retyped = splitLine(doc, 0, "Testing one two tree", 20);
    expect(retyped.lines).toHaveLength(7);
    expect(retyped.lines[0].text).toBe("Testing one two tree");
  });

  it("deletes a line and adds one into the silence that is there", () => {
    const doc = fresh();
    expect(deleteLine(doc, 2).lines.map((l) => l.id)).toEqual(["l1", "l2", "l4", "l5", "l6", "l7"]);

    // Between l4 (ends 15.45) and l5 (starts 22.0) there is a long break.
    const added = insertLine(doc, 3, "A brand new line", DURATION);
    const line = added.lines[4];
    expect(line.text).toBe("A brand new line");
    expect(line.start).toBeGreaterThan(15.45);
    expect(line.end).toBeLessThan(22.0);
    expect(line.end - line.start).toBeCloseTo(estimateDuration(["A", "brand", "new", "line"]), 2);
    expect(line.words.every((w) => w.confidence === 0)).toBe(true);
    expect(added.lines[5]).toBe(doc.lines[4]);
    expect(newLineId(doc.lines)).toBe("l8");
    expect(line.id).toBe("l8");
    expectValid(added.lines, DURATION);

    // At the very top.
    const first = insertLine(doc, -1, "Intro words", DURATION);
    expect(first.lines[0].text).toBe("Intro words");
    expect(first.lines[0].end).toBeLessThanOrEqual(4.0);
    expectValid(first.lines, DURATION);
  });

  it("a line added where there is no silence pushes the following lines along instead of overlapping them", () => {
    const tight: EditorDoc = {
      offsetMs: 0,
      lines: [
        { id: "l1", start: 1, end: 2, text: "a", words: [{ text: "a", start: 1, end: 2, confidence: 1 }] },
        { id: "l2", start: 2, end: 3, text: "b", words: [{ text: "b", start: 2, end: 3, confidence: 1 }] },
        { id: "l3", start: 3.1, end: 4, text: "c", words: [{ text: "c", start: 3.1, end: 4, confidence: 1 }] },
      ],
    };
    const next = insertLine(tight, 0, "squeezed in here", 30);
    expect(next.lines.map((l) => l.text)).toEqual(["a", "squeezed in here", "b", "c"]);
    expect(next.lines[1].start).toBe(2);
    expect(next.lines[2].start).toBe(next.lines[1].end);
    expect(next.lines[2].end - next.lines[2].start).toBeCloseTo(1, 6);
    expect(next.lines[3].start).toBeGreaterThanOrEqual(next.lines[2].end);
    expectValid(next.lines, 30);
  });

  it("turns pasted text into lines in order across the song, flagged as not timed yet", () => {
    const lines = linesFromText("First line here\n\n  Second   line \r\nThird\n", 30);
    expect(lines.map((l) => l.text)).toEqual(["First line here", "Second line", "Third"]);
    expect(lines.map((l) => l.id)).toEqual(["l1", "l2", "l3"]);
    expect(lines.every((l) => l.words.every((w) => w.confidence === 0))).toBe(true);
    expect(lines[1].start).toBeGreaterThan(10);
    expectValid(lines, 30);
    expect(linesFromText(" \n ", 30)).toEqual([]);
    expect(lyricsText(lines)).toBe("First line here\nSecond line\nThird");
    // Far too many lines for a short song still gives a valid document.
    expectValid(linesFromText(Array.from({ length: 200 }, (_, i) => `line number ${i}`).join("\n"), 8), 8);
  });

  it("replacing the whole text keeps each line's place when the number of lines is the same", () => {
    const doc = fresh();
    const same = replaceText(doc, doc.lines.map((l, i) => (i === 2 ? "Backing singers join in here" : l.text)).join("\n"), DURATION);
    expect(same.lines[2].text).toBe("Backing singers join in here");
    expect(timing(same.lines[2])).toEqual(timing(doc.lines[2]));
    expect(same.lines[0]).toBe(doc.lines[0]);

    const other = replaceText(doc, "Only\nTwo lines now", DURATION);
    expect(other.lines).toHaveLength(2);
    expect(other.lines[1].words[0].confidence).toBe(0);
    expectValid(other.lines, DURATION);
    expect(replaceText(doc, "", DURATION)).toBe(doc);
  });
});

describe("nudging", () => {
  it("moves a line by the step, words and all", () => {
    const doc = fresh();
    const later = nudgeLine(doc, 1, 0.05, DURATION);
    expect(timing(later.lines[1])[0]).toEqual([7.05, 7.5]);
    expect([later.lines[1].start, later.lines[1].end]).toEqual([7.05, 9.25]);
    expect(later.lines[1].words.every((w) => w.confidence === null)).toBe(true);
    const back = nudgeLine(later, 1, -0.05, DURATION);
    expect(timing(back.lines[1])).toEqual(timing(doc.lines[1]));
    expectValid(later.lines, DURATION);
  });

  it("a neighbour gives way by shortening its nearest word, and the move stops when it has nothing left", () => {
    const doc = fresh();
    // l1 ends at 5.95, l2 starts at 7.0. Moving l2 1.2 s earlier lands it at 5.8: l1's last word is cut.
    const early = nudgeLine(doc, 1, -1.2, DURATION);
    expect(early.lines[1].start).toBe(5.8);
    expect(early.lines[0].end).toBe(5.8);
    expect(early.lines[0].words[3]).toMatchObject({ text: "three", start: 5.5, end: 5.8 });
    expect(early.lines[0].words[2]).toEqual(doc.lines[0].words[2]);
    expectValid(early.lines, DURATION);

    // Far too far: l1 keeps a sliver for each of its four words and l2 stops right after it.
    const stopped = nudgeLine(doc, 1, -30, DURATION);
    expect(stopped.lines[1].start).toBeCloseTo(4.0 + 4 * MIN_WORD_SEC, 6);
    expect(stopped.lines[0].start).toBe(4.0);
    expect(stopped.lines[0].words.every((w) => w.end - w.start >= MIN_WORD_SEC - 1e-9)).toBe(true);
    expectValid(stopped.lines, DURATION);

    // The last line cannot leave the song.
    const end = nudgeLine(doc, 6, 30, DURATION);
    expect(end.lines[6].end).toBe(DURATION);
    expect(nudgeLine(end, 6, 0.05, DURATION)).toBe(end);
    // The first line cannot start before zero.
    expect(nudgeLine(doc, 0, -30, DURATION).lines[0].start).toBe(0);
  });

  it("moves one word inside its line; the words next to it give way", () => {
    const doc = fresh();
    // "word" 7.5 - 7.725, between "Every" (7.0 - 7.45) and "should" (7.75 - 7.975).
    const earlier = nudgeWord(doc, 1, 1, -0.1, DURATION);
    expect(earlier.lines[1].words[1]).toMatchObject({ start: 7.4, end: 7.625, confidence: 1 });
    expect(earlier.lines[1].words[0].end).toBe(7.4);
    expect(earlier.lines[1].words[2]).toEqual(doc.lines[1].words[2]);
    expectValid(earlier.lines, DURATION);

    const later = nudgeWord(doc, 1, 1, 0.1, DURATION);
    expect(later.lines[1].words[1]).toMatchObject({ start: 7.6, end: 7.825 });
    expect(later.lines[1].words[2].start).toBe(7.825);
    expectValid(later.lines, DURATION);

    // The first word takes the line's start with it.
    const first = nudgeWord(doc, 1, 0, -0.2, DURATION);
    expect(first.lines[1].start).toBe(6.8);
    // It cannot jump over its neighbour.
    const blocked = nudgeWord(doc, 1, 1, -30, DURATION);
    expect(blocked.lines[1].words[1].start).toBeCloseTo(7.0 + MIN_WORD_SEC, 6);
    expectValid(blocked.lines, DURATION);
    expect(nudgeWord(doc, 1, 9, 0.1, DURATION)).toBe(doc);
  });

  it("clamps the whole-song offset", () => {
    const doc = fresh();
    expect(setOffset(doc, 120).offsetMs).toBe(120);
    expect(setOffset(doc, 0)).toBe(doc);
    expect(setOffset(doc, 999_999).offsetMs).toBe(5000);
  });
});

describe("tap along", () => {
  it("by line: the tapped line starts at the tap, keeps its length, and its words are shared out by length", () => {
    const doc = fresh();
    const next = tapLineStart(doc, 1, 7.4, DURATION);
    const line = next.lines[1];
    expect(line.start).toBe(7.4);
    expect(line.end).toBeCloseTo(7.4 + 2.2, 6);
    expect(texts(line)).toEqual(texts(doc.lines[1]));
    expect(line.text).toBe(doc.lines[1].text);
    // Back to back, longer words longer.
    for (let i = 1; i < line.words.length; i++) expect(line.words[i].start).toBe(line.words[i - 1].end);
    expect(line.words[2].end - line.words[2].start).toBeGreaterThan(line.words[4].end - line.words[4].start); // "should" vs "on"
    expect(line.words.every((w) => w.confidence === null)).toBe(true);
    expectValid(next.lines, DURATION);
  });

  it("by line: a tap ends the line before it there, and lines still to come are moved out of the way", () => {
    const doc = fresh();
    // The singer starts line 2 while line 1 is (wrongly) still running: line 1 is cut at the tap.
    const early = tapLineStart(doc, 1, 5.6, DURATION);
    expect(early.lines[0].end).toBe(5.6);
    expect(early.lines[1].start).toBe(5.6);
    expectValid(early.lines, DURATION);

    // The automatic timing had every line far too early: tapping line 2 at 12 s pushes the rest back.
    const late = tapLineStart(doc, 1, 12, DURATION);
    expect(late.lines[1].start).toBe(12);
    expect(late.lines[2].start).toBeGreaterThanOrEqual(late.lines[1].end);
    expect(late.lines[2].end - late.lines[2].start).toBeCloseTo(1.95, 6);
    expect(late.lines[4]).toBe(doc.lines[4]); // after the break nothing had to move
    expectValid(late.lines, DURATION);

    // A whole run of taps, as in a real session: each line lands exactly where it was tapped.
    const taps = [3.2, 6.1, 9.4, 12.2, 20.5, 24.1, 27.9];
    let run = doc;
    taps.forEach((t, i) => {
      run = tapLineStart(run, i, t, DURATION);
      expectValid(run.lines, DURATION, `after tap ${i}`);
    });
    expect(run.lines.map((l) => l.start)).toEqual(taps);
    run.lines.forEach((line, i) => {
      if (i + 1 < run.lines.length) expect(line.end).toBeLessThanOrEqual(run.lines[i + 1].start);
    });
  });

  it("by line: releasing the key sets where the line ends", () => {
    const doc = tapLineStart(fresh(), 1, 7.4, DURATION);
    const held = tapLineEnd(doc, 1, 8.9, DURATION);
    expect([held.lines[1].start, held.lines[1].end]).toEqual([7.4, 8.9]);
    expect(held.lines[1].words[5].end).toBe(8.9);
    // Held into the next line: that one gives way.
    const long = tapLineEnd(doc, 1, 10.9, DURATION);
    expect(long.lines[1].end).toBe(10.9);
    expect(long.lines[2].start).toBe(10.9);
    expectValid(long.lines, DURATION);
    // A release before the line started cannot make it negative.
    const tiny = tapLineEnd(doc, 1, 1, DURATION);
    expect(tiny.lines[1].end).toBeCloseTo(7.4 + 6 * MIN_WORD_SEC, 6);
    expectValid(tiny.lines, DURATION);
  });

  it("a pasted line with placeholder timing gets a sensible length when tapped", () => {
    const doc: EditorDoc = { offsetMs: 0, lines: linesFromText("one\ntwo three four five six\nseven", 300) };
    const next = tapLineStart(doc, 1, 20, 300);
    const length = next.lines[1].end - next.lines[1].start;
    expect(length).toBeCloseTo(estimateDuration(["two", "three", "four", "five", "six"]), 2);
    expect(length).toBeGreaterThan(1.5);
    expect(length).toBeLessThan(5);
    expectValid(next.lines, 300);
  });

  it("by word: each tap starts a word, ends the one before, and shares the rest of the line out", () => {
    let doc = fresh();
    doc = tapWordStart(doc, 1, 0, 7.1, DURATION);
    expect(doc.lines[1].start).toBe(7.1);
    expect(doc.lines[1].words[0].confidence).toBe(1);
    expect(doc.lines[1].words[1].confidence).toBeNull();
    doc = tapWordStart(doc, 1, 1, 7.6, DURATION);
    doc = tapWordStart(doc, 1, 2, 7.8, DURATION);
    const words = doc.lines[1].words;
    expect([words[0].start, words[0].end]).toEqual([7.1, 7.6]);
    expect([words[1].start, words[1].end]).toEqual([7.6, 7.8]);
    expect(words[2].start).toBe(7.8);
    expect(words.slice(0, 3).every((w) => w.confidence === 1)).toBe(true);
    expect(words[5].end).toBeCloseTo(7.1 + 2.2, 6);
    expectValid(doc.lines, DURATION);

    // Tapping past the end of the line makes the line longer rather than squashing the last words.
    doc = tapWordStart(doc, 1, 3, 9.25, DURATION);
    expect(doc.lines[1].end).toBeGreaterThan(9.25 + 0.4);
    expectValid(doc.lines, DURATION);

    // A tap that comes "before" the previous word (a slip) is held just after it.
    const slip = tapWordStart(fresh(), 1, 2, 1.0, DURATION);
    expect(slip.lines[1].words[2].start).toBeCloseTo(7.5 + MIN_WORD_SEC, 6);
    expectValid(slip.lines, DURATION);
  });

  it("by word: releasing the key ends the word, and the next tap leaves that end alone", () => {
    let doc = tapWordStart(fresh(), 1, 0, 7.1, DURATION);
    doc = tapWordEnd(doc, 1, 0, 7.3, DURATION);
    expect(doc.lines[1].words[0].end).toBe(7.3);
    expectValid(doc.lines, DURATION);
    const kept = tapWordStart(doc, 1, 1, 7.6, DURATION, { keepPreviousEnd: true });
    expect([kept.lines[1].words[0].end, kept.lines[1].words[1].start]).toEqual([7.3, 7.6]);
    const closed = tapWordStart(doc, 1, 1, 7.6, DURATION);
    expect(closed.lines[1].words[0].end).toBe(7.6);
    // Held past the start of the following words: they move up.
    const long = tapWordEnd(doc, 1, 0, 8.4, DURATION);
    expect(long.lines[1].words[1].start).toBe(8.4);
    expectValid(long.lines, DURATION);
    // The last word of the last line, held to the very end of the song.
    const last = tapWordEnd(fresh(), 6, 4, 99, DURATION);
    expect(last.lines[6].end).toBe(DURATION);
    expectValid(last.lines, DURATION);
  });
});

describe("how sure the pipeline was", () => {
  it("grades words and lines in three levels, and counts them", () => {
    expect(sureness(0.9)).toBe("sure");
    expect(sureness(0.6)).toBe("sure");
    expect(sureness(0.45)).toBe("unsure");
    expect(sureness(0.2)).toBe("doubtful");
    expect(sureness(null)).toBe("unknown");

    const line = (id: string, confidences: Array<number | null>): Line => ({
      id,
      start: 0,
      end: 1,
      text: "x",
      words: confidences.map((confidence) => ({ text: "x", start: 0, end: 1, confidence })),
    });
    const lines = [line("a", [0.9, 0.8]), line("b", [0.3, 0.5, null]), line("c", [0.1, 0.2]), line("d", [null]), line("e", [0.05])];
    expect(lineConfidence(lines[1])).toBeCloseTo(0.4, 10);
    expect(lineConfidence(lines[3])).toBeNull();
    expect(lines.map(lineSureness)).toEqual(["sure", "unsure", "doubtful", "unknown", "doubtful"]);
    expect(summarizeSureness(lines)).toEqual({ sure: 1, unsure: 1, doubtful: 2, unknown: 1 });

    // "Next line to look at" goes to the doubtful ones while there are any, and wraps round.
    expect(nextLineToReview(lines, 0)).toBe(2);
    expect(nextLineToReview(lines, 2)).toBe(4);
    expect(nextLineToReview(lines, 4)).toBe(2);
    expect(nextLineToReview(lines, 4, -1)).toBe(2);
    expect(nextLineToReview(lines, -1)).toBe(2);
    expect(nextLineToReview(lines.slice(0, 2), 0)).toBe(1);
    expect(nextLineToReview([lines[0], lines[3]], 0)).toBe(-1);
    expect(nextLineToReview([], 0)).toBe(-1);
  });
});

describe("plain words for a rejected save", () => {
  it("names the line and what is wrong with it", () => {
    expect(explainRejection("lyrics.lines[3]: starts before the previous line ends")).toMatch(/^Line 4 starts before the line above it has finished\. Nothing was saved\./);
    expect(explainRejection("lyrics.lines[0].words[2]: overlaps the previous word")).toMatch(/^Two words in line 1 overlap\./);
    expect(explainRejection("lyrics.lines[11]: ends after the track does")).toMatch(/^Line 12 ends after the song does\./);
    expect(explainRejection("lines.4.words.0.start: Input should be greater than or equal to 0")).toMatch(/^The karaoke app did not accept these lyrics\./);
  });
});

describe("undo and redo", () => {
  it("walks back and forward through the exact documents", () => {
    const a = fresh();
    const b = setLineText(a, 0, "Checking one two three");
    const c = nudgeLine(b, 1, 0.05, DURATION);
    const history = new History(a);
    expect(history.canUndo).toBe(false);
    expect(history.push(b)).toBe(true);
    expect(history.push(c)).toBe(true);
    expect(history.push(c)).toBe(false);
    expect(history.undo()).toBe(b);
    expect(history.undo()).toBe(a);
    expect(history.undo()).toBeNull();
    expect(history.canRedo).toBe(true);
    expect(history.redo()).toBe(b);
    // A new change after an undo drops what could have been redone.
    const d = deleteLine(b, 6);
    history.push(d);
    expect(history.canRedo).toBe(false);
    expect(history.redo()).toBeNull();
    expect(history.undo()).toBe(b);
    expect(history.present).toBe(b);
  });

  it("folds steps with the same merge key into one, until sealed", () => {
    const a = fresh();
    const history = new History(a);
    let doc = a;
    for (let i = 0; i < 5; i++) {
      doc = nudgeLine(doc, 2, 0.05, DURATION);
      history.push(doc, "nudge:l3");
    }
    expect(history.undo()).toBe(a);
    history.redo();
    history.seal();
    const more = nudgeLine(doc, 2, 0.05, DURATION);
    history.push(more, "nudge:l3");
    expect(history.undo()).toBe(doc);

    history.reset(a);
    expect(history.canUndo).toBe(false);
    expect(history.canRedo).toBe(false);
  });

  it("keeps a limited number of steps", () => {
    const history = new History(0, 3);
    for (let i = 1; i <= 10; i++) history.push(i);
    expect([history.undo(), history.undo(), history.undo(), history.undo()]).toEqual([9, 8, 7, null]);
  });
});

// ---------------------------------------------------------------------------- property test

/** A small seeded generator, so a failure can be replayed from its seed. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const VOCABULARY = ["I", "a", "love", "you", "tonight", "everything", "oh", "baby", "don't", "stop", "la", "wonderful", "é", "now,", "yeah!", "x"];

function randomDoc(random: () => number): { doc: EditorDoc; duration: number } {
  const lineCount = Math.floor(random() * 10);
  const lines: Line[] = [];
  let t = random() < 0.3 ? 0 : Math.round(random() * 5000) / 1000;
  for (let i = 0; i < lineCount; i++) {
    const wordCount = 1 + Math.floor(random() * 7);
    const words = [];
    for (let w = 0; w < wordCount; w++) {
      // Gaps and lengths of zero are legal and must be survived.
      if (random() < 0.5) t += Math.round(random() * 400) / 1000;
      const start = t;
      t += random() < 0.1 ? 0 : Math.round(random() * 900) / 1000;
      const confidence = random() < 0.2 ? null : Math.round(random() * 100) / 100;
      words.push({ text: VOCABULARY[Math.floor(random() * VOCABULARY.length)], start: Math.round(start * 1000) / 1000, end: Math.round(t * 1000) / 1000, confidence });
    }
    lines.push({ id: random() < 0.9 ? `l${i + 1}` : `x${i}`, start: words[0].start, end: words[words.length - 1].end, text: words.map((w) => w.text).join(" "), words });
    if (random() < 0.6) t += Math.round(random() * 6000) / 1000;
    t = Math.round(t * 1000) / 1000;
  }
  // Sometimes the song ends exactly where the last line does.
  const duration = Math.round((t + (random() < 0.3 ? 0 : random() * 20)) * 1000) / 1000 || 5;
  return { doc: { lines, offsetMs: 0 }, duration };
}

function randomText(random: () => number, line: Line | undefined): string {
  const words = line ? line.words.map((w) => w.text) : [];
  const edits = 1 + Math.floor(random() * 3);
  for (let i = 0; i < edits; i++) {
    const at = Math.floor(random() * (words.length + 1));
    const roll = random();
    const word = VOCABULARY[Math.floor(random() * VOCABULARY.length)];
    if (roll < 0.35) words.splice(at, 0, word);
    else if (roll < 0.6 && words.length > 0) words.splice(Math.min(at, words.length - 1), 1);
    else if (words.length > 0) words[Math.min(at, words.length - 1)] = word;
    else words.push(word);
  }
  return random() < 0.1 ? "" : words.join(random() < 0.2 ? "   " : " ");
}

describe("every operation keeps the document valid (property test)", () => {
  it("over thousands of random edits on random documents", () => {
    const counts: Record<string, number> = {};
    let changed = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const random = mulberry32(seed);
      const made = randomDoc(random);
      const duration = made.duration;
      let doc = made.doc;
      expectValid(doc.lines, duration, `seed ${seed}: generated`);
      const history = new History(doc);
      const trail: EditorDoc[] = [doc];

      for (let step = 0; step < 40; step++) {
        const n = doc.lines.length;
        const index = Math.floor(random() * (n + 1)) - (random() < 0.05 ? 1 : 0);
        const line: Line | undefined = doc.lines[index];
        const wordIndex = line ? Math.floor(random() * (line.words.length + 1)) : 0;
        const time = Math.round((random() * (duration + 4) - 2) * 1000) / 1000;
        const delta = (random() < 0.5 ? -1 : 1) * (random() < 0.7 ? Math.round(random() * 300) / 1000 : random() * 40);
        const ops: Array<[string, () => EditorDoc]> = [
          ["setLineText", () => setLineText(doc, index, randomText(random, line))],
          ["splitLine", () => {
            const text = randomText(random, line);
            return splitLine(doc, index, text, Math.floor(random() * (text.length + 2)) - 1);
          }],
          ["joinLines", () => joinLines(doc, index)],
          ["deleteLine", () => deleteLine(doc, index)],
          ["insertLine", () => insertLine(doc, index - 1, randomText(random, undefined), duration)],
          ["replaceText", () => replaceText(doc, doc.lines.map((l) => randomText(random, l)).concat(random() < 0.3 ? ["extra line"] : []).join("\n"), duration)],
          ["nudgeLine", () => nudgeLine(doc, index, delta, duration)],
          ["nudgeWord", () => nudgeWord(doc, index, wordIndex, delta, duration)],
          ["tapLineStart", () => tapLineStart(doc, index, time, duration)],
          ["tapLineEnd", () => tapLineEnd(doc, index, time, duration)],
          ["tapWordStart", () => tapWordStart(doc, index, wordIndex, time, duration, { keepPreviousEnd: random() < 0.3 })],
          ["tapWordEnd", () => tapWordEnd(doc, index, wordIndex, time, duration)],
          ["setOffset", () => setOffset(doc, Math.round(delta * 1000))],
        ];
        const [name, run] = ops[Math.floor(random() * ops.length)];
        const before = doc;
        const snapshot = JSON.stringify(before);
        const next = run();
        const what = `seed ${seed} step ${step} ${name}(index ${index}, word ${wordIndex}, t ${time}, delta ${delta})`;

        const wrong = problemsIn(next.lines, duration);
        // Nothing to repair: what the editor holds is what would be sent.
        const repaired = repairLines(next.lines, duration);
        if (repaired.length !== next.lines.length || repaired.some((l, i) => l !== next.lines[i])) wrong.push("repair would still change it");
        // Operations never change the document they were given.
        if (JSON.stringify(before) !== snapshot) wrong.push("the input document was modified");
        if (wrong.length > 0) expect(wrong, what).toEqual([]);

        counts[name] = (counts[name] ?? 0) + 1;
        if (history.push(next)) {
          changed += 1;
          trail.push(next);
        }
        doc = next;
      }

      // Undo walks back through exactly the documents that were held, and redo forward again.
      let walked = true;
      for (let i = trail.length - 2; i >= 0; i--) walked = history.undo() === trail[i] && walked;
      walked = history.undo() === null && walked;
      for (let i = 1; i < trail.length; i++) walked = history.redo() === trail[i] && walked;
      walked = history.redo() === null && walked;
      expect(walked, `seed ${seed}: undo and redo`).toBe(true);
    }
    // The run really exercised everything.
    expect(Object.keys(counts)).toHaveLength(13);
    for (const count of Object.values(counts)) expect(count).toBeGreaterThan(500);
    expect(changed).toBeGreaterThan(5000);
  });

  it("repair makes any garbage valid, and is settled after one pass", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const random = mulberry32(seed * 7919);
      const { doc, duration } = randomDoc(random);
      // Scramble: shuffle some lines, break times, empty some words, duplicate ids.
      const lines = doc.lines.map((line) => ({
        ...line,
        id: random() < 0.2 ? "dup" : line.id,
        start: random() < 0.2 ? random() * 50 - 5 : line.start,
        text: random() < 0.2 ? "" : line.text,
        words: line.words.map((word) => ({
          ...word,
          text: random() < 0.1 ? " " : word.text,
          start: random() < 0.3 ? random() * (duration + 10) - 3 : word.start,
          end: random() < 0.3 ? random() * (duration + 10) - 3 : random() < 0.05 ? Number.NaN : word.end,
          confidence: random() < 0.1 ? 3 : word.confidence,
        })),
      }));
      if (random() < 0.5) lines.reverse();
      const repaired = repairLines(lines, duration);
      expectValid(repaired, duration, `seed ${seed}`);
      const again = repairLines(repaired, duration);
      expect(again.length === repaired.length && again.every((line, i) => line === repaired[i]), `seed ${seed}: settled`).toBe(true);
    }
  });
});
