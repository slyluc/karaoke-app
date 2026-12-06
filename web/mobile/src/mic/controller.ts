/**
 * Runs the microphone state machine against the real world: `getUserMedia`,
 * `RTCPeerConnection`, timers and the hub. All decisions are in `machine.ts`; this file
 * only carries out effects and reports what happened.
 *
 * Two rules from the contract are enforced here by construction:
 *  - `getUserMedia` is called from the tap, and always before a peer connection exists for
 *    that capture (`openPc` needs a track), so ICE candidates carry the phone's real address.
 *  - There is never more than one live capture: a new `getUserMedia` call is only made after
 *    the previous stream has been stopped (a second concurrent capture can silence the first
 *    on iOS).
 *
 * Nothing in here plays audio. The stream goes into the peer connection and nowhere else.
 */
import type { Hello, IceCandidate, IceServer, PhoneSendable, RtcIce, WsPayloads, WsType, Envelope } from "@contracts";
import { forcedCaptureError, type DebugOptions } from "../lib/debug";
import { loadConnId, saveConnId, type KeyValueStore } from "../lib/join";
import { createStore, type Store } from "../lib/store";
import { classifyCaptureError } from "./captureErrors";
import { CAPTURE_CONSTRAINTS, readReported } from "./constraints";
import { initialMicState, reduce, type IceState, type MicEffect, type MicEvent, type MicMachineState, type TimerId } from "./machine";
import { ensureLowDelayOpus } from "./sdp";

/** The part of the session the controller needs (a fake one is used in unit tests). */
export interface MicHub {
  send<K extends PhoneSendable>(type: K, payload: WsPayloads[K]): boolean;
  on<K extends WsType>(type: K, handler: (payload: WsPayloads[K], envelope: Envelope<K>) => void): () => void;
  onOpen(handler: (hello: Hello) => void): () => void;
  onDown(handler: () => void): () => void;
}

export interface MicControllerDeps {
  hub: MicHub;
  /** `navigator.mediaDevices.getUserMedia`, bound; null when the browser has none. */
  getUserMedia: ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | null;
  createPeerConnection: (config: RTCConfiguration) => RTCPeerConnection;
  storage: KeyValueStore;
  /** `window.isSecureContext` */
  secure: boolean;
  debug?: DebugOptions;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  initial?: Partial<MicMachineState>;
}

export interface LevelReading {
  rms: number;
  peak: number;
  clipping: boolean;
  /** Receive-side delay the host measured, in milliseconds. */
  latencyMs: number | null;
  /** Local time the reading arrived; 0 when none has arrived yet. */
  at: number;
}

interface Link {
  connId: number;
  pc: RTCPeerConnection;
  sender: RTCRtpSender | null;
  /** Serialises offer/answer steps on this connection. */
  chain: Promise<void>;
  /** An offer is out and its answer has not been applied: remote candidates must wait. */
  awaitingAnswer: boolean;
  offerSent: boolean;
  localIce: RtcIce[];
  remoteIce: Array<IceCandidate | null>;
  closed: boolean;
}

const NO_LEVEL: LevelReading = { rms: 0, peak: 0, clipping: false, latencyMs: null, at: 0 };

function toRtcIceServer(server: IceServer): RTCIceServer {
  const out: RTCIceServer = { urls: server.urls };
  if (server.username !== null) out.username = server.username;
  if (server.credential !== null) out.credential = server.credential;
  return out;
}

function toWireCandidate(candidate: RTCIceCandidate): IceCandidate {
  return {
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid ?? null,
    sdpMLineIndex: candidate.sdpMLineIndex ?? null,
    usernameFragment: candidate.usernameFragment ?? null,
  };
}

function stopStream(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      /* already stopped */
    }
  }
}

export class MicController {
  readonly state: Store<MicMachineState>;
  readonly level: Store<LevelReading> = createStore<LevelReading>(NO_LEVEL);
  /** Local time at which the host connection last came up; 0 while it is not up. */
  readonly connectedAt: Store<number> = createStore<number>(0);
  /**
   * The capture stream while there is one. Pitch detection listens to this same stream:
   * nothing else may call `getUserMedia`.
   */
  readonly stream: Store<MediaStream | null> = createStore<MediaStream | null>(null);
  /** Counts for tests and the diagnostics readout. */
  readonly counters = { getUserMediaCalls: 0, peerConnections: 0, offers: 0 };

