/**
 * The lyric editor's document and every operation on it. Pure: a document in, a new
 * document out, nothing else touched.
 *
 * Every operation returns lines that satisfy the track rules of contracts/README.md
 * section 1 (lines in order and not overlapping, words in order and not overlapping,
 * line start/end equal to its first/last word). `validateLines` is a port of the
 * contracts' own validator and is what the tests hold every operation to.
 *
 * All times are kept on a millisecond grid (`round3`), so comparisons are exact.
 */
import type { Line, Word } from "@contracts";
import { clampOffset } from "../lyrics/view";

export interface EditorDoc {
  lines: Line[];
  /** The whole-song shift (`lyrics.offsetMs`): positive shows the lyrics later. */
  offsetMs: number;
}

/** The contracts' validator allows this much slack; the editor itself leaves none. */
export const TIME_TOLERANCE = 1e-3;
/** The validator lets a line end this long after the song does. */
export const DURATION_TOLERANCE = 0.05;
/** A word that has to give way to a neighbour keeps at least this long, while there is room. */
export const MIN_WORD_SEC = 0.06;
/** New words typed between two others need this much free time each, or they share a neighbour's. */
const MIN_INSERT_SEC = 0.12;
/** In word-by-word tapping, the words still to come need at least this long each. */
const MIN_TAPPED_WORD_SEC = 0.15;

export const NUDGE_STEP_SEC = 0.05;
export const NUDGE_FINE_SEC = 0.01;

export function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** The usable length of the song: unknown or nonsense durations do not limit anything. */
function songEnd(durationSec: number): number {
  return Number.isFinite(durationSec) && durationSec > 0 ? durationSec : Infinity;
}

// ---------------------------------------------------------------------------- words and lines

export function tokenize(text: string): string[] {
  return text.trim().split(/\s+/u).filter(Boolean);
}

/**
 * How much of a line's time a word gets when the time is shared out: longer words are
 * sung longer, but even "I" takes a beat.
 */
export function wordWeight(text: string): number {
  const letters = text.replace(/[^\p{L}\p{N}]/gu, "").length;
  return 1 + Math.max(1, letters) / 3;
}

/** A guess at how long a run of words takes to sing, for lines that have no timing yet. */
export function estimateDuration(texts: readonly string[]): number {
  const weight = texts.reduce((sum, text) => sum + wordWeight(text), 0);
  return clamp(round3(0.4 + 0.22 * weight), 0.8, 12);
}

/** Share `[start, end]` out between words, back to back, in proportion to their weight. */
export function spreadWords(texts: readonly string[], start: number, end: number, confidence: number | null = null): Word[] {
  const total = texts.reduce((sum, text) => sum + wordWeight(text), 0);
  const from = round3(start);
  const to = Math.max(from, round3(end));
  const span = to - from;
  let passed = 0;
  let cursor = from;
  return texts.map((text, i) => {
    passed += wordWeight(text);
    const wordEnd = i === texts.length - 1 ? to : round3(from + (span * passed) / total);
    const word: Word = { text, start: cursor, end: Math.max(cursor, wordEnd), confidence };
    cursor = word.end;
    return word;
  });
}

/** A line whose text is its words. Used whenever the words themselves changed. */
export function makeLine(id: string, words: Word[]): Line {
  return { id, start: words[0].start, end: words[words.length - 1].end, text: words.map((w) => w.text).join(" "), words };
}

/** The same line with new timings: id and text stay. */
function withWords(line: Line, words: Word[]): Line {
  return { ...line, start: words[0].start, end: words[words.length - 1].end, words };
}

