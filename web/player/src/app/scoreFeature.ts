/**
 * Scoring on the host: `pitch.frames` from the phones in, `score.update` at the end of every
 * line and `score.final` at the end of the song out (contracts/README.md section 6).
 *
 * The maths is in `scoring/score.ts`; this module only follows the song. All of it runs on
 * the main thread from timers and messages (a few hundred small numbers a second), nothing on
 * the audio thread, and the store is written once per line, never per frame.
 */
import type { PitchData, PitchFrames, ScoreResult, Track } from "@contracts";
import { fetchMedia } from "../api/rest";
import { loadSettings, mapFrame, saveSettings, type Segment } from "../scoring/clock";
import { ScoreSession, type ScoringSettings } from "../scoring/score";
import type { Core } from "./core";
import type { PlaybackFeature, TransportEvent } from "./playbackFeature";
import type { QueueFeature } from "./queueFeature";

/** A line is scored this long after it ends, so frames still on their way are counted. */
export const LINE_SETTLE_SEC = 0.6;
/** `score.final` goes out this long after the song ended, for the same reason. */
export const FINAL_DELAY_MS = 700;
/** How long the results card stays alone before the next song is announced. */
export const RESULTS_SHOW_MS = 8000;
const TICK_MS = 200;
const KEPT_SEGMENTS = 6;

export interface LiveScore {
  total: number;
  linePct: number;
  streak: number;
  lineId: string;
}

export interface ScoringView {
  settings: ScoringSettings;
  /** The song the reference belongs to. */
  trackId: string | null;
  /** "no_pitch": the song has no reference melody, so it cannot be scored. */
  reference: "off" | "loading" | "ready" | "no_pitch" | "failed";
  /** Running score per singer (clientId) for the song on stage. */
  live: Record<string, LiveScore>;
  /** The results card, once the song ended with at least one singer scored. */
  results: { trackId: string; title: string; results: ScoreResult[] } | null;
}

export function initialScoring(): ScoringView {
  return { settings: loadSettings(), trackId: null, reference: "off", live: {}, results: null };
}

export interface ScoringDebug {
  reference: ScoringView["reference"];
  segments: Segment[];
  finalized: string[];
  framesIn: number;
  framesUsed: number;
  published: { updates: number; finals: number };
}

function parsePitch(bytes: ArrayBuffer): PitchData | null {
  try {
    const data = JSON.parse(new TextDecoder().decode(bytes)) as Partial<PitchData>;
    if (typeof data.hopMs !== "number" || !(data.hopMs > 0) || !Array.isArray(data.f0)) return null;
    return { hopMs: data.hopMs, f0: data.f0.map((v) => (typeof v === "number" && Number.isFinite(v) ? v : 0)) };
  } catch {
    return null;
  }
}

const round3 = (value: number) => Math.round(value * 1000) / 1000;

export class ScoreFeature {
  private offs: Array<() => void> = [];
  private session: ScoreSession | null = null;
  private segments: Segment[] = [];
  /** Lines already scored in this pass through the song. */
  private finalized = new Set<string>();
  private ticker: ReturnType<typeof setInterval> | null = null;
  private finalTimer: ReturnType<typeof setTimeout> | null = null;
  private loadAbort: AbortController | null = null;
  private editing = false;
  private framesIn = 0;
  private framesUsed = 0;
  private published = { updates: 0, finals: 0 };

  constructor(
    private readonly core: Core,
    private readonly playback: PlaybackFeature,
    private readonly queue: QueueFeature,
  ) {}

