/**
 * The lyric editor's controller side. It holds the working copy of one song's lyrics (in
 * the store, as `editor`), the undo history, and everything that reaches outside:
 * loading and saving over REST, "time it automatically" as a job, listening through the
 * one audio engine (by way of the playback feature, so the phones see what is going on),
 * and tap-along, which reads the heard position at each key press.
 *
 * Every change to text or timing is one of the pure operations in `editor/doc.ts`; this
 * file only decides when to call them. The working copy therefore always satisfies the
 * track rules, and what is sent to the server is repaired and checked once more anyway.
 */
import type { Job, SyncedLine, Track } from "@contracts";
import { ApiFailure } from "../api/rest";
import {
  deleteLine,
  docsEqual,
  explainRejection,
  insertLine,
  joinLines,
  lineIndexById,
  lyricsText,
  nextLineToReview,
  NUDGE_STEP_SEC,
  nudgeLine,
  nudgeWord,
  repairLines,
  replaceText,
  setLineText,
  setOffset,
  splitLine,
  tapLineEnd,
  tapLineStart,
  tapWordEnd,
  tapWordStart,
  validateLines,
  type EditorDoc,
} from "../editor/doc";
import { History } from "../editor/history";
import { describeError, errorSentence, stageLabel } from "../lib/messages";
import { lyricTime, OFFSET_STEP_MS } from "../lyrics/view";
import type { Core } from "./core";
import type { PlaybackFeature } from "./playbackFeature";
import type { QueueFeature } from "./queueFeature";
import type { EditorView, TapMode } from "./state";

/** A key held at least this long marks the end of the line (or word) when it is let go. */
export const TAP_HOLD_MS = 250;
/** "Play from this line" starts this long before it, so the entry can be heard coming. */
const PLAY_LEAD_SEC = 1;
/** Tap-along starts this long before the end of the line above the first one to tap. */
const TAP_LEAD_SEC = 2;
/** A looped line: this much before it, and this much after, each time round. */
const LOOP_LEAD_SEC = 0.8;
const LOOP_TAIL_SEC = 0.35;
const LOOP_TICK_MS = 40;

const EMPTY_DOC: EditorDoc = { lines: [], offsetMs: 0 };

function docOf(track: Track): EditorDoc {
  return { lines: repairLines(track.lyrics.lines, track.durationSec), offsetMs: track.lyrics.offsetMs };
}

interface TapSession {
  id: number;
  /** `performance.now()` of the key press that is still down, or null. */
  heldAt: number | null;
  /** The line (and word) the last tap placed. */
  last: { lineId: string; wordIndex: number | null } | null;
  /** True when the last tap's key was held long enough to set an end. */
  lastReleased: boolean;
}

export class EditorFeature {
  private offs: Array<() => void> = [];
  private history: History<EditorDoc> | null = null;
  /** The lyrics as the server has them (the working copy is "dirty" when it differs). */
  private saved: EditorDoc = EMPTY_DOC;
  /** The server's version that collided with ours, while the person decides. */
  private theirs: Track | null = null;
  /** Bumped on open and close, so answers to old requests are dropped. */
  private session = 0;
  private realignJobId: string | null = null;
  /** The running automatic timing keeps the lines' starts and times only their words. */
  private realignKeptLines = false;
  private tapSession: TapSession | null = null;
  private tapSerial = 0;
  private loopTimer: ReturnType<typeof setInterval> | null = null;
  private focusNonce = 0;

  constructor(
    private readonly core: Core,
    private readonly playback: PlaybackFeature,
    private readonly queue: QueueFeature,
  ) {}