/** A fresh id that no line uses: `l<n>`, continuing the pipeline's numbering. */
export function newLineId(lines: readonly Line[]): string {
  const used = new Set(lines.map((line) => line.id));
  let highest = lines.length;
  for (const id of used) {
    const match = /^l(\d+)$/.exec(id);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  let n = highest + 1;
  while (used.has(`l${n}`)) n += 1;
  return `l${n}`;
}

export function lineIndexById(lines: readonly Line[], id: string | null): number {
  return id === null ? -1 : lines.findIndex((line) => line.id === id);
}

function sameWord(a: Word, b: Word): boolean {
  return a.text === b.text && a.start === b.start && a.end === b.end && a.confidence === b.confidence;
}

function sameLine(a: Line, b: Line): boolean {
  if (a === b) return true;
  if (a.id !== b.id || a.text !== b.text || a.start !== b.start || a.end !== b.end || a.words.length !== b.words.length) return false;
  return a.words.every((word, i) => sameWord(word, b.words[i]));
}

/** True when two documents would be saved as the same thing. */
export function docsEqual(a: EditorDoc, b: EditorDoc): boolean {
  if (a === b) return true;
  if (a.offsetMs !== b.offsetMs || a.lines.length !== b.lines.length) return false;
  return a.lines.every((line, i) => sameLine(line, b.lines[i]));
}

/** The text of the whole song, one line per line: what "time it automatically" sends. */
export function lyricsText(lines: readonly Line[]): string {
  return lines.map((line) => line.text).join("\n");
}

// ---------------------------------------------------------------------------- the track rules

/**
 * The lyric rules of `karaoke_contracts.validate` (`_check_lyrics`), in the same order.
 * Returns the problems found; an empty list means the lines can be saved.
 * `tolerance` is the slack allowed between neighbouring times (the server's is 1 ms).
 */
export function validateLines(lines: readonly Line[], durationSec: number, tolerance: number = TIME_TOLERANCE): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let previousLineEnd = 0;
  lines.forEach((line, li) => {
    const where = `lyrics.lines[${li}]`;
    if (seen.has(line.id)) out.push(`${where}: duplicate id '${line.id}'`);
    seen.add(line.id);
    if (line.words.length === 0) {
      out.push(`${where}: has no words`);
      return;
    }
    const numbers = [line.start, line.end, ...line.words.flatMap((w) => [w.start, w.end])];
    if (numbers.some((n) => !Number.isFinite(n) || n < 0)) out.push(`${where}: has a time that is not a number from zero up`);
    if (Math.abs(line.start - line.words[0].start) > tolerance) out.push(`${where}: start must equal its first word's start`);
    if (Math.abs(line.end - line.words[line.words.length - 1].end) > tolerance) out.push(`${where}: end must equal its last word's end`);
    if (line.start + tolerance < previousLineEnd) out.push(`${where}: starts before the previous line ends`);
    previousLineEnd = line.end;
    if (line.end > songEnd(durationSec) + (tolerance > 0 ? DURATION_TOLERANCE : 0)) out.push(`${where}: ends after the track does`);
    let previousWordEnd = line.start;
    line.words.forEach((word, wi) => {
      if (word.end < word.start) out.push(`${where}.words[${wi}]: end is before start`);
      if (word.start + tolerance < previousWordEnd) out.push(`${where}.words[${wi}]: overlaps the previous word`);
      previousWordEnd = word.end;
      if (!word.text.trim()) out.push(`${where}.words[${wi}]: empty text`);
      if (word.confidence !== null && !(word.confidence >= 0 && word.confidence <= 1)) out.push(`${where}.words[${wi}]: confidence out of range`);
    });
  });
  return out;
}

/**
 * Make any list of lines satisfy the track rules, changing as little as possible:
 * empty words and lines go, ids become unique, times land on the millisecond grid inside
 * the song, a line that starts before the one above has finished is moved (whole) to
 * just after it, and whatever still overlaps is pulled forward. Lines that are already
 * fine come back as the same objects.
 */
