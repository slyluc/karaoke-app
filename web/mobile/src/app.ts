/**
 * Composition root: builds the long-lived objects once, outside React, and wires the
 * page-level events (visibility, network) to them.
 */
import { hubUrl } from "@contracts";
import { Library } from "./hub/library";
import { NowPlaying } from "./hub/nowPlaying";
import { formatPoints, ordinal, Scores } from "./hub/scores";
import { Session } from "./hub/session";
import { Api } from "./lib/api";
import { parseDebug, type DebugOptions } from "./lib/debug";
import { loadName, loadPrefs, readToken, safeStorage, saveName, savePrefs, setupUrl, type KeyValueStore, type Prefs } from "./lib/join";
import { assessMicSupport, detectPlatform, type MicSupport, type Platform } from "./lib/platform";
import { createStore, type Store } from "./lib/store";
import { KeyedRateLimiter } from "./lib/throttle";
import { WakeLockKeeper, type WakeLockApi, type WakeLockStatus } from "./lib/wakeLock";
import { MicController } from "./mic/controller";
import { PitchEngine, browserAudio } from "./pitch/engine";
import { PitchSender } from "./pitch/sender";
// The worklet is its own small bundle, loaded into the audio thread by the engine.
import pitchWorkletUrl from "./pitch/worklet.ts?worker&url";

export type Tab = "mic" | "remote" | "songs";

/** Mixer commands go out at most this often per control while a slider is being dragged. */
export const MIXER_SEND_INTERVAL_MS = 80;

export interface App {
  debug: DebugOptions;
  storage: KeyValueStore;
  /** The room token from the join link, or null when the link has none. */
  token: string | null;
  platform: Platform;
  support: MicSupport;
  setupUrl: string;
  api: Api;
  session: Session;
  mic: MicController;
  /** Pitch detection on the captured stream (it never plays anything). */
  pitch: PitchEngine;
  pitchSender: PitchSender;
  library: Library;
  /** The song the host has loaded, with its lyrics. */
  nowPlaying: NowPlaying;
  /** This singer's score and the results of the last song. */
  scores: Scores;
  wakeLock: Store<WakeLockStatus>;
  prefs: Store<Prefs>;
  tab: Store<Tab>;
  /** The name remembered on this device, if any. */
  rememberedName: string | null;
  join(name: string): void;
  rename(name: string): void;
  setHoldToTalk(on: boolean): void;
  /** Send a mixer value, rate-limited per path (for sliders being dragged). */
  sendMixer(path: string, value: number | boolean): void;
  /** The finger lifted: deliver the last value for this path now. */
  flushMixer(path: string): void;
}

