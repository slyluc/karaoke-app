/**
 * The player's controller: one framework-free object that owns the hub connection, the
 * audio engine and every feature module. React only renders the store and calls methods on this.
 */
import { HubClient, hubUrl, type MixerState, type PlaybackState } from "@contracts";
import { api as defaultApi, pageToken, type Api } from "../api/rest";
import { AudioEngine } from "../audio/engine";
import { MicBus } from "../audio/micBus";
import { restoreMixer } from "../audio/mixerState";
import { createStore, type Store } from "../lib/store";
import { GuardFeature } from "./guardFeature";
import { describeError, errorSentence } from "../lib/messages";
import { Notices, type Core, type NotifyOptions } from "./core";
import { EditorFeature } from "./editorFeature";
import { LibraryFeature } from "./libraryFeature";
import { MicFeature } from "./micFeature";
import { MixerFeature } from "./mixerFeature";
import { PlaybackFeature } from "./playbackFeature";
import { QueueFeature } from "./queueFeature";
import { RemoteFeature } from "./remoteFeature";
import { ScoreFeature } from "./scoreFeature";
import { initialState, type AppState, type AudioView, type NoticeKind } from "./state";

export interface ControllerOptions {
  api?: Api;
  /** WebSocket URL of the hub without a query string. Defaults to this page's origin. */
  hubUrl?: string;
  engine?: AudioEngine;
}

const CLIENT_ID_KEY = "karaoke.player.clientId";

/** The states the hub replays to a host right after `hello` (its own last published ones). */
interface Replay {
  playback?: PlaybackState;
  mixer?: MixerState;
}

export class PlayerController implements Core {
  readonly store: Store<AppState>;
  readonly hub: HubClient<"host">;
  readonly api: Api;
  readonly engine: AudioEngine;
  readonly micBus: MicBus;
  readonly library: LibraryFeature;
  readonly playback: PlaybackFeature;
  readonly mixer: MixerFeature;
  readonly mics: MicFeature;
  readonly guard: GuardFeature;
  readonly queue: QueueFeature;
  readonly remote: RemoteFeature;
  readonly editor: EditorFeature;
  readonly scoring: ScoreFeature;

  private readonly notices: Notices;
  private offs: Array<() => void> = [];
  private started = false;
  /** Non-null between `hello` and the `queue.state` that ends the hub's replay. */
  private replay: Replay | null = null;
  private joins = 0;

  constructor(options: ControllerOptions = {}) {
    this.store = createStore<AppState>(initialState());
    this.api = options.api ?? defaultApi;
    this.notices = new Notices(this.store);
    this.engine = options.engine ?? new AudioEngine();
    this.micBus = new MicBus(this.engine.ctx, this.engine.master);
    this.hub = new HubClient<"host">({
      url: options.hubUrl ?? hubUrl(),
      role: "host",
      token: pageToken() ?? undefined,
      name: "Karaoke screen",
      storageKey: CLIENT_ID_KEY,
    });
    this.library = new LibraryFeature(this);
    this.playback = new PlaybackFeature(this);
    this.mixer = new MixerFeature(this);
    this.mics = new MicFeature(this, this.mixer);
    this.guard = new GuardFeature(this);
    this.queue = new QueueFeature(this, this.playback);
    this.remote = new RemoteFeature(this, this.playback, this.mixer, this.queue);
    this.editor = new EditorFeature(this, this.playback, this.queue);
    this.scoring = new ScoreFeature(this, this.playback, this.queue);
  }

  /** Connect and start every feature. Safe to call once. */
  start(): void {
    if (this.started) return;
    this.started = true;
    const { hub, store, engine } = this;

    this.setAudio({ contextState: engine.ctx.state, sampleRate: engine.ctx.sampleRate });
    engine.onContextState = (state) => {
      this.setAudio({ contextState: state });
      if (state !== "running" && store.get().audio.started) {
        // The browser took the sound away (device change, sleep). One click brings it back.
        this.notify("warn", "The sound was paused by the browser.", {
          key: "audio-suspended",
          sticky: true,
          actionLabel: "Turn sound back on",
          action: () => void this.startAudio(),
        });
      } else if (state === "running") {
        this.dismissNotice("audio-suspended");
      }
    };

    this.offs.push(
      hub.onStatus((status) => store.set({ hubStatus: status, hubFatal: hub.fatalCode })),
      hub.on("hello", (hello) => {
        store.set({ hostClientId: hello.clientId, room: hello.room, hubFatal: null });
        this.replay = {};
        // The join link carries the room token, which is new whenever the server restarts.
        void this.loadSession();
      }),
      // A host never receives these in normal operation (they go to "everyone else"):
      // seeing them means the hub is replaying what the previous host page last published.
      hub.on("playback.state", (state) => {
        if (this.replay) this.replay.playback = state;
      }),
      hub.on("mixer.state", (state) => {
        if (this.replay) this.replay.mixer = state;
      }),
      hub.on("room.state", (room) => store.set({ room })),
      hub.on("mic.panic", (_payload, envelope) => this.panic(envelope.from)),
      hub.on("queue.state", (queue) => {
        store.set({ queue: queue.items });
        // The hub sends hello, then the cached states, then queue.state: the replay is over.
        if (this.replay) {
          const replay = this.replay;
          this.replay = null;
          this.onJoined(replay);
        }
      }),
      hub.on("error", (error) => {
        if (error.code === "HOST_REPLACED" || error.code === "CLIENT_REPLACED" || error.code === "FORBIDDEN") {
          this.playback.pause();
          void engine.ctx.suspend();
          store.set({ hubFatal: error.code });
          return;
        }
        // Errors that answer something this screen sent: say it in plain words.
        const friendly = describeError({ code: error.code, details: {} });
        this.notify("error", friendly.advice ? `${friendly.title} ${friendly.advice}` : friendly.title, { key: `hub-error-${error.code}` });
      }),
    );

    this.library.onTrackDeleted = (trackId) => {
      if (this.playback.view.trackId === trackId) {
        this.playback.stop();
        this.notify("info", "The song on stage was deleted from the library.");
      }
    };

    this.library.onTrackUpdated = (trackId) => void this.playback.refreshTrack(trackId);

    this.mixer.start();
    this.mics.start();
    this.guard.start();
    this.playback.start();
    this.queue.start();
    this.remote.start();
    this.editor.start();
    this.scoring.start();
    this.library.start();
    hub.connect();
  }