export function repairLines(lines: readonly Line[], durationSec: number): Line[] {
  const limit = songEnd(durationSec);
  const fix = (t: number) => round3(clamp(Number.isFinite(t) ? t : 0, 0, limit));
  const used = new Set<string>();
  const out: Line[] = [];
  let cursor = 0;
  for (const line of lines) {
    let words: Word[] = line.words
      .filter((word) => typeof word.text === "string" && word.text.trim() !== "")
      .map((word) => ({
        text: word.text.trim(),
        start: fix(word.start),
        end: fix(word.end),
        confidence: typeof word.confidence === "number" && Number.isFinite(word.confidence) ? clamp(word.confidence, 0, 1) : null,
      }));
    if (words.length === 0) continue;
    if (words[0].start < cursor) {
      const delta = cursor - words[0].start;
      words = words.map((word) => ({ ...word, start: fix(word.start + delta), end: fix(word.end + delta) }));
    }
    let at = cursor;
    for (const word of words) {
      if (word.start < at) word.start = at;
      if (word.end < word.start) word.end = word.start;
      at = word.end;
    }
    cursor = at;

    let id = typeof line.id === "string" && line.id !== "" && !used.has(line.id) ? line.id : "";
    if (id === "") {
      let n = out.length + 1;
      while (used.has(`l${n}`) || lines.some((other) => other.id === `l${n}`)) n += 1;
      id = `l${n}`;
    }
    used.add(id);
    const text = typeof line.text === "string" && line.text.trim() !== "" ? line.text : words.map((w) => w.text).join(" ");
    const repaired: Line = { id, start: words[0].start, end: words[words.length - 1].end, text, words };
    out.push(sameLine(repaired, line) ? line : repaired);
  }
  return out;
}

// ---------------------------------------------------------------------------- making room

/** Squeeze or stretch a line into `[newStart, newEnd]`, keeping the shape of its words. */
function mapLine(line: Line, newStart: number, newEnd: number): Line {
  const from = round3(newStart);
  const to = Math.max(from, round3(newEnd));
  const span = line.end - line.start;
  if (span <= 0) {
    const spread = spreadWords(line.words.map((w) => w.text), from, to);
    return withWords(line, spread.map((word, i) => ({ ...word, confidence: line.words[i].confidence })));
  }
  const scale = (to - from) / span;
  const at = (t: number) => clamp(round3(from + (t - line.start) * scale), from, to);
  const words = line.words.map((word) => ({ ...word, start: at(word.start), end: at(word.end) }));
  words[0].start = from;
  words[words.length - 1].end = to;
  return withWords(line, words);
}

/**
 * End a line at `limit` by shortening its last word (and the ones before it only once a
 * word is down to `MIN_WORD_SEC`). The caller makes sure the line has room for that.
 */
function squeezeEnd(line: Line, limit: number): Line {
  const words = line.words.map((word) => ({ ...word }));
  let cap = limit;
  for (let k = words.length - 1; k >= 0; k--) {
    const word = words[k];
    if (word.end <= cap) break;
    word.end = cap;
    const floor = round3(line.start + k * MIN_WORD_SEC);
    if (word.start > round3(word.end - MIN_WORD_SEC)) word.start = Math.max(floor, round3(word.end - MIN_WORD_SEC));
    cap = word.start;
  }
  return withWords(line, words);
}

/** The mirror image of `squeezeEnd`: start a line at `limit` by shortening its first word. */
function squeezeStart(line: Line, limit: number): Line {
  const words = line.words.map((word) => ({ ...word }));
  const last = words.length - 1;
  let floor = limit;
  for (let k = 0; k <= last; k++) {
    const word = words[k];
    if (word.start >= floor) break;
    word.start = floor;
    const cap = round3(line.end - (last - k) * MIN_WORD_SEC);
    if (word.end < round3(word.start + MIN_WORD_SEC)) word.end = Math.min(cap, round3(word.start + MIN_WORD_SEC));
    floor = word.end;
  }
  return withWords(line, words);
}

/**
 * The line at `index` has just been placed and stays exactly where it is; its neighbours
 * give way. A neighbour that still has room is trimmed at the touching end; one that has
 * not is moved out of the way whole, and so on outwards. `lines` is changed in place.
 */
function makeRoom(lines: Line[], index: number, durationSec: number): void {
  const songLimit = songEnd(durationSec);
  let limit = lines[index].start;
  for (let j = index - 1; j >= 0; j--) {
    const line = lines[j];
    if (line.end <= limit) break;
    if (round3(line.start + line.words.length * MIN_WORD_SEC) <= limit) {
      lines[j] = squeezeEnd(line, limit);
    } else {
      lines[j] = mapLine(line, Math.max(0, limit - (line.end - line.start)), limit);
    }
    limit = lines[j].start;
  }
  limit = lines[index].end;
  for (let j = index + 1; j < lines.length; j++) {
    const line = lines[j];
    if (line.start >= limit) break;
    if (round3(limit + line.words.length * MIN_WORD_SEC) <= line.end) {
      lines[j] = squeezeStart(line, limit);
    } else {
      lines[j] = mapLine(line, limit, Math.min(songLimit, limit + (line.end - line.start)));
    }
    limit = lines[j].end;
  }
}

