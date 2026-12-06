/**
 * Playback: loading a track into the engine, the transport, and telling everyone else
 * where the song is through `playback.state`. The host is the single authority for this
 * state; on-screen buttons and phone remotes both end up in the methods below.
 */
import type { PlaybackState, PlaybackStatus, Track } from "@contracts";
import { ApiFailure, fetchMedia } from "../api/rest";
import { StemDecodeError } from "../audio/stemLoader";
import { errorSentence } from "../lib/messages";
import { clampOffset } from "../lyrics/view";
import type { Core } from "./core";
import { idlePlayback, type PlaybackView } from "./state";

export interface LoadRequest {
  /** Start playing as soon as the stems are decoded. */
  autoplay?: boolean;
  /** Where to put the playhead once loaded (used when restoring after a reload). */
  positionSec?: number;
  requestedBy?: string | null;
}

/** What happened to the transport, for features that follow it (scoring). */
export type TransportEvent = "load" | "play" | "pause" | "seek" | "stop" | "ended";

const TICK_MS = 1000;
/** A nudge is saved once the buttons have been left alone for this long. */
const OFFSET_SAVE_DELAY_MS = 700;

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

export class PlaybackFeature {
  private loadAbort: AbortController | null = null;
  private ticker: ReturnType<typeof setInterval> | null = null;
  /** Position to apply once the track that is loading has been decoded. */
  private pendingPosition = 0;
  private playWhenLoaded = false;
  private offsetTimer: ReturnType<typeof setTimeout> | null = null;
  /** True while the offset on screen differs from what the server has. */
  private offsetDirty = false;
  /** The save of the latest nudge, so others can wait for it to land. */
  private offsetSave: Promise<void> = Promise.resolve();

  /** Called when a song ended by itself (the queue feature decides what comes next). */
  onSongEnded: (() => void) | null = null;
  /** Called when there is nothing loaded and someone pressed play. Return true if handled. */
  onPlayWithNothingLoaded: (() => boolean) | null = null;

  private transportListeners = new Set<(event: TransportEvent) => void>();

  /** Follow every change of the transport. Returns the function that stops following. */
  onTransport(listener: (event: TransportEvent) => void): () => void {
    this.transportListeners.add(listener);
    return () => this.transportListeners.delete(listener);
  }

  private emit(event: TransportEvent): void {
    for (const listener of this.transportListeners) listener(event);
  }

  constructor(private readonly core: Core) {}

  start(): void {
    this.core.engine.onEnded = () => this.handleEnded();
  }

  dispose(): void {
    this.loadAbort?.abort();
    this.flushOffset();
    this.stopTicker();
    this.core.engine.onEnded = null;
  }

  get view(): PlaybackView {
    return this.core.store.get().playback;
  }

  // ------------------------------------------------------------------ loading

  /** Put a track on the stage. Resolves to true once it is loaded (false if it failed or was superseded). */
  async loadTrack(trackId: string, options: LoadRequest = {}): Promise<boolean> {
    const { engine, api } = this.core;
    this.loadAbort?.abort();
    this.flushOffset();
    const abort = new AbortController();
    this.loadAbort = abort;
    this.stopTicker();
    engine.unload();
    this.pendingPosition = Math.max(0, options.positionSec ?? 0);
    this.playWhenLoaded = options.autoplay ?? false;
    this.setView({ ...idlePlayback(), trackId, status: "loading", requestedBy: options.requestedBy ?? null });
    this.publish();
    this.emit("load");

    try {
      const track = await api.getTrack(trackId, abort.signal);
      if (abort.signal.aborted) return false;
      // Title and artist can be shown while the audio is still on its way.
      this.setView({ track, durationSec: track.durationSec, offsetMs: track.lyrics.offsetMs });
      this.publish();
      await engine.load(track, {
        signal: abort.signal,
        fetchStem: (path, variant, signal) => fetchMedia(track.id, path, signal, variant),
        onProgress: (fraction) => {
          if (!abort.signal.aborted) this.setView({ loadProgress: fraction });
        },
      });
      if (abort.signal.aborted) return false;
      this.loadAbort = null;

      const position = Math.min(this.pendingPosition, engine.duration);
      engine.seek(position);
      const atEnd = position >= engine.duration - 0.02;
      this.setView({ status: atEnd ? "ended" : "paused", durationSec: engine.duration, loadProgress: 1 });
      if (this.playWhenLoaded && !atEnd) this.play();
      // play() publishes when it starts the song; in every other case the phones still
      // have to hear that the song is loaded.
      if (this.view.status !== "playing") this.publish();
      return true;
    } catch (error) {
      if (abort.signal.aborted || isAbort(error)) return false;
      this.loadAbort = null;
      engine.unload();
      this.setView(idlePlayback());
      this.publish();
      const reason = error instanceof StemDecodeError ? error.message : errorSentence(error);
      this.core.notify("error", `That song couldn't be loaded. ${reason}`, { key: "load-failed" });
      return false;
    }
  }