  private readonly deps: MicControllerDeps;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly unsubscribe: Array<() => void> = [];
  private readonly timers = new Map<TimerId, unknown>();
  private readonly queue: MicEvent[] = [];
  private draining = false;

  private captured: MediaStream | null = null;
  private track: MediaStreamTrack | null = null;
  private captureGeneration = 0;
  private link: Link | null = null;
  private iceServers: RTCIceServer[] = [];
  private clientId: string | null = null;
  private debugTriggered = false;

  constructor(deps: MicControllerDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.setTimer = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimeout ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.state = createStore<MicMachineState>(initialMicState(deps.initial));

    const hub = deps.hub;
    this.unsubscribe.push(
      hub.onOpen((hello) => {
        this.clientId = hello.clientId;
        this.iceServers = hello.iceServers.map(toRtcIceServer);
        this.dispatch({
          type: "HUB_OPEN",
          hostConnected: hello.room.hostConnected,
          hostEpoch: hello.room.hostEpoch,
          connIdFloor: loadConnId(deps.storage, hello.clientId),
        });
      }),
      hub.onDown(() => this.dispatch({ type: "HUB_CLOSED" })),
      hub.on("room.state", (room) => this.dispatch({ type: "ROOM", hostConnected: room.hostConnected, hostEpoch: room.hostEpoch })),
      hub.on("rtc.answer", (answer) => {
        if (this.deps.debug?.has("score-only")) return; // test hook: as if the host never answered
        this.dispatch({ type: "ANSWER", connId: answer.connId, sdp: answer.sdp });
      }),
      hub.on("rtc.ice", (ice) => this.dispatch({ type: "REMOTE_ICE", connId: ice.connId, candidate: ice.candidate })),
      hub.on("rtc.hangup", (hangup, envelope) =>
        this.dispatch({ type: "HANGUP", connId: hangup.connId, reason: hangup.reason, fromServer: envelope.from === "server" }),
      ),
      hub.on("error", (error) => this.dispatch({ type: "HUB_ERROR", code: error.code, replyTo: error.replyTo })),
      hub.on("mic.level", (level) => {
        if (this.deps.debug?.has("level-stale")) return;
        this.level.set({ ...level, at: this.now() });
      }),
    );
  }

  // ------------------------------------------------------------------ what the screens call

  /** Turn the microphone on. Must be called directly from a tap: it opens the permission prompt. */
  enable(): void {
    this.dispatch({ type: "USER_ENABLE" });
  }

  disable(): void {
    this.dispatch({ type: "USER_DISABLE" });
    this.level.set(NO_LEVEL);
  }

  /** "Tap to resume": restart a capture the phone stopped. Must be called from a tap. */
  resume(): void {
    this.dispatch({ type: "USER_RESUME" });
  }

  setMuted(muted: boolean): void {
    this.dispatch({ type: "SET_MUTED", muted });
  }

  setHoldToTalk(on: boolean): void {
    this.dispatch({ type: "SET_HOLD_TO_TALK", on });
  }

  talk(held: boolean): void {
    this.dispatch({ type: "TALK", held });
  }

  /**
   * Compare what we believe with what the browser reports. Call when the page becomes
   * visible again: a phone can end or mute the capture, or drop the connection, while the
   * page is in the background without delivering the events.
   */
  checkHealth(): void {
    const state = this.state.get();
    const track = this.track;
    if (track && state.capture.kind === "ready") {
      if (track.readyState === "ended") this.dispatch({ type: "TRACK_ENDED" });
      else if (track.muted !== state.capture.systemMuted) this.dispatch({ type: track.muted ? "TRACK_MUTED" : "TRACK_UNMUTED" });
    }
    const link = this.link;
    if (link && !link.closed) {
      const ice = link.pc.iceConnectionState as IceState;
      if (ice !== this.state.get().ice) this.dispatch({ type: "ICE", connId: link.connId, state: ice });
    }
  }