  start(): void {
    const { hub } = this.core;
    this.offs.push(
      hub.on("tracks.changed", (change) => {
        const view = this.view;
        if (!view || change.trackId !== view.trackId) return;
        if (change.reason === "deleted") {
          this.close({ force: true });
          this.core.notify("warn", "The song you were editing was deleted from the library.", { key: "editor-deleted" });
        } else if (change.reason === "updated") {
          void this.checkForRemoteChange();
        }
      }),
      hub.on("job.updated", ({ job }) => this.onJob(job)),
      hub.on("job.completed", ({ job }) => this.onJob(job)),
      hub.on("job.failed", ({ job }) => this.onJob(job)),
      hub.on("job.progress", (progress) => {
        const view = this.view;
        if (!view?.realign || progress.jobId !== this.realignJobId) return;
        this.setView({ realign: { ...view.realign, label: stageLabel(progress.stage), progress: progress.overall } });
      }),
      // After a lost connection: find out what became of a job whose messages were missed.
      hub.on("hello", () => void this.catchUpOnJob()),
    );
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) off();
    this.stopLoop();
    this.tapSession = null;
  }

  get view(): EditorView | null {
    return this.core.store.get().editor;
  }

  /** True when the song being edited is loaded in the audio engine. */
  get audioReady(): boolean {
    const view = this.view;
    const playback = this.playback.view;
    return !!view && playback.trackId === view.trackId && (playback.status === "playing" || playback.status === "paused" || playback.status === "ended");
  }

  /** True while nothing may be changed: loading, saving, or being timed by the server. */
  private get locked(): boolean {
    const view = this.view;
    return !view || view.phase !== "ready" || view.saving || view.realign !== null;
  }

  // ------------------------------------------------------------------ opening and closing

  /** Open the editor on a song. Does nothing when an editor is already open. */
  async open(trackId: string): Promise<void> {
    if (this.view) return;
    const { store, api } = this.core;
    const session = ++this.session;
    const known = store.get().tracks?.find((t) => t.id === trackId);
    const onStage = this.playback.view.trackId === trackId ? this.playback.view.track : null;
    this.history = null;
    this.saved = EMPTY_DOC;
    this.theirs = null;
    this.realignJobId = null;
    store.set({
      editor: {
        trackId,
        title: known?.title ?? onStage?.title ?? "",
        artist: known?.artist ?? onStage?.artist ?? null,
        language: known?.language ?? onStage?.language ?? null,
        durationSec: known?.durationSec ?? onStage?.durationSec ?? 0,
        phase: "loading",
        loadError: null,
        serverStatus: known?.lyricsStatus ?? onStage?.lyrics.status ?? "none",
        baseRevision: 0,
        doc: EMPTY_DOC,
        dirty: false,
        canUndo: false,
        canRedo: false,
        selectedLineId: null,
        selectedWord: null,
        saving: false,
        error: null,
        conflict: null,
        realign: null,
        tap: null,
        loopLineId: null,
        ownsStage: false,
        focus: null,
      },
    });
    // A song that plays to its end under the editor must not be replaced by the next in the queue.
    this.queue.holdAutoAdvance(true);
    if (this.playback.view.trackId === trackId && this.playback.view.status === "playing") this.playback.pause();
    // A timing nudge made on the stage may still be on its way to the server: let it land,
    // or our own save would be based on a revision that is about to be replaced.
    await this.playback.settleOffset();
    if (session !== this.session) return;

    let track: Track;
    try {
      track = await api.getTrack(trackId);
    } catch (error) {
      if (session === this.session) this.setView({ phase: "failed", loadError: errorSentence(error) });
      return;
    }
    if (session !== this.session) return;

    const doc = docOf(track);
    this.saved = doc;
    this.history = new History(doc);
    this.setView({
      title: track.title,
      artist: track.artist,
      language: track.language,
      durationSec: track.durationSec,
      phase: "ready",
      serverStatus: track.lyrics.status,
      baseRevision: track.lyrics.revision,
      doc,
      selectedLineId: doc.lines[0]?.id ?? null,
    });
    // With nothing on the karaoke screen the song can go there straight away, to listen while
    // editing. When another song is on it, the person decides (see `loadAudio`).
    if (this.playback.view.trackId === null) await this.loadAudio();
  }

  /** Try the failed load again. */
  async retryOpen(): Promise<void> {
    const view = this.view;
    if (!view || view.phase !== "failed") return;
    this.session += 1;
    this.core.store.set({ editor: null });
    await this.open(view.trackId);
  }

  /** Put the song on the karaoke screen (paused) so it can be heard. Replaces whatever is there. */
  async loadAudio(): Promise<void> {
    const view = this.view;
    if (!view || this.playback.view.trackId === view.trackId) return;
    this.setView({ ownsStage: true });
    this.queue.cancelUpNext();
    await this.playback.loadTrack(view.trackId, { autoplay: false });
  }

  /**
   * Close the editor. Returns false, and stays open, when there are unsaved changes and
   * `force` was not given: the screen then asks what to do with them.
   */
  close(options: { force?: boolean } = {}): boolean {
    const view = this.view;
    if (!view) return true;
    if (view.dirty && !options.force) return false;
    this.session += 1;
    this.tapSession = null;
    this.stopLoop();
    if (this.playback.view.trackId === view.trackId) {
      if (view.ownsStage) this.playback.stop();
      else this.playback.pause();
    }
    this.queue.holdAutoAdvance(false);
    this.history = null;
    this.saved = EMPTY_DOC;
    this.theirs = null;
    this.realignJobId = null;
    this.core.store.set({ editor: null });
    return true;
  }

  // ------------------------------------------------------------------ selection

  select(lineId: string | null, wordIndex: number | null = null): void {
    const view = this.view;
    if (!view || (view.selectedLineId === lineId && view.selectedWord === wordIndex)) return;
    this.setView({ selectedLineId: lineId, selectedWord: lineId === null ? null : wordIndex });
  }

  /** Select the line above (-1) or below (+1) the selected one. */
  selectRelative(step: number): void {
    const view = this.view;
    if (!view || view.doc.lines.length === 0) return;
    const lines = view.doc.lines;
    const current = lineIndexById(lines, view.selectedLineId);
    const next = current === -1 ? (step > 0 ? 0 : lines.length - 1) : Math.min(lines.length - 1, Math.max(0, current + step));
    this.select(lines[next].id);
  }

  /** Move the word selection inside the selected line; stepping off either end selects the whole line again. */
  selectWordRelative(step: number): void {
    const view = this.view;
    if (!view) return;
    const line = view.doc.lines[lineIndexById(view.doc.lines, view.selectedLineId)];
    if (!line) return;
    const count = line.words.length;
    const next = view.selectedWord === null ? (step > 0 ? 0 : count - 1) : view.selectedWord + step;
    this.select(line.id, next < 0 || next >= count ? null : next);
  }

  /** Jump to the next line the automatic timing was least sure about. Returns false when there is none. */
  selectNextToReview(direction: 1 | -1 = 1): boolean {
    const view = this.view;
    if (!view) return false;
    const lines = view.doc.lines;
    const index = nextLineToReview(lines, lineIndexById(lines, view.selectedLineId), direction);
    if (index === -1) return false;
    this.select(lines[index].id);
    return true;
  }

  /** Ask the screen to put the keyboard into a line's text field. */
  focusLine(lineId: string, caret: number | null = null): void {
    this.setView({ selectedLineId: lineId, selectedWord: null, focus: { lineId, caret, nonce: ++this.focusNonce } });
  }

  /** Move the keyboard to the text field of the line above (-1) or below (+1). */
  focusRelative(lineId: string, step: number, caret: number | null = null): void {
    const view = this.view;
    if (!view) return;
    const index = lineIndexById(view.doc.lines, lineId);
    const target = index === -1 ? undefined : view.doc.lines[index + step];
    if (target) this.focusLine(target.id, caret);
  }

  // ------------------------------------------------------------------ text

  setLineText(lineId: string, text: string): void {
    this.change((doc, index) => setLineText(doc, index, text), lineId);
  }

  /** Split a line at the caret of its text field (`text` is what the field holds). */
  splitLine(lineId: string, text: string, caret: number): void {
    const before = this.history?.present;
    if (!before || !this.change((doc, index) => splitLine(doc, index, text, caret), lineId)) return;
    const after = this.history!.present;
    if (after.lines.length > before.lines.length) {
      const second = after.lines[lineIndexById(after.lines, lineId) + 1];
      if (second) this.focusLine(second.id, 0);
    }
  }

  /** Join a line with the one below it. `text` is what the line's field holds, if it has unsaved typing. */
  joinWithNext(lineId: string, text?: string): void {
    let caret = 0;
    const done = this.change((doc, index) => {
      if (index + 1 >= doc.lines.length) return doc;
      const typed = text === undefined ? doc : setLineText(doc, index, text);
      caret = typed.lines[index].text.length;
      return joinLines(typed, index);
    }, lineId);
    if (done) this.focusLine(lineId, caret);
  }

  /** Join a line onto the end of the one above it. */
  joinWithPrevious(lineId: string, text?: string): void {
    let target: string | null = null;
    let caret = 0;
    const done = this.change((doc, index) => {
      if (index <= 0) return doc;
      const typed = text === undefined ? doc : setLineText(doc, index, text);
      target = typed.lines[index - 1].id;
      caret = typed.lines[index - 1].text.length + 1;
      return joinLines(typed, index - 1);
    }, lineId);
    if (done && target) this.focusLine(target, caret);
  }

  deleteLine(lineId: string): void {
    const view = this.view;
    if (!view) return;
    const index = lineIndexById(view.doc.lines, lineId);
    const neighbour = view.doc.lines[index + 1] ?? view.doc.lines[index - 1] ?? null;
    if (this.change((doc, at) => deleteLine(doc, at), lineId)) this.select(neighbour?.id ?? null);
  }

  /** Add a line after `afterLineId` (null puts it first). Returns the new line's id, or null. */
  insertLineAfter(afterLineId: string | null, text: string): string | null {
    const view = this.view;
    const history = this.history;
    if (!view || !history || this.locked) return null;
    const before = history.present;
    const afterIndex = afterLineId === null ? -1 : lineIndexById(before.lines, afterLineId);
    const next = insertLine(before, afterIndex, text, view.durationSec);
    if (!this.commit(next)) return null;
    const added = next.lines[afterIndex + 1];
    if (added) this.select(added.id);
    return added?.id ?? null;
  }

  /** Replace the whole text with pasted lyrics (same number of lines keeps each line's timing). */
  replaceAllText(text: string): boolean {
    const view = this.view;
    const history = this.history;
    if (!view || !history || this.locked) return false;
    const next = replaceText(history.present, text, view.durationSec);
    if (!this.commit(next)) return false;
    this.select(next.lines[0]?.id ?? null);
    return true;
  }

  // ------------------------------------------------------------------ timing

  /** Move the selected line, or the selected word, earlier (negative) or later. */
  nudge(deltaSec: number = NUDGE_STEP_SEC): void {
    const view = this.view;
    if (!view || !view.selectedLineId) return;
    const word = view.selectedWord;
    const key = `nudge:${view.selectedLineId}:${word ?? "line"}`;
    this.change(
      (doc, index) => (word === null ? nudgeLine(doc, index, deltaSec, view.durationSec) : nudgeWord(doc, index, word, deltaSec, view.durationSec)),
      view.selectedLineId,
      key,
    );
  }

  /** Shift the whole song's lyrics: positive is later. The same setting the stage's nudge control changes. */
  nudgeOffset(deltaMs: number = OFFSET_STEP_MS): void {
    const history = this.history;
    if (!history || this.locked) return;
    this.commit(setOffset(history.present, history.present.offsetMs + deltaMs), "offset");
  }

  undo(): void {
    if (!this.history || this.locked) return;
    this.endTap();
    if (this.history.undo()) this.sync();
  }

  redo(): void {
    if (!this.history || this.locked) return;
    this.endTap();
    if (this.history.redo()) this.sync();
  }

  // ------------------------------------------------------------------ listening

  togglePlay(): void {
    if (this.audioReady) this.playback.toggle();
  }

  seek(positionSec: number): void {
    if (this.audioReady) this.playback.seek(positionSec);
  }

  /** Play from just before a line. */
  playFromLine(lineId: string): void {
    const view = this.view;
    if (!view || !this.audioReady) return;
    const line = view.doc.lines[lineIndexById(view.doc.lines, lineId)];
    if (!line) return;
    this.select(lineId, view.selectedLineId === lineId ? view.selectedWord : null);
    this.playback.seek(Math.max(0, line.start + view.doc.offsetMs / 1000 - PLAY_LEAD_SEC));
    this.playback.play();
  }

  /** Play one line round and round, or stop doing so. */
  toggleLoop(lineId: string): void {
    const view = this.view;
    if (!view || !this.audioReady) return;
    if (view.loopLineId === lineId) {
      this.stopLoop();
      return;
    }
    this.endTap();
    this.setView({ loopLineId: lineId });
    this.select(lineId, view.selectedLineId === lineId ? view.selectedWord : null);
    this.jumpToLoopStart();
    this.playback.play();
    if (!this.loopTimer) this.loopTimer = setInterval(() => this.loopTick(), LOOP_TICK_MS);
  }

  stopLoop(): void {
    if (this.loopTimer) clearInterval(this.loopTimer);
    this.loopTimer = null;
    if (this.view?.loopLineId) this.setView({ loopLineId: null });
  }

  private jumpToLoopStart(): void {
    const view = this.view;
    const line = view ? view.doc.lines[lineIndexById(view.doc.lines, view.loopLineId)] : undefined;
    if (!view || !line) return;
    this.playback.seek(Math.max(0, line.start + view.doc.offsetMs / 1000 - LOOP_LEAD_SEC));
  }

  private loopTick(): void {
    const view = this.view;
    const line = view ? view.doc.lines[lineIndexById(view.doc.lines, view.loopLineId)] : undefined;
    if (!view || !line || !this.audioReady) {
      this.stopLoop();
      return;
    }
    const status = this.playback.view.status;
    if (status === "ended") {
      this.jumpToLoopStart();
      this.playback.play();
      return;
    }
    if (status !== "playing") return;
    const t = lyricTime(this.core.engine.position(), view.doc.offsetMs);
    if (t > line.end + LOOP_TAIL_SEC || t < line.start - LOOP_LEAD_SEC - 0.5) this.jumpToLoopStart();
  }

  // ------------------------------------------------------------------ tap along

  /**
   * Start tap-along at a line (the selected one by default). The song plays from a little
   * before it; from then on every `tapDown` marks the start of the next line (or word).
   */
  startTap(mode: TapMode, fromLineId?: string | null): void {
    const view = this.view;
    const history = this.history;
    if (!view || !history || this.locked || !this.audioReady) return;
    const doc = history.present;
    if (doc.lines.length === 0) return;
    let index = lineIndexById(doc.lines, fromLineId ?? view.selectedLineId);
    if (index === -1) index = 0;
    this.stopLoop();
    history.seal();
    this.tapSession = { id: ++this.tapSerial, heldAt: null, last: null, lastReleased: false };
    this.setView({ tap: { mode, lineIndex: index, wordIndex: 0, taps: 0 }, selectedLineId: doc.lines[index].id, selectedWord: null, error: null });
    this.playback.seek(this.leadIn(doc, index));
    this.playback.play();
  }

  /** Where to start playing so that line `index` can be tapped: shortly before the line above it ends. */
  private leadIn(doc: EditorDoc, index: number): number {
    const line = doc.lines[index];
    if (!line) return 0;
    const above = doc.lines[index - 1];
    const anchor = above ? Math.min(above.end, line.start) : line.start;
    return Math.max(0, anchor + doc.offsetMs / 1000 - (above ? TAP_LEAD_SEC : 2 * TAP_LEAD_SEC));
  }

  /** The tap key went down: the next line (or word) starts at the position being heard right now. */
  tapDown(): void {
    const view = this.view;
    const history = this.history;
    const session = this.tapSession;
    const tap = view?.tap;
    if (!view || !history || !session || !tap || this.locked) return;
    if (!this.audioReady) {
      this.endTap();
      return;
    }
    if (this.playback.view.status !== "playing") {
      // The song is not running (paused, or it reached its end): the key gets it going again.
      this.playback.play();
      return;
    }
    const doc = history.present;
    const line = doc.lines[tap.lineIndex];
    if (!line) return; // every line has been tapped
    const t = lyricTime(this.core.engine.position(), doc.offsetMs);
    let next: EditorDoc;
    let after = { lineIndex: tap.lineIndex + 1, wordIndex: 0 };
    if (tap.mode === "line") {
      next = tapLineStart(doc, tap.lineIndex, t, view.durationSec);
      session.last = { lineId: line.id, wordIndex: null };
    } else {
      const keepPreviousEnd = session.lastReleased && session.last?.lineId === line.id && session.last.wordIndex === tap.wordIndex - 1;
      next = tapWordStart(doc, tap.lineIndex, tap.wordIndex, t, view.durationSec, { keepPreviousEnd });
      session.last = { lineId: line.id, wordIndex: tap.wordIndex };
      if (tap.wordIndex + 1 < line.words.length) after = { lineIndex: tap.lineIndex, wordIndex: tap.wordIndex + 1 };
    }
    session.heldAt = performance.now();
    session.lastReleased = false;
    history.push(next, `tap:${session.id}`);
    this.sync({ tap: { mode: tap.mode, ...after, taps: tap.taps + 1 }, selectedLineId: line.id, selectedWord: null });
  }

  /** The tap key came up. Held long enough, that sets where the line (or word) ends. */
  tapUp(): void {
    const view = this.view;
    const history = this.history;
    const session = this.tapSession;
    if (!view || !history || !session || session.heldAt === null || !session.last || !view.tap) return;
    const heldMs = performance.now() - session.heldAt;
    session.heldAt = null;
    if (heldMs < TAP_HOLD_MS || this.locked || !this.audioReady) return;
    const doc = history.present;
    const index = lineIndexById(doc.lines, session.last.lineId);
    if (index === -1) return;
    const t = lyricTime(this.core.engine.position(), doc.offsetMs);
    const next =
      session.last.wordIndex === null ? tapLineEnd(doc, index, t, view.durationSec) : tapWordEnd(doc, index, session.last.wordIndex, t, view.durationSec);
    session.lastReleased = true;
    if (history.push(next, `tap:${session.id}`)) this.sync();
  }

  /** Go back one line (or to the start of the line, when tapping by word) and play up to it again. */
  tapBack(): void {
    const view = this.view;
    const history = this.history;
    const session = this.tapSession;
    const tap = view?.tap;
    if (!view || !history || !session || !tap) return;
    const doc = history.present;
    const lineIndex = tap.mode === "word" && tap.wordIndex > 0 ? tap.lineIndex : Math.max(0, tap.lineIndex - 1);
    session.heldAt = null;
    session.last = null;
    session.lastReleased = false;
    this.setView({ tap: { ...tap, lineIndex, wordIndex: 0 }, selectedLineId: doc.lines[lineIndex]?.id ?? null, selectedWord: null });
    if (this.audioReady) {
      this.playback.seek(this.leadIn(doc, lineIndex));
      this.playback.play();
    }
  }

  /** Stop tap-along and pause. What was tapped stays (one "undo" takes the whole run back). */
  stopTap(): void {
    if (!this.view?.tap) return;
    this.endTap();
    if (this.audioReady) this.playback.pause();
  }

  private endTap(): void {
    this.tapSession = null;
    this.history?.seal();
    if (this.view?.tap) this.setView({ tap: null });
  }

  // ------------------------------------------------------------------ saving

  /** Save the working copy. Resolves to true when the server has it. */
  async save(): Promise<boolean> {
    const view = this.view;
    const history = this.history;
    if (!view || !history || this.locked) return false;
    this.endTap();
    const session = this.session;
    const doc = history.present;
    // What the editor holds is valid already; this is the last line of defence before the wire.
    const lines = repairLines(doc.lines, view.durationSec);
    if (lines.length === 0) {
      this.setView({ error: "There are no lines to save. Add at least one line, or use Undo to bring the lyrics back." });
      return false;
    }
    const problems = validateLines(lines, view.durationSec, 0);
    if (problems.length > 0) {
      this.setView({ error: explainRejection(problems[0]) });
      return false;
    }
    this.setView({ saving: true, error: null });
    try {
      const track = await this.core.api.putLyrics(view.trackId, { baseRevision: view.baseRevision, offsetMs: doc.offsetMs, lines });
      if (session !== this.session) return false;
      this.adopt(track);
      this.setView({ saving: false, conflict: null });
      this.theirs = null;
      this.core.notify("success", "Lyrics saved.", { key: "lyrics-saved", ttlMs: 2500 });
      return true;
    } catch (error) {
      if (session !== this.session) return false;
      if (error instanceof ApiFailure && error.code === "CONFLICT") {
        await this.onSaveConflict(session);
      } else if (error instanceof ApiFailure && error.code === "VALIDATION_ERROR") {
        this.setView({ saving: false, error: explainRejection(error.info.message) });
      } else {
        this.setView({ saving: false, error: `The lyrics couldn't be saved. ${errorSentence(error)} Your changes are still here.` });
      }
      return false;
    }
  }

  /**
   * The server refused the save with 409. Either the lyrics changed elsewhere (then the
   * person chooses between the two versions), or a job is working on this song.
   */
  private async onSaveConflict(session: number): Promise<void> {
    const view = this.view;
    if (!view) return;
    let theirs: Track;
    try {
      theirs = await this.core.api.getTrack(view.trackId);
    } catch (error) {
      if (session === this.session) this.setView({ saving: false, error: `The lyrics couldn't be saved. ${errorSentence(error)} Your changes are still here.` });
      return;
    }
    if (session !== this.session) return;
    if (theirs.lyrics.revision === view.baseRevision) {
      this.setView({
        saving: false,
        error: "The karaoke app is busy with this song right now (it is timing the lyrics), so nothing can be saved yet. Try again when that has finished. Your changes are still here.",
      });
      return;
    }
    this.theirs = theirs;
    this.setView({ saving: false, conflict: { revision: theirs.lyrics.revision } });
  }

  /** After a conflict: keep this screen's version (save it over the other one), or take the other one. */
  async resolveConflict(keep: "mine" | "theirs"): Promise<void> {
    const view = this.view;
    const theirs = this.theirs;
    if (!view || !view.conflict || !theirs || !this.history) return;
    this.theirs = null;
    if (keep === "theirs") {
      this.adopt(theirs);
      this.setView({ conflict: null, error: null });
      return;
    }
    this.saved = docOf(theirs);
    this.setView({ conflict: null, baseRevision: theirs.lyrics.revision, serverStatus: theirs.lyrics.status });
    this.sync();
    await this.save();
  }

  /** `tracks.changed` arrived for this song: if it was not our own doing, pick the change up or ask. */
  private async checkForRemoteChange(): Promise<void> {
    const view = this.view;
    if (!view || view.phase !== "ready" || view.saving || view.realign || view.conflict) return;
    const session = this.session;
    let track: Track;
    try {
      track = await this.core.api.getTrack(view.trackId);
    } catch {
      return; // the next save will notice
    }
    const now = this.view;
    if (session !== this.session || !now || now.saving || now.realign || now.conflict) return;
    if (track.lyrics.revision <= now.baseRevision) return;
    if (!now.dirty) {
      this.adopt(track);
      return;
    }
    this.theirs = track;
    this.setView({ conflict: { revision: track.lyrics.revision } });
  }

  /**
   * Take a track document from the server as the new baseline. The working copy becomes the
   * server's lyrics, as one step that can be undone; the stage and the phones get them too.
   */
  private adopt(track: Track): void {
    const history = this.history;
    if (!history) return;
    this.endTap();
    const doc = docOf(track);
    this.saved = doc;
    // Keep the working copy's own objects when the server sent back what it was given.
    if (!docsEqual(history.present, doc)) history.push(doc);
    history.seal();
    this.sync({ baseRevision: track.lyrics.revision, serverStatus: track.lyrics.status, durationSec: track.durationSec });
    this.playback.adoptTrack(track);
  }

  // ------------------------------------------------------------------ time it automatically

  /**
   * Keep every line where it starts now (for example after tapping along line by line) and let
   * the app time only the words inside each line. Starts are sent as heard in the song, so the
   * song's lyric offset is added, as for any automatic timing.
   */
  async timeWordsInLines(): Promise<void> {
    const doc = this.history?.present;
    if (!doc || this.locked) return;
    const shift = doc.offsetMs / 1000;
    let floor = 0;
    const synced: SyncedLine[] = [];
    for (const line of doc.lines) {
      const text = line.text.trim();
      if (text === "") continue;
      floor = Math.max(floor, Math.round(Math.max(0, line.start + shift) * 1000) / 1000);
      synced.push({ text, start: floor });
    }
    if (synced.length === 0) {
      this.setView({ error: "There are no lines to time yet. Type or paste the lyrics first." });
      return;
    }
    await this.realign(synced.map((line) => line.text).join("\n"), synced);
  }

  /** Send the text (the working copy's, or `text` when given) to be timed against the song. */
  async realign(text?: string, syncedLines?: SyncedLine[]): Promise<void> {
    const view = this.view;
    const history = this.history;
    if (!view || !history || this.locked) return;
    const lyrics = (text ?? lyricsText(history.present.lines)).replace(/\r\n/g, "\n").trim();
    if (lyrics === "") {
      this.setView({ error: "There is no text to time yet. Type or paste the lyrics first." });
      return;
    }
    this.endTap();
    this.stopLoop();
    // The app may hold its heavy work back while a song plays; the editor has no need to play now.
    if (this.audioReady) this.playback.pause();
    const session = this.session;
    this.realignJobId = null;
    this.setView({ realign: { jobId: null, label: "Asking the karaoke app", progress: 0, cancelling: false }, error: null });
    try {
      this.realignKeptLines = !!syncedLines;
      const response = await this.core.api.realign(view.trackId, { lyricsText: lyrics, language: view.language, syncedLines: syncedLines ?? null });
      if (session !== this.session) return;
      if (!response.job) throw new Error("no job");
      this.realignJobId = response.job.id;
      this.onJob(response.job);
      // The job's first messages may have arrived before this answer did, and were not ours yet.
      void this.catchUpOnJob();
    } catch (error) {
      if (session !== this.session) return;
      const busy = error instanceof ApiFailure && error.code === "CONFLICT";
      this.setView({
        realign: null,
        error: busy
          ? "The karaoke app is already working on this song. Wait for that to finish, then try again."
          : `The timing couldn't be started. ${errorSentence(error)}`,
      });
    }
  }

  /** Stop the automatic timing. Nothing has been changed until it finishes. */
  async cancelRealign(): Promise<void> {
    const view = this.view;
    const jobId = this.realignJobId;
    if (!view?.realign || !jobId || view.realign.cancelling) return;
    this.setView({ realign: { ...view.realign, cancelling: true } });
    try {
      this.onJob(await this.core.api.cancelJob(jobId));
    } catch (error) {
      const now = this.view;
      if (now?.realign) this.setView({ realign: { ...now.realign, cancelling: false }, error: `It couldn't be stopped. ${errorSentence(error)}` });
    }
  }

  private onJob(job: Job): void {
    const view = this.view;
    if (!view?.realign || job.id !== this.realignJobId) return;
    const realign = view.realign;
    switch (job.status) {
      case "queued":
        this.setView({ realign: { ...realign, jobId: job.id, label: "Waiting for its turn", progress: 0 } });
        break;
      case "running":
        this.setView({ realign: { ...realign, jobId: job.id, label: stageLabel(job.stage), progress: Math.max(realign.progress, job.progress) } });
        break;
      case "completed":
        this.realignJobId = null;
        void this.finishRealign();
        break;
      case "cancelled":
        this.realignJobId = null;
        this.setView({ realign: null });
        this.core.notify("info", "Stopped. The lyrics are as they were.", { key: "realign-stopped", ttlMs: 3500 });
        break;
      case "failed": {
        this.realignJobId = null;
        const friendly = describeError(job.error ?? { code: "INTERNAL", details: {} });
        this.setView({ realign: null, error: `${friendly.title} ${friendly.advice} The lyrics are as they were.`.replace(/\s+/g, " ") });
        break;
      }
    }
  }

  /** The job is done: load what it produced. */
  private async finishRealign(): Promise<void> {
    const view = this.view;
    if (!view) return;
    const session = this.session;
    this.setView({ realign: view.realign ? { ...view.realign, label: "Loading the new timing", progress: 1 } : null });
    try {
      const track = await this.core.api.getTrack(view.trackId);
      if (session !== this.session) return;
      this.setView({ realign: null });
      this.adopt(track);
      this.select(this.history?.present.lines[0]?.id ?? null);
      const done = this.realignKeptLines ? "The words were timed inside your lines. Have a listen." : "The lyrics were timed automatically. Have a listen.";
      this.core.notify("success", done, { key: "realign-done", ttlMs: 4000 });
    } catch (error) {
      if (session !== this.session) return;
      this.setView({ realign: null, error: `The lyrics were timed, but the result couldn't be loaded. ${errorSentence(error)}` });
    }
  }

  private async catchUpOnJob(): Promise<void> {
    const jobId = this.realignJobId;
    if (!jobId || !this.view?.realign) return;
    try {
      this.onJob(await this.core.api.getJob(jobId));
    } catch {
      /* still unreachable: the next reconnection tries again */
    }
  }

  // ------------------------------------------------------------------ internals

  /**
   * Run one operation on the line with id `lineId`. Returns true when it changed anything.
   * `mergeKey` folds repeated steps of the same kind into one undo step.
   */
  private change(operation: (doc: EditorDoc, index: number) => EditorDoc, lineId: string, mergeKey: string | null = null): boolean {
    const history = this.history;
    if (!history || this.locked) return false;
    const index = lineIndexById(history.present.lines, lineId);
    if (index === -1) return false;
    return this.commit(operation(history.present, index), mergeKey);
  }

  private commit(next: EditorDoc, mergeKey: string | null = null): boolean {
    const history = this.history;
    if (!history || this.locked) return false;
    if (!history.push(next, mergeKey)) return false;
    this.sync();
    return true;
  }

  /** Bring the view in line with the history: the document, what can be undone, and a selection that still exists. */
  private sync(patch: Partial<EditorView> = {}): void {
    const history = this.history;
    const view = this.view;
    if (!history || !view) return;
    const doc = history.present;
    let selectedLineId = patch.selectedLineId !== undefined ? patch.selectedLineId : view.selectedLineId;
    let selectedWord = patch.selectedWord !== undefined ? patch.selectedWord : view.selectedWord;
    const line = selectedLineId === null ? undefined : doc.lines[lineIndexById(doc.lines, selectedLineId)];
    if (!line) {
      selectedLineId = doc.lines[0]?.id ?? null;
      selectedWord = null;
    } else if (selectedWord !== null && selectedWord >= line.words.length) {
      selectedWord = null;
    }
    const loopLineId = view.loopLineId !== null && lineIndexById(doc.lines, view.loopLineId) === -1 ? null : view.loopLineId;
    this.setView({
      ...patch,
      doc,
      dirty: !docsEqual(doc, this.saved),
      canUndo: history.canUndo,
      canRedo: history.canRedo,
      selectedLineId,
      selectedWord,
      loopLineId,
      // Whatever was wrong is no longer about the document on screen.
      error: patch.error !== undefined ? patch.error : null,
    });
  }

  private setView(patch: Partial<EditorView>): void {
    this.core.store.set((state) => (state.editor ? { editor: { ...state.editor, ...patch } } : {}));
  }
}