function replaced(doc: EditorDoc, lines: Line[]): EditorDoc {
  return { ...doc, lines };
}

// ---------------------------------------------------------------------------- text

/** What makes two spellings "the same word" for keeping its timing: letters and digits, any case. */
function wordKey(text: string): string {
  const key = text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  return key === "" ? text : key;
}

/**
 * New words for a line whose text was edited. Words that are still there keep their
 * timing (found by longest common subsequence, ignoring case and punctuation). A run of
 * changed words takes the time of the words it replaces, one for one when the count is
 * the same; words typed into a gap share that gap; and where there is no gap they share
 * the time of the word next to them.
 */
function retimeWords(old: readonly Word[], tokens: readonly string[], lineStart: number, lineEnd: number): Word[] {
  const n = old.length;
  const m = tokens.length;
  const keysOld = old.map((word) => wordKey(word.text));
  const keysNew = tokens.map(wordKey);
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = keysOld[i] === keysNew[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }

  const out: Word[] = [];
  let runOld: Word[] = [];
  let runNew: string[] = [];
  /** Place the pending run. Returns words that found no room and must share the coming anchor's time. */
  const flush = (anchor: Word | null): string[] => {
    const gone = runOld;
    const fresh = runNew;
    runOld = [];
    runNew = [];
    if (fresh.length === 0) return [];
    const before = out.length > 0 ? out[out.length - 1] : null;
    if (gone.length === fresh.length) {
      fresh.forEach((text, k) => out.push({ ...gone[k], text }));
      return [];
    }
    if (gone.length > 0) {
      out.push(...spreadWords(fresh, gone[0].start, gone[gone.length - 1].end));
      return [];
    }
    const from = before ? before.end : lineStart;
    const to = anchor ? anchor.start : lineEnd;
    if (to - from >= fresh.length * MIN_INSERT_SEC || (!before && !anchor)) {
      out.push(...spreadWords(fresh, from, to));
      return [];
    }
    if (before) {
      out.pop();
      out.push(...spreadWords([before.text, ...fresh], before.start, Math.max(to, before.end)));
      return [];
    }
    return fresh;
  };

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (keysOld[i] === keysNew[j]) {
      const carried = flush(old[i]);
      if (carried.length > 0) {
        const from = out.length > 0 ? out[out.length - 1].end : Math.min(lineStart, old[i].start);
        out.push(...spreadWords([...carried, tokens[j]], Math.min(from, old[i].start), old[i].end));
      } else {
        out.push({ ...old[i], text: tokens[j] });
      }
      i += 1;
      j += 1;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      runOld.push(old[i++]);
    } else {
      runNew.push(tokens[j++]);
    }
  }
  while (i < n) runOld.push(old[i++]);
  while (j < m) runNew.push(tokens[j++]);
  const left = flush(null);
  if (left.length > 0) out.push(...spreadWords(left, lineStart, lineEnd));
  return out;
}

/**
 * Change the words of a line. Unchanged words keep their timing; changed ones are spread
 * over the time the line already had. Empty text leaves the line as it is (deleting a line
 * is its own operation).
 */
export function setLineText(doc: EditorDoc, index: number, text: string): EditorDoc {
  const line = doc.lines[index];
  if (!line) return doc;
  const tokens = tokenize(text);
  if (tokens.length === 0) return doc;
  const joined = tokens.join(" ");
  const unchanged = tokens.length === line.words.length && tokens.every((token, i) => token === line.words[i].text);
  if (unchanged && line.text === joined) return doc;
  const words = unchanged ? line.words : retimeWords(line.words, tokens, line.start, line.end);
  const lines = doc.lines.slice();
  lines[index] = makeLine(line.id, words);
  return replaced(doc, lines);
}

/**
 * Split a line in two at the caret. `text` is what the line's field holds right now
 * (which may have unsaved typing in it) and `caret` an index into it. A caret in the
 * middle of a word cuts that word. With nothing on one side this is just a text change.
 */