  /** Resume audio. Call from the Start button: browsers only allow sound after a click or key press. */
  async startAudio(): Promise<void> {
    try {
      await this.engine.start();
      this.setAudio({ started: true, contextState: this.engine.ctx.state, sampleRate: this.engine.ctx.sampleRate });
    } catch {
      this.notify("error", "The browser would not start the sound. Click Start again.", { key: "audio-start" });
    }
  }

  /** Fetch how phones join (QR codes and links). Safe to call any time. */
  async loadSession(): Promise<void> {
    try {
      const session = await this.api.session();
      this.store.set({ session, sessionError: null });
    } catch (error) {
      this.store.set({ sessionError: errorSentence(error) });
    }
  }

  /**
   * Panic mute: every microphone off at once. `from` is "screen" for the button on this page,
   * or the clientId of the phone that sent `mic.panic`.
   */
  panic(from: string): void {
    const muted = this.mixer.panic();
    const phone = this.store.get().room?.phones.find((p) => p.clientId === from);
    const who = from === "screen" ? "" : ` by ${phone?.name ?? "a phone"}`;
    this.notify("warn", muted > 0 ? `All microphones were muted${who}.` : `Mute-all was pressed${who}, but no microphone is connected.`, {
      key: "panic",
      sticky: muted > 0,
      ...(muted > 0 ? { actionLabel: "Unmute everyone", action: () => this.mixer.unmuteAll() } : {}),
    });
  }

  /** How many times this page has joined the hub (1 = the first connection since it loaded). */
  get joinCount(): number {
    return this.joins;
  }

  /** Take over as the karaoke screen again after another page replaced this one. */
  reconnect(): void {
    this.store.set({ hubFatal: null });
    void this.startAudio();
    this.hub.connect();
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) off();
    this.library.dispose();
    this.scoring.dispose();
    this.editor.dispose();
    this.remote.dispose();
    this.queue.dispose();
    this.playback.dispose();
    this.mics.dispose();
    this.guard.dispose();
    this.mixer.dispose();
    this.engine.onContextState = null;
    this.hub.close();
    this.notices.dispose();
    this.started = false;
  }

  // ------------------------------------------------------------------ Core

  notify(kind: NoticeKind, text: string, options?: NotifyOptions): number {
    return this.notices.notify(kind, text, options);
  }

  dismissNotice(idOrKey: number | string): void {
    this.notices.dismiss(idOrKey);
  }

  // ------------------------------------------------------------------ internals

  /**
   * Runs after every successful (re)connection, once the hub has finished replaying.
   * The host owns playback and mixer state, so it always publishes fresh copies:
   * the hub may have restarted and lost its cache, and phones need the truth either way.
   */
  private onJoined(replay: Replay): void {
    this.joins += 1;
    if (this.joins === 1) this.restore(replay);
    this.mixer.publish();
    this.playback.publish();
  }

  /**
   * First connection after the page loaded: if the hub replayed states, a previous host
   * page was running (this is a reload). Put the mixer back, put the song back on stage at
   * its position, paused, and let `onJoined` publish the fresh states straight away.
   * Later reconnections never restore: by then the state of this page is the truth.
   */
  private restore(replay: Replay): void {
    if (replay.mixer) {
      const { mixer, rememberedMics } = restoreMixer(replay.mixer);
      // Microphone strips come back when the phones re-offer; their settings wait for them.
      this.mics.remember(rememberedMics);
      this.mixer.commit({ ...mixer, mics: this.mixer.state.mics });
    }
    const previous = replay.playback;
    if (previous && previous.trackId && previous.status !== "idle" && this.playback.view.trackId === null) {
      // A playing song comes back paused at the last published position (at most a second old).
      void this.playback.loadTrack(previous.trackId, { autoplay: false, positionSec: previous.positionSec });
    }
  }

  private setAudio(patch: Partial<AudioView>): void {
    this.store.set((state) => ({ audio: { ...state.audio, ...patch } }));
  }
}
