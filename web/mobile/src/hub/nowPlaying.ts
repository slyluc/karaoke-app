/**
 * The song the host has loaded, with its lyrics: `GET /api/tracks/{id}` for the track in
 * `playback.state`, fetched again when the host announces a newer `lyricsRevision` (someone
 * fixed the lyrics) or the server says the track was updated.
 */
import type { PlaybackState, Track, WsPayloads } from "@contracts";
import { createStore, type Store } from "../lib/store";

export interface NowPlayingState {
  /** The track the host has loaded, or null when there is none. */
  trackId: string | null;
  /** That track, once fetched. Kept (stale) while a newer revision is being fetched. */
  track: Track | null;
  status: "none" | "loading" | "ready" | "error";
}

export interface NowPlayingDeps {
  playback: Store<PlaybackState | null>;
  getTrack: (trackId: string) => Promise<Track>;
  onTracksChanged: (handler: (change: WsPayloads["tracks.changed"]) => void) => unknown;
  /** Called whenever the hub connection (re)opens: a good moment to retry a failed fetch. */
  onOpen: (handler: () => void) => unknown;
}

const NONE: NowPlayingState = { trackId: null, track: null, status: "none" };

export class NowPlaying {
  readonly state: Store<NowPlayingState> = createStore<NowPlayingState>(NONE);
  /** Fetches made, for tests. */
  readonly counters = { fetches: 0 };

  private readonly deps: NowPlayingDeps;
  private request = 0;
  /** The newest revision already asked for, per track: one fetch per announcement. */
  private asked: { trackId: string; revision: number } | null = null;

  constructor(deps: NowPlayingDeps) {
    this.deps = deps;
    deps.playback.subscribe(() => this.sync());
    deps.onTracksChanged((change) => {
      const current = this.state.get();
      if (change.reason === "updated" && change.trackId === current.trackId) this.fetch(change.trackId);
    });
    deps.onOpen(() => {
      const current = this.state.get();
      if (current.trackId && current.status === "error") this.fetch(current.trackId);
    });
    this.sync();
  }

  private sync(): void {
    const playback = this.deps.playback.get();
    const trackId = playback && playback.status !== "idle" ? playback.trackId : null;
    const current = this.state.get();

    if (trackId === null) {
      if (current.trackId !== null) {
        this.request += 1;
        this.asked = null;
        this.state.set(NONE);
      }
      return;
    }
    if (trackId !== current.trackId) {
      this.asked = { trackId, revision: playback?.lyricsRevision ?? 0 };
      this.state.set({ trackId, track: null, status: "loading" });
      this.fetch(trackId);
      return;
    }
    // Same song: has the host announced lyrics newer than the ones we hold?
    const announced = playback?.lyricsRevision ?? 0;
    const held = current.track?.lyrics.revision;
    if (held !== undefined && announced > held && !(this.asked && this.asked.trackId === trackId && this.asked.revision >= announced)) {
      this.asked = { trackId, revision: announced };
      this.fetch(trackId);
    }
  }

  private fetch(trackId: string): void {
    const request = ++this.request;
    this.counters.fetches += 1;
    this.deps.getTrack(trackId).then(
      (track) => {
        if (request !== this.request || this.state.get().trackId !== trackId) return;
        this.state.set({ trackId, track, status: "ready" });
        // The answer may already be older than what the host has announced since.
        this.sync();
      },
      () => {
        if (request !== this.request || this.state.get().trackId !== trackId) return;
        const current = this.state.get();
        // Keep showing lyrics we already have; only a song with nothing to show is an error.
        if (current.track === null) this.state.set({ trackId, track: null, status: "error" });
      },
    );
  }
}