export function splitLine(doc: EditorDoc, index: number, text: string, caret: number): EditorDoc {
  if (!doc.lines[index]) return doc;
  const at = clamp(Math.round(caret), 0, text.length);
  const left = tokenize(text.slice(0, at));
  const right = tokenize(text.slice(at));
  const whole = setLineText(doc, index, [...left, ...right].join(" "));
  if (left.length === 0 || right.length === 0) return whole;
  const line = whole.lines[index];
  const lines = whole.lines.slice();
  const second = makeLine(newLineId(lines), line.words.slice(left.length));
  lines.splice(index, 1, makeLine(line.id, line.words.slice(0, left.length)), second);
  return replaced(whole, lines);
}

/** Join a line with the one after it. The joined line keeps the first one's id. */
export function joinLines(doc: EditorDoc, index: number): EditorDoc {
  const first = doc.lines[index];
  const second = doc.lines[index + 1];
  if (!first || !second) return doc;
  const lines = doc.lines.slice();
  lines.splice(index, 2, makeLine(first.id, [...first.words, ...second.words]));
  return replaced(doc, lines);
}

export function deleteLine(doc: EditorDoc, index: number): EditorDoc {
  if (!doc.lines[index]) return doc;
  return replaced(doc, doc.lines.filter((_, i) => i !== index));
}

/**
 * Add a line after `afterIndex` (-1 puts it first). It goes into the silence there when
 * there is one; otherwise the following lines move up to make room. Its words carry
 * confidence 0: the timing is a placeholder until somebody taps or nudges it.
 */
export function insertLine(doc: EditorDoc, afterIndex: number, text: string, durationSec: number): EditorDoc {
  const tokens = tokenize(text);
  if (tokens.length === 0) return doc;
  const limit = songEnd(durationSec);
  const at = clamp(Math.round(afterIndex), -1, doc.lines.length - 1) + 1;
  const previousEnd = at > 0 ? doc.lines[at - 1].end : 0;
  const nextStart = at < doc.lines.length ? doc.lines[at].start : limit;
  const wanted = estimateDuration(tokens);
  const gap = nextStart - previousEnd;
  let start: number;
  let end: number;
  if (gap >= 0.3) {
    const lead = Math.min(0.15, gap * 0.1);
    start = previousEnd + lead;
    end = Math.min(nextStart - lead, start + wanted);
  } else {
    start = previousEnd;
    end = Math.min(limit, start + wanted);
  }
  const lines = doc.lines.slice();
  lines.splice(at, 0, makeLine(newLineId(doc.lines), spreadWords(tokens, start, Math.max(start, end), 0)));
  makeRoom(lines, at, durationSec);
  return replaced(doc, lines);
}

/**
 * Lines for pasted text on a song that has none. The timing is a placeholder: the lines
 * are laid out evenly across the song, in order, waiting to be tapped or timed
 * automatically. Every word carries confidence 0 to say so.
 */
export function linesFromText(text: string, durationSec: number): Line[] {
  const rows = text.split(/\r?\n/).map(tokenize).filter((tokens) => tokens.length > 0);
  if (rows.length === 0) return [];
  const limit = songEnd(durationSec);
  const slot = Number.isFinite(limit) ? limit / rows.length : 4;
  return rows.map((tokens, i) => {
    const start = slot * i + Math.min(0.5, slot * 0.1);
    const length = Math.min(estimateDuration(tokens), slot * 0.8);
    return makeLine(`l${i + 1}`, spreadWords(tokens, start, start + length, 0));
  });
}

/**
 * Replace the whole text. With the same number of lines as before, each line keeps its
 * place in the song and only its words change; otherwise the lines start over with
 * placeholder timing.
 */
export function replaceText(doc: EditorDoc, text: string, durationSec: number): EditorDoc {
  const rows = text.split(/\r?\n/).map(tokenize).filter((tokens) => tokens.length > 0);
  if (rows.length === 0) return doc;
  if (rows.length !== doc.lines.length) return replaced(doc, linesFromText(text, durationSec));
  return rows.reduce((current, tokens, i) => setLineText(current, i, tokens.join(" ")), doc);
}