  // ------------------------------------------------------------------ transport

  play(): void {
    const { engine } = this.core;
    const status = this.view.status;
    if (status === "loading") {
      this.playWhenLoaded = true;
      return;
    }
    if (!engine.isLoaded) {
      this.onPlayWithNothingLoaded?.();
      return;
    }
    if (!engine.running) {
      // A remote pressed play before anyone pressed Start on this screen: browsers keep audio locked until then.
      this.core.notify("warn", "Press Start on the karaoke screen first, then the song can play.", { key: "need-start" });
      return;
    }
    if (status === "playing") return;
    if (!engine.play()) return;
    this.setView({ status: "playing" });
    this.startTicker();
    this.publish();
    this.emit("play");
  }

  pause(): void {
    if (this.view.status === "loading") {
      this.playWhenLoaded = false;
      return;
    }
    if (this.view.status !== "playing") return;
    this.core.engine.pause();
    this.stopTicker();
    this.setView({ status: "paused" });
    this.publish();
    this.emit("pause");
  }

  toggle(): void {
    if (this.view.status === "playing") this.pause();
    else this.play();
  }

  seek(positionSec: number): void {
    const { engine } = this.core;
    if (this.view.status === "loading") {
      this.pendingPosition = Math.max(0, positionSec);
      return;
    }
    if (!engine.isLoaded || !Number.isFinite(positionSec)) return;
    engine.seek(positionSec);
    if (this.view.status === "ended") this.setView({ status: "paused" });
    this.publish();
    this.emit("seek");
  }

  seekBy(deltaSec: number): void {
    if (!this.core.engine.isLoaded) return;
    this.seek(this.core.engine.position() + deltaSec);
  }

  /** Back to the first beat, and play. */
  restart(): void {
    if (this.view.status === "loading") {
      this.pendingPosition = 0;
      this.playWhenLoaded = true;
      return;
    }
    if (!this.core.engine.isLoaded) return;
    this.seek(0);
    this.play();
  }

  /** Take the song off the stage. */
  stop(): void {
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.flushOffset();
    this.stopTicker();
    this.core.engine.unload();
    if (this.view.status === "idle" && this.view.trackId === null) return;
    this.setView(idlePlayback());
    this.publish();
    this.emit("stop");
  }

  /** End the current song where it stands (used by "next" when nothing is queued). */
  finish(): void {
    const { engine } = this.core;
    if (!engine.isLoaded) return;
    engine.pause();
    engine.seek(engine.duration);
    this.stopTicker();
    this.setView({ status: "ended" });
    this.publish();
    this.emit("ended");
  }

  // ------------------------------------------------------------------ lyric timing

  /** Shift the lyrics of the song on stage: positive is later. Saved to the track shortly after. */
  nudgeOffset(deltaMs: number): void {
    this.setOffset(this.view.offsetMs + deltaMs);
  }

  setOffset(offsetMs: number): void {
    const track = this.view.track;
    if (!track || track.lyrics.lines.length === 0) return;
    const next = clampOffset(offsetMs);
    if (next === this.view.offsetMs) return;
    this.offsetDirty = true;
    this.setView({ offsetMs: next });
    if (this.offsetTimer) clearTimeout(this.offsetTimer);
    this.offsetTimer = setTimeout(() => {
      this.offsetTimer = null;
      const current = this.view.track;
      if (current) this.offsetSave = this.saveOffset(current, this.view.offsetMs);
    }, OFFSET_SAVE_DELAY_MS);
  }

  /**
   * Resolves once a nudge that is still on its way to the server has landed (or failed).
   * The lyric editor waits for this before it reads the track, so its own save is not
   * based on a revision that is about to be replaced.
   */
  async settleOffset(): Promise<void> {
    this.flushOffset();
    await this.offsetSave;
  }