  start(): void {
    const { hub, store } = this.core;
    this.offs.push(
      this.playback.onTransport((event) => this.onTransport(event)),
      hub.on("pitch.frames", (frames, envelope) => this.onFrames(envelope.from, frames)),
      store.subscribe(() => this.follow()),
    );
    this.queue.delayUpNext = () => this.upNextDelay();
    this.ticker = setInterval(() => this.tick(), TICK_MS);
    this.follow();
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) off();
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    this.clearFinalTimer();
    this.loadAbort?.abort();
    this.queue.delayUpNext = null;
  }

  get view(): ScoringView {
    return this.core.store.get().scoring;
  }

  // ------------------------------------------------------------------ settings

  setSettings(patch: Partial<ScoringSettings>): void {
    const settings = { ...this.view.settings, ...patch };
    saveSettings(settings);
    const wasOn = this.view.settings.enabled;
    this.set({ settings });
    if (wasOn && !settings.enabled) {
      // Off means off: forget the song's scores and publish nothing more.
      this.loadAbort?.abort();
      this.clearFinalTimer();
      this.session = null;
      this.set({ reference: "off", trackId: null, live: {}, results: null });
    } else if (!wasOn && settings.enabled) {
      this.follow();
    }
  }

  dismissResults(): void {
    if (this.view.results) this.set({ results: null });
  }

  debug(): ScoringDebug {
    return {
      reference: this.view.reference,
      segments: this.segments.map((s) => ({ ...s })),
      finalized: [...this.finalized],
      framesIn: this.framesIn,
      framesUsed: this.framesUsed,
      published: { ...this.published },
    };
  }

  // ------------------------------------------------------------------ following the song

  /** Keep the reference in step with the song on stage, and notice the lyric editor opening and closing. */
  private follow(): void {
    const state = this.core.store.get();
    const editing = state.editor !== null;
    if (editing !== this.editing) {
      this.editing = editing;
      if (!editing) this.afterEditing();
    }
    if (!state.scoring.settings.enabled) return;
    const track = state.playback.track;
    const id = track?.id ?? null;
    if (id === state.scoring.trackId) return;
    this.useTrack(track);
  }

  private useTrack(track: Track | null): void {
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.clearFinalTimer();
    this.session = null;
    this.finalized.clear();
    if (!track) {
      this.set({ trackId: null, reference: "off", live: {}, results: null });
      return;
    }
    if (!track.pitch) {
      this.set({ trackId: track.id, reference: "no_pitch", live: {}, results: null });
      return;
    }
    this.set({ trackId: track.id, reference: "loading", live: {}, results: null });
    const abort = new AbortController();
    this.loadAbort = abort;
    const durationSec = track.durationSec;
    fetchMedia(track.id, track.pitch.path, abort.signal)
      .then((bytes) => {
        if (abort.signal.aborted) return;
        const ref = parsePitch(bytes);
        if (!ref) {
          this.set({ reference: "failed" });
          return;
        }
        this.session = new ScoreSession(ref, durationSec);
        this.set({ reference: "ready" });
      })
      .catch(() => {
        if (!abort.signal.aborted) this.set({ reference: "failed" });
      });
  }

  private onTransport(event: TransportEvent): void {
    const { engine, hub } = this.core;
    const now = hub.serverNow();
    // Whatever happened, the stretch of playing that was going on is over.
    const open = this.segments[this.segments.length - 1];
    if (open && open.toServerMs === null) open.toServerMs = now;

    switch (event) {
      case "load":
      case "stop":
        this.segments = [];
        this.clearFinalTimer();
        // `follow()` sets up the new song once its document is in the store; a reload of the same one starts afresh here.
        this.session = this.session ? new ScoreSession(this.session.ref, this.session.durationSec) : null;
        this.finalized.clear();
        this.set({ live: {}, results: null });
        return;
      case "ended":
        this.scheduleFinal();
        return;
      case "pause":
        return;
      case "play":
      case "seek": {
        if (this.playback.view.status !== "playing") return;
        this.clearFinalTimer();
        if (this.view.results) this.set({ results: null });
        const startPositionSec = engine.renderedPosition();
        this.segments.push({ fromServerMs: now, toServerMs: null, ...engine.publishPoint(now), startPositionSec });
        if (this.segments.length > KEPT_SEGMENTS) this.segments.splice(0, this.segments.length - KEPT_SEGMENTS);
        this.restartAt(startPositionSec);
        return;
      }
    }
  }

  /** Singing goes on from this position: what lies ahead is sung (again) from now on. */
  private restartAt(positionSec: number): void {
    this.session?.restartAt(positionSec);
    const offset = this.playback.view.offsetMs / 1000;
    for (const line of this.lines()) {
      if (line.end + offset > positionSec) this.finalized.delete(line.id);
    }
  }

  /** The editor was open (nothing was listened to): lines that went by meanwhile are not scored. */
  private afterEditing(): void {
    const position = this.core.engine.position();
    const offset = this.playback.view.offsetMs / 1000;
    this.session?.restartAt(position);
    for (const line of this.lines()) {
      if (line.end + offset <= position) this.finalized.add(line.id);
    }
  }

  private onFrames(clientId: string, frames: PitchFrames): void {
    this.framesIn += frames.f0.length;
    const session = this.session;
    if (!session || !this.active() || this.view.trackId !== this.playback.view.trackId) return;
    const { latencyMs } = this.view.settings;
    for (let i = 0; i < frames.f0.length; i++) {
      const position = mapFrame(this.segments, frames.startServerMs + i * frames.hopMs, latencyMs);
      if (position === null || position < 0 || position >= session.durationSec) continue;
      session.addFrame(clientId, position, frames.hopMs, frames.f0[i], frames.rms[i] ?? 0);
      this.framesUsed++;
    }
  }

  private active(): boolean {
    return this.view.settings.enabled && this.view.reference === "ready" && !this.editing;
  }

  private lines(): Array<{ id: string; start: number; end: number }> {
    return this.playback.view.track?.lyrics.lines ?? [];
  }

  /** Score every line that ended a moment ago. */
  private tick(): void {
    if (!this.session || !this.active() || this.playback.view.status !== "playing") return;
    this.finalizeUpTo(this.core.engine.position() - LINE_SETTLE_SEC);
  }

  private finalizeUpTo(positionSec: number): void {
    const session = this.session;
    const trackId = this.view.trackId;
    if (!session || !trackId) return;
    const offset = this.playback.view.offsetMs / 1000;
    const tolerance = this.view.settings.toleranceSemitones;
    let live: Record<string, LiveScore> | null = null;
    for (const line of this.lines()) {
      if (this.finalized.has(line.id) || line.end + offset > positionSec) continue;
      this.finalized.add(line.id);
      const updates = session.finalizeLine({ id: line.id, start: line.start + offset, end: line.end + offset }, tolerance);
      for (const update of updates) {
        const payload = { trackId, ...update, linePct: round3(update.linePct) };
        if (this.core.hub.send("score.update", payload)) this.published.updates++;
        live = live ?? { ...this.view.live };
        live[update.clientId] = { total: update.total, linePct: payload.linePct, streak: update.streak, lineId: update.lineId };
      }
    }
    if (live) this.set({ live });
  }

  // ------------------------------------------------------------------ the end of the song

  private upNextDelay(): number {
    return this.view.settings.enabled && this.session?.hasSingers ? FINAL_DELAY_MS + RESULTS_SHOW_MS : 0;
  }

  private scheduleFinal(): void {
    this.clearFinalTimer();
    if (!this.session || !this.view.settings.enabled || this.editing) return;
    this.finalTimer = setTimeout(() => {
      this.finalTimer = null;
      this.publishFinal();
    }, FINAL_DELAY_MS);
  }

  private publishFinal(): void {
    const session = this.session;
    const trackId = this.view.trackId;
    if (!session || !trackId || !this.active()) return;
    this.finalizeUpTo(Number.POSITIVE_INFINITY);
    if (!session.hasResults) return;
    const phones = this.core.store.get().room?.phones ?? [];
    const results = session.results((id) => phones.find((p) => p.clientId === id)?.name ?? "Singer").map((r) => ({ ...r, accuracyPct: round3(r.accuracyPct) }));
    if (this.core.hub.send("score.final", { trackId, results })) this.published.finals++;
    this.set({ results: { trackId, title: this.playback.view.track?.title ?? "", results } });
  }

  private clearFinalTimer(): void {
    if (this.finalTimer) clearTimeout(this.finalTimer);
    this.finalTimer = null;
  }

  private set(patch: Partial<ScoringView>): void {
    this.core.store.set((state) => ({ scoring: { ...state.scoring, ...patch } }));
  }
}