// ---------------------------------------------------------------------------- timing

export function setOffset(doc: EditorDoc, offsetMs: number): EditorDoc {
  const next = clampOffset(offsetMs);
  return next === doc.offsetMs ? doc : { ...doc, offsetMs: next };
}

/** True when a line's timing is a placeholder (pasted or added by hand, never timed). */
export function isPlaceholder(line: Line): boolean {
  return line.words.every((word) => word.confidence === 0);
}

/** How long a line lasts when only its start is known: what it had, if that is believable. */
export function naturalDuration(line: Line): number {
  const n = line.words.length;
  const had = line.end - line.start;
  if (isPlaceholder(line) || had < 0.15 * n || had > 2.5 * n + 3) return estimateDuration(line.words.map((w) => w.text));
  return had;
}

/** Limit a requested move to what the neighbours allow, never reversing its direction. */
function limitDelta(delta: number, earliestStart: number, start: number, latestEnd: number, end: number): number {
  if (delta < 0) return round3(Math.min(0, Math.max(delta, earliestStart - start)));
  return round3(Math.max(0, Math.min(delta, latestEnd - end)));
}

/**
 * Move a whole line earlier (negative) or later. The neighbouring line gives way by
 * shortening its nearest word; the move stops where that neighbour has nothing left to give.
 * The moved words lose their machine confidence: a person has placed them now.
 */
export function nudgeLine(doc: EditorDoc, index: number, deltaSec: number, durationSec: number): EditorDoc {
  const line = doc.lines[index];
  if (!line || !Number.isFinite(deltaSec)) return doc;
  const before = doc.lines[index - 1];
  const after = doc.lines[index + 1];
  const earliest = before ? Math.min(line.start, round3(before.start + before.words.length * MIN_WORD_SEC)) : 0;
  const latest = after ? Math.max(line.end, round3(after.end - after.words.length * MIN_WORD_SEC)) : Math.max(line.end, songEnd(durationSec));
  const delta = limitDelta(deltaSec, earliest, line.start, latest, line.end);
  if (delta === 0) return doc;
  const lines = doc.lines.slice();
  const moved = mapLine(line, line.start + delta, line.end + delta);
  lines[index] = withWords(moved, moved.words.map((word) => ({ ...word, confidence: null })));
  makeRoom(lines, index, durationSec);
  return replaced(doc, lines);
}

/**
 * Move one word earlier or later inside its line. The words next to it give way; the move
 * stops where they have nothing left to give. The first and last word take the line's edge
 * with them.
 */
export function nudgeWord(doc: EditorDoc, index: number, wordIndex: number, deltaSec: number, durationSec: number): EditorDoc {
  const line = doc.lines[index];
  if (!line || !Number.isFinite(deltaSec)) return doc;
  const words = line.words.map((word) => ({ ...word }));
  const word = words[wordIndex];
  if (!word) return doc;
  const last = words.length - 1;
  const before = doc.lines[index - 1];
  const after = doc.lines[index + 1];
  let earliest: number;
  if (wordIndex > 0) earliest = round3(words[wordIndex - 1].start + MIN_WORD_SEC);
  else earliest = before ? round3(before.start + before.words.length * MIN_WORD_SEC) : 0;
  let latest: number;
  if (wordIndex < last) latest = round3(words[wordIndex + 1].end - MIN_WORD_SEC);
  else latest = after ? round3(after.end - after.words.length * MIN_WORD_SEC) : songEnd(durationSec);
  const delta = limitDelta(deltaSec, Math.min(word.start, earliest), word.start, Math.max(word.end, latest), word.end);
  if (delta === 0) return doc;
  word.start = round3(word.start + delta);
  word.end = round3(word.end + delta);
  word.confidence = 1;
  if (wordIndex > 0 && words[wordIndex - 1].end > word.start) words[wordIndex - 1].end = word.start;
  if (wordIndex < last && words[wordIndex + 1].start < word.end) words[wordIndex + 1].start = word.end;
  const lines = doc.lines.slice();
  lines[index] = withWords(line, words);
  makeRoom(lines, index, durationSec);
  return replaced(doc, lines);
}

// ---------------------------------------------------------------------------- tap along