  destroy(): void {
    for (const off of this.unsubscribe.splice(0)) off();
    for (const handle of this.timers.values()) this.clearTimer(handle);
    this.timers.clear();
    this.closePc();
    this.releaseCapture();
  }

  // ------------------------------------------------------------------ diagnostics (tests, debug readout)

  /** The live capture track, for inspection only. */
  get captureTrack(): MediaStreamTrack | null {
    return this.track;
  }

  get peerConnection(): RTCPeerConnection | null {
    return this.link?.pc ?? null;
  }

  /** Development hook: behave as if the browser had reported this. */
  debugSimulate(what: "track-ended" | "track-muted" | "track-unmuted" | "ice-failed" | "ice-disconnected"): void {
    switch (what) {
      case "track-ended":
        // Stopping a track does not fire `ended`; report it ourselves as the system would.
        try {
          this.track?.stop();
        } catch {
          /* already stopped */
        }
        this.dispatch({ type: "TRACK_ENDED" });
        break;
      case "track-muted":
        this.dispatch({ type: "TRACK_MUTED" });
        break;
      case "track-unmuted":
        this.dispatch({ type: "TRACK_UNMUTED" });
        break;
      case "ice-failed":
      case "ice-disconnected":
        if (this.link) {
          this.dispatch({ type: "ICE", connId: this.link.connId, state: what === "ice-failed" ? "failed" : "disconnected" });
        }
        break;
    }
  }

  // ------------------------------------------------------------------ the event loop

