/**
 * Phone microphones. The host is the answerer (contracts/README.md section 5):
 *
 * - `rtc.offer` -> one RTCPeerConnection per phone, answered with low-delay Opus settings
 *   munged into the SDP that is sent back.
 * - `connId` rules through `ConnBook`: stale messages are ignored, an offer on the current
 *   connId renegotiates (ICE restart), a higher connId replaces the connection.
 * - Each remote stream is attached to a muted <audio> element AND to Web Audio. Without the
 *   element Chrome delivers silence to the Web Audio graph. `jitterBufferTarget` is left alone.
 * - Meters are read 25 times a second; every phone gets `mic.level` 5 times a second with
 *   the level the host hears and the receive delay measured with `getStats()`.
 * - A connection is torn down on `rtc.hangup`, when the phone leaves `room.state`, and when
 *   the hub connection drops (the hub tells the phones the host left; they re-offer later).
 */
import type { Envelope, IceCandidate, MicChannel, MixerState, RoomState, RtcHangup, RtcIce, RtcOffer } from "@contracts";
import { LevelWindow, SILENT, type Level } from "../audio/levels";
import { addMic, removeMic } from "../audio/mixerState";
import { ConnBook } from "../rtc/connBook";
import { mungeAnswerSdp } from "../rtc/sdp";
import type { Core } from "./core";
import type { MixerFeature } from "./mixerFeature";
import type { MicView } from "./state";

const METER_MS = 40;
/** `mic.level` goes out every fifth meter tick: 5 times a second. */
const LEVEL_EVERY = 5;
const STATS_MS = 500;
const CLIP_LEVEL = 0.98;

interface Peer {
  /** Counts peer connections created on this page, so tests can tell "same connection" from "new one". */
  serial: number;
  clientId: string;
  connId: number;
  pc: RTCPeerConnection;
  /** Muted element that keeps Chrome pulling the remote stream. */
  audio: HTMLAudioElement | null;
  streamId: string | null;
  remoteReady: boolean;
  pendingIce: RTCIceCandidateInit[];
  /** Serialises offer handling for this connection. */
  chain: Promise<void>;
  window: LevelWindow;
  level: Level;
  latencyMs: number | null;
  stats: { delay: number; emitted: number; packets: number; at: number } | null;
}

function toCandidateInit(candidate: IceCandidate): RTCIceCandidateInit {
  return {
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid,
    sdpMLineIndex: candidate.sdpMLineIndex,
    usernameFragment: candidate.usernameFragment,
  };
}

function toWireCandidate(candidate: RTCIceCandidate): IceCandidate {
  return {
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid,
    sdpMLineIndex: candidate.sdpMLineIndex,
    usernameFragment: candidate.usernameFragment ?? null,
  };
}

export class MicFeature {
  private readonly book = new ConnBook();
  private readonly peers = new Map<string, Peer>();
  /** Settings of microphones that went away, so a phone that returns finds its strip as it left it. */
  private readonly remembered = new Map<string, MicChannel>();
  private offs: Array<() => void> = [];
  private meterTimer: ReturnType<typeof setInterval> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private meterTick = 0;
  private peerSerial = 0;

  constructor(
    private readonly core: Core,
    private readonly mixer: MixerFeature,
  ) {}