/**
 * Tap-along by line: the line at `index` starts at `tSec`. It keeps the length it had
 * (or a guess, for a line with placeholder timing) and its words are shared out over it.
 * Whatever is in the way gives way: the line before ends here at the latest.
 */
export function tapLineStart(doc: EditorDoc, index: number, tSec: number, durationSec: number): EditorDoc {
  const line = doc.lines[index];
  if (!line || !Number.isFinite(tSec)) return doc;
  const limit = songEnd(durationSec);
  const n = line.words.length;
  const start = round3(clamp(tSec, 0, Math.max(0, limit - n * MIN_WORD_SEC)));
  const end = round3(Math.min(limit, start + naturalDuration(line)));
  const lines = doc.lines.slice();
  lines[index] = withWords(line, spreadWords(line.words.map((w) => w.text), start, end));
  makeRoom(lines, index, durationSec);
  return replaced(doc, lines);
}

/** Tap-along by line, key held down and released: the line at `index` ends at `tSec`. */
export function tapLineEnd(doc: EditorDoc, index: number, tSec: number, durationSec: number): EditorDoc {
  const line = doc.lines[index];
  if (!line || !Number.isFinite(tSec)) return doc;
  const limit = songEnd(durationSec);
  const earliest = round3(line.start + line.words.length * MIN_WORD_SEC);
  const end = round3(Math.max(line.start, Math.min(limit, Math.max(tSec, earliest))));
  if (end === line.end) return doc;
  const lines = doc.lines.slice();
  lines[index] = withWords(line, spreadWords(line.words.map((w) => w.text), line.start, end));
  makeRoom(lines, index, durationSec);
  return replaced(doc, lines);
}

/**
 * Tap-along by word: word `wordIndex` of the line at `index` starts at `tSec`. The first
 * word places the line (as `tapLineStart`). Each later tap ends the word before it there
 * (unless `keepPreviousEnd`: its end was set by releasing the key) and shares the rest of
 * the line out among the words still to come. Tapped words get confidence 1.
 */
export function tapWordStart(
  doc: EditorDoc,
  index: number,
  wordIndex: number,
  tSec: number,
  durationSec: number,
  options: { keepPreviousEnd?: boolean } = {},
): EditorDoc {
  const line = doc.lines[index];
  if (!line || !Number.isFinite(tSec) || wordIndex < 0 || wordIndex >= line.words.length) return doc;
  const limit = songEnd(durationSec);
  const texts = line.words.map((w) => w.text);
  const n = texts.length;
  let words: Word[];
  if (wordIndex === 0) {
    const start = round3(clamp(tSec, 0, Math.max(0, limit - n * MIN_WORD_SEC)));
    words = spreadWords(texts, start, Math.min(limit, start + naturalDuration(line)));
  } else {
    const done = line.words.slice(0, wordIndex).map((word) => ({ ...word }));
    const previous = done[wordIndex - 1];
    const room = Math.max(previous.start, limit - (n - wordIndex) * MIN_WORD_SEC);
    const start = round3(Math.min(limit, Math.max(Math.min(tSec, room), previous.start + MIN_WORD_SEC)));
    if (!options.keepPreviousEnd || previous.end > start) previous.end = start;
    const rest = texts.slice(wordIndex);
    let end = line.end;
    if (end < start + rest.length * MIN_TAPPED_WORD_SEC) end = Math.min(limit, start + estimateDuration(rest));
    words = [...done, ...spreadWords(rest, start, Math.max(start, end))];
  }
  words[wordIndex].confidence = 1;
  const lines = doc.lines.slice();
  lines[index] = withWords(line, words);
  makeRoom(lines, index, durationSec);
  return replaced(doc, lines);
}