function localStorageOrNull(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function createApp(): App {
  const debug = parseDebug(window.location.search, import.meta.env.DEV);
  const storage = safeStorage(localStorageOrNull());
  const token = debug.has("no-token") ? null : readToken(window.location.search);

  const platform = detectPlatform(debug.userAgent ?? navigator.userAgent, { maxTouchPoints: navigator.maxTouchPoints });
  const secure = debug.has("insecure") ? false : window.isSecureContext;
  const hideCapture = debug.has("inapp-ios") || debug.has("inapp-android") || debug.has("unsupported");
  const mediaDevices: MediaDevices | undefined = navigator.mediaDevices;
  const hasGetUserMedia = !hideCapture && secure && typeof mediaDevices?.getUserMedia === "function";
  const hasPeerConnection = typeof RTCPeerConnection === "function";
  const support = assessMicSupport(platform, { secure, hasGetUserMedia, hasPeerConnection });

  const api = new Api(token ?? "");
  const session = new Session({ token: token ?? "", url: hubUrl(), api, debug });

  const mic = new MicController({
    hub: session,
    getUserMedia: hasGetUserMedia && mediaDevices ? (constraints) => mediaDevices.getUserMedia(constraints) : null,
    createPeerConnection: (config) => new RTCPeerConnection(config),
    storage,
    secure,
    debug,
  });

  // ---- pitch detection: listens to the capture the microphone already holds
  const audio = browserAudio();
  const pitch: PitchEngine = new PitchEngine({
    createContext: debug.has("no-pitch") ? null : audio.createContext,
    createNode: audio.createNode,
    moduleUrl: pitchWorkletUrl,
    onBatch: (batch) => pitchSender.handleBatch(batch),
    debug,
  });
  const pitchSender: PitchSender = new PitchSender({ hub: session, mic, engine: pitch });
  // A browser that will not start audio processing by itself gets it from the next tap.
  const unlockPitch = () => {
    if (pitch.state.get() === "blocked") pitch.unlock();
  };
  for (const type of ["click", "touchend", "keydown"]) document.addEventListener(type, unlockPitch, true);

  const library = new Library(session, api);
  const nowPlaying = new NowPlaying({
    playback: session.playback,
    getTrack: (trackId) => api.getTrack(trackId),
    onTracksChanged: (handler) => session.on("tracks.changed", handler),
    onOpen: (handler) => session.onOpen(() => handler()),
  });
  const scores = new Scores({
    playback: session.playback,
    myId: () => session.me.get()?.clientId ?? null,
    onUpdate: (handler) => session.on("score.update", handler),
    onFinal: (handler) => session.on("score.final", handler),
  });
  const tab = createStore<Tab>("mic");
  // The results card is on the microphone tab; a singer looking at another tab gets a nudge.
  session.on("score.final", (final) => {
    if (tab.get() === "mic") return;
    const shown = nowPlaying.state.get().track;
    if (shown !== null && shown.id === final.trackId && shown.pitch === null) return;
    const myId = session.me.get()?.clientId ?? null;
    const mine = final.results.find((row) => row.clientId === myId);
    if (!mine) return;
    session.toast(
      final.results.length === 1
        ? `Song over: ${formatPoints(mine.total)} points. Results on the Mic tab.`
        : `Song over: you came ${ordinal(mine.rank)}. Results on the Mic tab.`,
      "good",
    );
  });

  const prefs = createStore<Prefs>(loadPrefs(storage));
  mic.setHoldToTalk(prefs.get().holdToTalk);

  // ---- keep the screen awake while the microphone is on
  const wakeLock = createStore<WakeLockStatus>("idle");
  const wakeLockApi = debug.has("no-wakelock") ? null : ((navigator as Navigator & { wakeLock?: WakeLockApi }).wakeLock ?? null);
  const keeper = new WakeLockKeeper({
    api: wakeLockApi,
    isVisible: () => document.visibilityState === "visible",
    onChange: (status) => wakeLock.set(status),
  });
  mic.state.subscribe(() => keeper.set(mic.state.get().wanted));

  // ---- coming back from the background, or the network returning
  const onVisible = () => {
    keeper.refresh();
    mic.checkHealth();
    pitch.refresh();
    session.checkAlive(2500);
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") onVisible();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) onVisible();
  });
  window.addEventListener("online", () => session.checkAlive(2500));

  const mixerLimiter = new KeyedRateLimiter<number | boolean>(
    (path, value) => session.send("mixer.command", { path, value }),
    MIXER_SEND_INTERVAL_MS,
  );

  const app: App = {
    debug,
    storage,
    token,
    platform,
    support,
    setupUrl: setupUrl(window.location.hostname),
    api,
    session,
    mic,
    pitch,
    pitchSender,
    library,
    nowPlaying,
    scores,
    wakeLock,
    prefs,
    tab,
    rememberedName: loadName(storage),
    join(name) {
      const clean = saveName(storage, name);
      if (clean === "") return;
      app.rememberedName = clean;
      session.join(clean);
    },
    rename(name) {
      const clean = saveName(storage, name);
      if (clean === "" || clean === session.me.get()?.name) return;
      app.rememberedName = clean;
      session.join(clean); // same clientId, new name
    },
    setHoldToTalk(on) {
      const next = { ...prefs.get(), holdToTalk: on };
      prefs.set(next);
      savePrefs(storage, next);
      mic.setHoldToTalk(on);
    },
    sendMixer(path, value) {
      mixerLimiter.push(path, value);
    },
    flushMixer(path) {
      mixerLimiter.flush(path);
    },
  };

  // A device that has joined before goes straight back in.
  if (token && app.rememberedName) session.join(app.rememberedName);

  if (import.meta.env.DEV) {
    (window as unknown as { __karaoke: unknown }).__karaoke = app;
  }
  return app;
}