  dispatch(event: MicEvent): void {
    this.queue.push(event);
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift() as MicEvent;
        const before = this.state.get();
        const { state, effects } = reduce(before, next);
        if (state.phase === "connected" && before.phase !== "connected") this.connectedAt.set(this.now());
        else if (state.phase !== "connected" && before.phase === "connected") this.connectedAt.set(0);
        this.state.set(state);
        for (const effect of effects) this.run(effect);
      }
    } finally {
      this.draining = false;
    }
    this.maybeTriggerDebugScenario();
  }

  private run(effect: MicEffect): void {
    switch (effect.type) {
      case "acquire":
        this.acquire();
        break;
      case "releaseCapture":
        this.releaseCapture();
        break;
      case "openPc":
        this.openPc(effect.connId);
        break;
      case "restartIce":
        if (this.link && this.link.connId === effect.connId) this.negotiate(this.link, true);
        break;
      case "closePc":
        this.closePc();
        break;
      case "applyAnswer":
        this.applyAnswer(effect.connId, effect.sdp);
        break;
      case "addRemoteIce":
        this.addRemoteIce(effect.connId, effect.candidate);
        break;
      case "replaceTrack":
        this.replaceTrack();
        break;
      case "sendHangup":
        this.deps.hub.send("rtc.hangup", { connId: effect.connId, reason: effect.reason });
        break;
      case "publish":
        if (this.deps.debug?.has("room-full") && effect.payload.status !== "off") {
          // Test hook: answer as the hub does when all slots are taken.
          this.setTimer(() => this.dispatch({ type: "HUB_ERROR", code: "ROOM_FULL", replyTo: "mic.state" }), 0);
          break;
        }
        this.deps.hub.send("mic.state", effect.payload);
        break;
      case "setTrackEnabled":
        if (this.track) this.track.enabled = effect.enabled;
        break;
      case "startTimer": {
        const existing = this.timers.get(effect.id);
        if (existing !== undefined) this.clearTimer(existing);
        const id = effect.id;
        this.timers.set(
          id,
          this.setTimer(() => {
            this.timers.delete(id);
            this.dispatch({ type: "TIMER", id });
          }, effect.ms),
        );
        break;
      }
      case "cancelTimer": {
        const handle = this.timers.get(effect.id);
        if (handle !== undefined) this.clearTimer(handle);
        this.timers.delete(effect.id);
        break;
      }
    }
  }

  // ------------------------------------------------------------------ capture

  private acquire(): void {
    const generation = ++this.captureGeneration;
    const fail = (error: unknown) => {
      if (generation !== this.captureGeneration) return;
      this.dispatch({ type: "CAPTURE_FAILED", error: classifyCaptureError(error, { secure: this.deps.secure }) });
    };

    const debug = this.deps.debug;
    if (debug?.has("mic-prompt")) return; // the prompt is never answered
    const forced = debug ? forcedCaptureError(debug) : null;
    if (forced) {
      this.setTimer(() => fail({ name: forced }), 250);
      return;
    }

    const getUserMedia = this.deps.getUserMedia;
    if (!getUserMedia) {
      this.setTimer(() => fail({ name: "TypeError" }), 0);
      return;
    }

    let pending: Promise<MediaStream>;
    try {
      this.counters.getUserMediaCalls += 1;
      pending = getUserMedia({ audio: { ...CAPTURE_CONSTRAINTS }, video: false });
    } catch (error) {
      this.setTimer(() => fail(error), 0);
      return;
    }
    pending.then((stream) => {
      if (generation !== this.captureGeneration) {
        stopStream(stream); // turned off (or restarted) while the prompt was open
        return;
      }
      this.adopt(stream);
    }, fail);
  }

  private adopt(stream: MediaStream): void {
    const track = stream.getAudioTracks()[0];
    if (!track) {
      stopStream(stream);
      this.dispatch({ type: "CAPTURE_FAILED", error: "missing" });
      return;
    }
    this.captured = stream;
    this.track = track;
    try {
      // Tells the encoder this is singing, not speech to be cleaned up.
      if ("contentHint" in track) track.contentHint = "music";
    } catch {
      /* not supported: harmless */
    }
    track.addEventListener("ended", () => {
      if (this.track === track) this.dispatch({ type: "TRACK_ENDED" });
    });
    track.addEventListener("mute", () => {
      if (this.track === track) this.dispatch({ type: "TRACK_MUTED" });
    });
    track.addEventListener("unmute", () => {
      if (this.track === track) this.dispatch({ type: "TRACK_UNMUTED" });
    });

    let settings: MediaTrackSettings | null = null;
    try {
      settings = track.getSettings();
    } catch {
      settings = null;
    }
    this.dispatch({ type: "CAPTURE_OK", constraints: readReported(settings), systemMuted: track.muted === true });
    // Only now, with the capture accepted, may anything else listen to it.
    if (this.captured === stream) this.stream.set(stream);
  }

  private releaseCapture(): void {
    this.captureGeneration += 1;
    const stream = this.captured;
    this.captured = null;
    this.track = null;
    this.stream.set(null);
    stopStream(stream);
  }

  // ------------------------------------------------------------------ peer connection

  private openPc(connId: number): void {
    this.closePc();
    const track = this.track;
    const stream = this.captured;
    if (!track || !stream) {
      this.dispatch({ type: "NEGOTIATION_FAILED", connId });
      return;
    }
    if (this.clientId) saveConnId(this.deps.storage, this.clientId, connId);

    let pc: RTCPeerConnection;
    try {
      this.counters.peerConnections += 1;
      pc = this.deps.createPeerConnection({ iceServers: this.iceServers });
    } catch (error) {
      console.warn("could not create a peer connection", error);
      this.dispatch({ type: "NEGOTIATION_FAILED", connId });
      return;
    }

    const link: Link = {
      connId,
      pc,
      sender: null,
      chain: Promise.resolve(),
      awaitingAnswer: false,
      offerSent: false,
      localIce: [],
      remoteIce: [],
      closed: false,
    };
    this.link = link;

    try {
      // One audio track, phone to host only.
      link.sender = pc.addTransceiver(track, { direction: "sendonly", streams: [stream] }).sender;
    } catch {
      link.sender = pc.addTrack(track, stream);
    }

    pc.onicecandidate = (event) => {
      if (link.closed) return;
      const candidate = event.candidate && event.candidate.candidate !== "" ? toWireCandidate(event.candidate) : null;
      const message: RtcIce = { connId, candidate };
      if (link.offerSent) this.deps.hub.send("rtc.ice", message);
      else link.localIce.push(message); // never ahead of the offer it belongs to
    };
    pc.oniceconnectionstatechange = () => {
      if (link.closed) return;
      this.dispatch({ type: "ICE", connId, state: pc.iceConnectionState as IceState });
    };

    this.negotiate(link, false);
  }

  private negotiate(link: Link, iceRestart: boolean): void {
    link.chain = link.chain
      .then(async () => {
        if (link.closed) return;
        const pc = link.pc;
        link.awaitingAnswer = true;
        const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : {});
        if (link.closed) return;
        await pc.setLocalDescription(offer);
        if (link.closed) return;
        const sdp = pc.localDescription?.sdp ?? offer.sdp ?? "";
        this.counters.offers += 1;
        this.deps.hub.send("rtc.offer", { connId: link.connId, sdp, iceRestart });
        link.offerSent = true;
        for (const message of link.localIce.splice(0)) this.deps.hub.send("rtc.ice", message);
      })
      .catch((error) => {
        if (link.closed) return;
        console.warn("offer failed", error);
        this.dispatch({ type: "NEGOTIATION_FAILED", connId: link.connId });
      });
  }

  private applyAnswer(connId: number, sdp: string): void {
    const link = this.link;
    if (!link || link.connId !== connId) return;
    link.chain = link.chain
      .then(async () => {
        if (link.closed) return;
        const pc = link.pc;
        if (pc.signalingState !== "have-local-offer") return; // a duplicate or late answer
        try {
          await pc.setRemoteDescription({ type: "answer", sdp: ensureLowDelayOpus(sdp) });
        } catch (error) {
          if (link.closed || pc.signalingState !== "have-local-offer") throw error;
          // Our low-delay edit was not accepted: use the host's answer exactly as sent.
          await pc.setRemoteDescription({ type: "answer", sdp });
        }
        if (link.closed) return;
        link.awaitingAnswer = false;
        for (const candidate of link.remoteIce.splice(0)) await this.addCandidate(link, candidate);
      })
      .catch((error) => {
        if (link.closed) return;
        console.warn("answer could not be applied", error);
        this.dispatch({ type: "NEGOTIATION_FAILED", connId: link.connId });
      });
  }

  private addRemoteIce(connId: number, candidate: IceCandidate | null): void {
    const link = this.link;
    if (!link || link.connId !== connId) return;
    if (link.awaitingAnswer) {
      link.remoteIce.push(candidate);
      return;
    }
    void this.addCandidate(link, candidate);
  }

  private async addCandidate(link: Link, candidate: IceCandidate | null): Promise<void> {
    if (link.closed) return;
    try {
      if (candidate === null) await link.pc.addIceCandidate();
      else await link.pc.addIceCandidate(candidate);
    } catch {
      /* a candidate from an earlier ICE generation, or an end-of-candidates form this browser rejects */
    }
  }

  private replaceTrack(): void {
    const link = this.link;
    const track = this.track;
    if (!link || !track) return;
    const sender = link.sender;
    if (!sender) return;
    sender.replaceTrack(track).catch((error) => {
      if (link.closed) return;
      console.warn("could not swap the capture track", error);
      // Start over with a new connection rather than stay silent.
      this.dispatch({ type: "HANGUP", connId: link.connId, reason: "replace_failed", fromServer: false });
    });
  }

  private closePc(): void {
    const link = this.link;
    if (!link) return;
    this.link = null;
    link.closed = true;
    link.pc.onicecandidate = null;
    link.pc.oniceconnectionstatechange = null;
    try {
      link.pc.close();
    } catch {
      /* already closed */
    }
  }

  // ------------------------------------------------------------------ test hooks

  private maybeTriggerDebugScenario(): void {
    const debug = this.deps.debug;
    if (!debug || this.debugTriggered || this.state.get().phase !== "connected") return;
    const scenario = debug.has("track-ended") ? "track-ended" : debug.has("track-muted") ? "track-muted" : null;
    if (!scenario) return;
    this.debugTriggered = true;
    this.setTimer(() => this.debugSimulate(scenario), 1200);
  }
}