/** Tap-along by word, key held down and released: that word ends at `tSec`. */
export function tapWordEnd(doc: EditorDoc, index: number, wordIndex: number, tSec: number, durationSec: number): EditorDoc {
  const line = doc.lines[index];
  if (!line || !Number.isFinite(tSec) || wordIndex < 0 || wordIndex >= line.words.length) return doc;
  const limit = songEnd(durationSec);
  const words = line.words.map((word) => ({ ...word }));
  const word = words[wordIndex];
  const end = round3(Math.max(word.start, Math.min(limit, Math.max(tSec, word.start + MIN_WORD_SEC))));
  if (end === word.end) return doc;
  word.end = end;
  const rest = words.slice(wordIndex + 1);
  if (rest.length > 0 && rest[0].start < end) {
    const lineEnd = Math.max(line.end, Math.min(limit, end + rest.length * MIN_TAPPED_WORD_SEC));
    words.splice(wordIndex + 1, rest.length, ...spreadWords(rest.map((w) => w.text), end, Math.max(end, lineEnd)));
  }
  const lines = doc.lines.slice();
  lines[index] = withWords(line, words);
  makeRoom(lines, index, durationSec);
  return replaced(doc, lines);
}

// ---------------------------------------------------------------------------- how sure was the pipeline

/**
 * How far to trust a timing. Real singing scores low with the automatic timing (about 0.3
 * on average on the first real songs), so this is graded rather than a yes or no.
 * "unknown" is a word with no machine confidence: a person placed it.
 */
export type Sureness = "sure" | "unsure" | "doubtful" | "unknown";

export const SURE_FROM = 0.6;
export const UNSURE_FROM = 0.35;

export function sureness(confidence: number | null): Sureness {
  if (confidence === null) return "unknown";
  if (confidence >= SURE_FROM) return "sure";
  return confidence >= UNSURE_FROM ? "unsure" : "doubtful";
}

/** Mean confidence of the words that have one, or null when none has. */
export function lineConfidence(line: Line): number | null {
  let sum = 0;
  let count = 0;
  for (const word of line.words) {
    if (word.confidence === null) continue;
    sum += word.confidence;
    count += 1;
  }
  return count === 0 ? null : sum / count;
}

export function lineSureness(line: Line): Sureness {
  return sureness(lineConfidence(line));
}

export function summarizeSureness(lines: readonly Line[]): Record<Sureness, number> {
  const out: Record<Sureness, number> = { sure: 0, unsure: 0, doubtful: 0, unknown: 0 };
  for (const line of lines) out[lineSureness(line)] += 1;
  return out;
}

/**
 * The next line (after `from`, wrapping round) that deserves a look: a doubtful one when
 * the song has any, otherwise an unsure one. -1 when every line is fine.
 */
export function nextLineToReview(lines: readonly Line[], from: number, direction: 1 | -1 = 1): number {
  const levels = lines.map(lineSureness);
  const wanted: Sureness | null = levels.includes("doubtful") ? "doubtful" : levels.includes("unsure") ? "unsure" : null;
  if (wanted === null) return -1;
  const n = lines.length;
  for (let step = 1; step <= n; step++) {
    const i = (((from + direction * step) % n) + n) % n;
    if (levels[i] === wanted) return i;
  }
  return -1;
}

// ---------------------------------------------------------------------------- wording

/**
 * Plain words for a `422 VALIDATION_ERROR` from `PUT /lyrics`. The server's own message
 * names a rule and an index (`lyrics.lines[3]: starts before the previous line ends`).
 */
export function explainRejection(message: string): string {
  const match = /lines\[(\d+)\]/.exec(message);
  const line = match ? `Line ${Number(match[1]) + 1}` : "One of the lines";
  let what: string;
  if (/starts before the previous line ends/.test(message)) what = `${line} starts before the line above it has finished.`;
  else if (/overlaps the previous word/.test(message)) what = `Two words in ${line.toLowerCase()} overlap.`;
  else if (/end is before start/.test(message)) what = `A word in ${line.toLowerCase()} ends before it starts.`;
  else if (/ends after the track does/.test(message)) what = `${line} ends after the song does.`;
  else if (/has no words|empty text/.test(message)) what = `${line} has no words in it.`;
  else if (/must equal its (first|last) word/.test(message)) what = `The timing of ${line.toLowerCase()} does not add up.`;
  else if (/duplicate id/.test(message)) what = "Two lines got mixed up.";
  else if (/no lines/.test(message)) what = "There are no lines to save.";
  else what = "The karaoke app did not accept these lyrics.";
  return `${what} Nothing was saved. Move or tap that line again, then save once more.`;
}