  start(): void {
    const { hub } = this.core;
    this.offs.push(
      hub.on("rtc.offer", (offer, envelope) => this.onOffer(offer, envelope)),
      hub.on("rtc.ice", (ice, envelope) => this.onIce(ice, envelope)),
      hub.on("rtc.hangup", (hangup, envelope) => this.onHangup(hangup, envelope)),
      hub.on("room.state", (room) => this.onRoom(room)),
      hub.on("hello", (hello) => this.onRoom(hello.room)),
      hub.onStatus((status) => {
        // Signalling is gone: the hub has told every phone that the host left.
        if (status !== "open") this.closeAll();
      }),
    );
    this.meterTimer = setInterval(() => this.meter(), METER_MS);
    this.statsTimer = setInterval(() => void this.pollStats(), STATS_MS);
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) off();
    if (this.meterTimer) clearInterval(this.meterTimer);
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.meterTimer = this.statsTimer = null;
    this.closeAll();
  }

  /** The level the host currently hears from a phone (for on-screen meters, read per frame). */
  level(clientId: string): Level {
    return this.peers.get(clientId)?.level ?? SILENT;
  }

  /** Seed the memory of microphone settings (from the mixer state the hub replays after a reload). */
  remember(mics: Record<string, MicChannel>): void {
    for (const [id, channel] of Object.entries(mics)) this.remembered.set(id, channel);
  }

  // ------------------------------------------------------------------ signalling

  private onOffer(offer: RtcOffer, envelope: Envelope<"rtc.offer">): void {
    const clientId = envelope.from;
    const decision = this.book.onOffer(clientId, offer.connId);
    if (decision.action === "ignore") return;

    let peer = this.peers.get(clientId);
    if (decision.action === "new" || !peer) {
      if (peer) this.closePeer(peer, { keepBook: true });
      try {
        peer = this.createPeer(clientId, offer.connId);
      } catch {
        this.book.forget(clientId);
        this.core.notify("warn", "This TV browser cannot receive phone microphones here. Try the HTTPS TV link or use another browser.", { key: "tv-microphone-support" });
        this.core.hub.send("rtc.hangup", { connId: offer.connId, reason: "host_error" }, clientId);
        return;
      }
    }
    this.ensureChannel(clientId);
    const target = peer;
    // Candidates that follow this offer belong to it: hold them until it has been applied
    // (on an ICE restart they carry new credentials the old description does not know).
    target.remoteReady = false;
    // One negotiation at a time per connection; a later offer waits for the earlier answer.
    target.chain = target.chain.then(() => this.negotiate(target, offer.sdp));
  }

  private async negotiate(peer: Peer, sdp: string): Promise<void> {
    const { clientId, connId, pc } = peer;
    const current = () => this.peers.get(clientId) === peer && this.book.isCurrent(clientId, connId);
    try {
      if (!current()) return;
      await pc.setRemoteDescription({ type: "offer", sdp });
      peer.remoteReady = true;
      for (const candidate of peer.pendingIce.splice(0)) await pc.addIceCandidate(candidate).catch(() => undefined);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (!current()) return;
      // The phone applies the munged answer (ptime 10, no DTX, mono); see rtc/sdp.ts.
      this.core.hub.send("rtc.answer", { connId, sdp: mungeAnswerSdp(answer.sdp ?? "") }, clientId);
    } catch (error) {
      if (!current()) return;
      console.warn("[karaoke] could not answer a microphone offer:", error);
      this.core.hub.send("rtc.hangup", { connId, reason: "host_error" }, clientId);
      this.closePeer(peer);
    }
  }

  private onIce(ice: RtcIce, envelope: Envelope<"rtc.ice">): void {
    const clientId = envelope.from;
    if (!this.book.acceptsIce(clientId, ice.connId)) return;
    const peer = this.peers.get(clientId);
    if (!peer || ice.candidate === null) return; // null only marks the end of the phone's candidates
    const init = toCandidateInit(ice.candidate);
    if (!peer.remoteReady) peer.pendingIce.push(init);
    else void peer.pc.addIceCandidate(init).catch(() => undefined);
  }

  private onHangup(hangup: RtcHangup, envelope: Envelope<"rtc.hangup">): void {
    const clientId = envelope.from;
    const decision = this.book.onHangup(clientId, hangup.connId);
    const peer = this.peers.get(clientId);
    if (decision === "close" && peer) this.closePeer(peer, { keepBook: true });
    this.syncChannels();
  }

  private onRoom(room: RoomState): void {
    const present = new Set(room.phones.map((phone) => phone.clientId));
    for (const peer of [...this.peers.values()]) {
      if (!present.has(peer.clientId)) {
        this.closePeer(peer);
        this.book.forget(peer.clientId);
      }
    }
    this.syncChannels(room);
  }

  // ------------------------------------------------------------------ peer connections

  private createPeer(clientId: string, connId: number): Peer {
    const { hub, store } = this.core;
    const iceServers = (hub.hello?.iceServers ?? []).map((server) => ({
      urls: server.urls,
      ...(server.username ? { username: server.username } : {}),
      ...(server.credential ? { credential: server.credential } : {}),
    }));
    const pc = new RTCPeerConnection({ iceServers });
    const peer: Peer = {
      serial: ++this.peerSerial,
      clientId,
      connId,
      pc,
      audio: null,
      streamId: null,
      remoteReady: false,
      pendingIce: [],
      chain: Promise.resolve(),
      window: new LevelWindow(),
      level: SILENT,
      latencyMs: null,
      stats: null,
    };
    this.peers.set(clientId, peer);

    pc.onicecandidate = (event) => {
      if (this.peers.get(clientId) !== peer) return;
      hub.send("rtc.ice", { connId, candidate: event.candidate ? toWireCandidate(event.candidate) : null }, clientId);
    };
    pc.ontrack = (event) => {
      if (this.peers.get(clientId) !== peer || event.track.kind !== "audio") return;
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      void this.attach(peer, stream);
    };
    pc.onconnectionstatechange = () => {
      if (this.peers.get(clientId) !== peer) return;
      this.setView(clientId, { connection: pc.connectionState });
    };

    store.set((state) => ({
      mics: {
        ...state.mics,
        [clientId]: { clientId, connId, connection: pc.connectionState, hasAudio: false, latencyMs: null, packetsPerSec: null },
      },
    }));
    return peer;
  }

  private async attach(peer: Peer, stream: MediaStream): Promise<void> {
    const { micBus, store } = this.core;
    if (peer.streamId === stream.id) return; // the same stream again after a renegotiation
    peer.streamId = stream.id;

    // Chrome only feeds a remote WebRTC stream into Web Audio while a media element plays it.
    // The element is muted: the sound goes to the speakers through the mixer, not through it.
    const audio = peer.audio ?? new Audio();
    audio.muted = true;
    audio.autoplay = true;
    audio.srcObject = stream;
    peer.audio = audio;
    void audio.play().catch(() => undefined);

    await micBus.ready;
    if (this.peers.get(peer.clientId) !== peer) return;
    const channel = store.get().mixer.mics[peer.clientId] ?? this.ensureChannel(peer.clientId);
    micBus.addMic(peer.clientId, stream, channel);
    this.setView(peer.clientId, { hasAudio: true });
  }

  private closePeer(peer: Peer, options: { keepBook?: boolean } = {}): void {
    const { micBus, store } = this.core;
    if (this.peers.get(peer.clientId) === peer) this.peers.delete(peer.clientId);
    if (!options.keepBook) this.book.markClosed(peer.clientId);
    peer.pc.onicecandidate = null;
    peer.pc.ontrack = null;
    peer.pc.onconnectionstatechange = null;
    try {
      peer.pc.close();
    } catch {
      /* already closed */
    }
    if (peer.audio) {
      peer.audio.pause();
      peer.audio.srcObject = null;
      peer.audio = null;
    }
    if (!this.peers.has(peer.clientId)) {
      micBus.removeMic(peer.clientId);
      store.set((state) => {
        if (!state.mics[peer.clientId]) return {};
        const mics = { ...state.mics };
        delete mics[peer.clientId];
        return { mics };
      });
    }
  }

  private closeAll(): void {
    for (const peer of [...this.peers.values()]) this.closePeer(peer);
    this.book.reset();
  }

  // ------------------------------------------------------------------ mixer strips

  /** Make sure this phone has a strip in the mixer; returns its settings. */
  private ensureChannel(clientId: string): MicChannel {
    const { store } = this.core;
    const existing = store.get().mixer.mics[clientId];
    if (existing) return existing;
    const next = addMic(store.get().mixer, clientId, this.remembered.get(clientId));
    this.commitMixer(next);
    return next.mics[clientId];
  }

  /**
   * A strip exists while the phone is in the room and either has a connection here or says
   * its microphone is on (it may be between two connection attempts). Otherwise it goes,
   * and its settings are remembered for when the phone returns.
   */
  private syncChannels(room: RoomState | null = this.core.store.get().room): void {
    const { store } = this.core;
    let mixer = store.get().mixer;
    const phones = new Map((room?.phones ?? []).map((phone) => [phone.clientId, phone]));
    for (const clientId of Object.keys(mixer.mics)) {
      const phone = phones.get(clientId);
      const wanted = !!phone && (this.peers.has(clientId) || phone.mic === "connecting" || phone.mic === "live");
      if (!wanted) {
        this.remembered.set(clientId, mixer.mics[clientId]);
        mixer = removeMic(mixer, clientId);
      }
    }
    this.commitMixer(mixer);
  }

  /** Strips are added and removed through the mixer feature, so the engine and the phones hear about it. */
  private commitMixer(next: MixerState): void {
    this.mixer.commit(next);
  }

  // ------------------------------------------------------------------ meters and stats

  private meter(): void {
    const { micBus, hub, engine } = this.core;
    this.meterTick += 1;
    const send = this.meterTick % LEVEL_EVERY === 0 && engine.running;
    for (const peer of this.peers.values()) {
      if (!micBus.has(peer.clientId)) continue;
      const level = micBus.micLevel(peer.clientId);
      peer.level = level;
      peer.window.add(level);
      if (!send) continue;
      const windowed = peer.window.take();
      hub.send(
        "mic.level",
        { rms: windowed.rms, peak: windowed.peak, clipping: windowed.peak >= CLIP_LEVEL, latencyMs: peer.latencyMs },
        peer.clientId,
      );
    }
  }

  private async pollStats(): Promise<void> {
    for (const peer of [...this.peers.values()]) {
      if (peer.pc.connectionState !== "connected") continue;
      let report: RTCStatsReport;
      try {
        report = await peer.pc.getStats();
      } catch {
        continue;
      }
      if (this.peers.get(peer.clientId) !== peer) continue;
      report.forEach((entry: Record<string, unknown>) => {
        if (entry.type !== "inbound-rtp" || entry.kind !== "audio") return;
        const delay = Number(entry.jitterBufferDelay ?? 0);
        const emitted = Number(entry.jitterBufferEmittedCount ?? 0);
        const packets = Number(entry.packetsReceived ?? 0);
        const at = Number(entry.timestamp ?? performance.now());
        const previous = peer.stats;
        peer.stats = { delay, emitted, packets, at };

        // jitterBufferDelay / jitterBufferEmittedCount, over the last interval when possible
        // (the lifetime average reacts far too slowly to be useful on screen).
        let latencyMs: number | null = null;
        let packetsPerSec: number | null = null;
        if (previous && emitted > previous.emitted) {
          latencyMs = ((delay - previous.delay) / (emitted - previous.emitted)) * 1000;
        } else if (emitted > 0) {
          latencyMs = (delay / emitted) * 1000;
        }
        if (previous && at > previous.at) packetsPerSec = ((packets - previous.packets) / (at - previous.at)) * 1000;
        if (latencyMs !== null && Number.isFinite(latencyMs)) peer.latencyMs = Math.round(latencyMs * 10) / 10;
        this.setView(peer.clientId, {
          latencyMs: peer.latencyMs === null ? null : Math.round(peer.latencyMs),
          packetsPerSec: packetsPerSec === null || !Number.isFinite(packetsPerSec) ? null : Math.round(packetsPerSec),
        });
      });
    }
  }

  private setView(clientId: string, patch: Partial<MicView>): void {
    this.core.store.set((state) => {
      const current = state.mics[clientId];
      if (!current) return {};
      let changed = false;
      for (const key of Object.keys(patch) as Array<keyof MicView>) {
        if (current[key] !== patch[key]) changed = true;
      }
      return changed ? { mics: { ...state.mics, [clientId]: { ...current, ...patch } } } : {};
    });
  }

  /** For tests: what the host knows about each connection. */
  debug(): Record<string, { serial: number; connId: number; connection: string; remoteReady: boolean; latencyMs: number | null; level: Level }> {
    const out: ReturnType<MicFeature["debug"]> = {};
    for (const peer of this.peers.values()) {
      out[peer.clientId] = {
        serial: peer.serial,
        connId: peer.connId,
        connection: peer.pc.connectionState,
        remoteReady: peer.remoteReady,
        latencyMs: peer.latencyMs,
        level: peer.level,
      };
    }
    return out;
  }
}