  /**
   * The lyric editor saved (or re-timed) the lyrics of this track: show them on the stage
   * right away and tell the phones (`lyricsRevision` changed). Nothing else about the
   * song on stage changes.
   */
  adoptTrack(track: Track): void {
    if (this.view.trackId !== track.id || !this.view.track) return;
    // A nudge made before the edit must not be written over it afterwards.
    if (this.offsetTimer) clearTimeout(this.offsetTimer);
    this.offsetTimer = null;
    this.offsetDirty = false;
    this.setView({ track, offsetMs: track.lyrics.offsetMs });
    this.publish();
  }

  /** A track's document changed on the server (lyrics edited or re-timed elsewhere): pick it up. */
  async refreshTrack(trackId: string): Promise<void> {
    if (this.view.trackId !== trackId || !this.view.track) return;
    let fresh: Track;
    try {
      fresh = await this.core.api.getTrack(trackId);
    } catch {
      return;
    }
    const current = this.view.track;
    if (this.view.trackId !== trackId || !current) return;
    if (fresh.lyrics.revision <= current.lyrics.revision) return; // our own save, already applied
    this.setView({ track: fresh, ...(this.offsetDirty ? {} : { offsetMs: fresh.lyrics.offsetMs }) });
    this.publish();
  }

  /** Save a pending nudge right away (the song is about to leave the stage). */
  private flushOffset(): void {
    if (!this.offsetTimer) return;
    clearTimeout(this.offsetTimer);
    this.offsetTimer = null;
    const track = this.view.track;
    if (track) this.offsetSave = this.saveOffset(track, this.view.offsetMs);
  }

  private async saveOffset(track: Track, offsetMs: number, attempt = 0): Promise<void> {
    const { api } = this.core;
    const onStage = () => this.view.trackId === track.id;
    if (onStage()) this.setView({ offsetSaving: true });
    try {
      const saved = await api.putLyrics(track.id, { baseRevision: track.lyrics.revision, offsetMs, lines: track.lyrics.lines });
      if (!onStage()) return;
      // Another nudge may have happened while this one was on its way; its own timer saves it.
      this.offsetDirty = this.view.offsetMs !== offsetMs;
      this.setView({ track: saved, offsetSaving: false });
      this.publish(); // lyricsRevision changed
    } catch (error) {
      if (error instanceof ApiFailure && error.code === "CONFLICT" && attempt < 2) {
        // Someone else changed the lyrics meanwhile: take theirs, keep our timing, try again.
        try {
          const fresh = await api.getTrack(track.id);
          if (onStage()) this.setView({ track: fresh });
          return await this.saveOffset(fresh, offsetMs, attempt + 1);
        } catch {
          /* fall through to the message below */
        }
      }
      if (onStage()) this.setView({ offsetSaving: false });
      this.core.notify("warn", `The lyric timing couldn't be saved. ${errorSentence(error)}`, { key: "offset-save" });
    }
  }

  // ------------------------------------------------------------------ publishing

  /** The `playback.state` describing this moment. */
  snapshot(): PlaybackState {
    const { engine, hub } = this.core;
    const view = this.view;
    const now = hub.serverNow();
    let positionSec = 0;
    let atServerMs = Math.round(now);
    if (view.status === "loading") {
      positionSec = this.pendingPosition;
    } else if (engine.isLoaded) {
      ({ positionSec, atServerMs } = engine.publishPoint(now));
    }
    return {
      trackId: view.trackId,
      status: view.status,
      positionSec,
      atServerMs,
      rate: 1,
      lyricsRevision: view.track?.lyrics.revision ?? 0,
    };
  }

  /** Send the current state to everyone. Called on every change and once a second while playing. */
  publish(): void {
    this.core.hub.send("playback.state", this.snapshot());
  }

  // ------------------------------------------------------------------ internals

  setView(patch: Partial<PlaybackView>): void {
    this.core.store.set((state) => ({ playback: { ...state.playback, ...patch } }));
  }

  private handleEnded(): void {
    this.stopTicker();
    this.setView({ status: "ended" satisfies PlaybackStatus });
    this.publish();
    this.emit("ended");
    this.onSongEnded?.();
  }

  private startTicker(): void {
    this.stopTicker();
    this.ticker = setInterval(() => {
      if (this.view.status === "playing") this.publish();
    }, TICK_MS);
  }

  private stopTicker(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }
}
