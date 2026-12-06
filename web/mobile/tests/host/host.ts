/**
 * Minimal host stand-in for the end-to-end tests. NOT part of the phone app and never built
 * into `dist/`. It plays the host role of contracts/README.md sections 4 and 5 just far
 * enough to exercise the phone page:
 *
 *  - joins the hub as `host` (a new page replaces the previous host, bumping `hostEpoch`);
 *  - answers every `rtc.offer`, adding the low-delay Opus settings to its answer;
 *  - attaches each remote stream to a muted <audio> element and to Web Audio, measures the
 *    level and sends `mic.level` five times a second;
 *  - applies `playback.command`, `mixer.command` and `mic.panic` and publishes the new state;
 *  - records everything it receives, for the tests to inspect through `window.host`.
 *
 * URL switches: `?answer=0` never answer; `?restarts=0` ignore ICE-restart offers;
 * `?levels=0` send no mic.level; `?lowdelay=0` leave the answer SDP untouched;
 * `?reset=1` clear the queue and publish default playback and mixer states on start.
 */
import {
  HubClient,
  hubUrl,
  livePosition,
  type AnyEnvelope,
  type HostSendable,
  type IceCandidate,
  type MicChannel,
  type MixerState,
  type PlaybackCommand,
  type PlaybackState,
  type QueueItem,
  type RtcOffer,
} from "@contracts";

const params = new URLSearchParams(window.location.search);

const options = {
  answer: params.get("answer") !== "0",
  answerRestarts: params.get("restarts") !== "0",
  levels: params.get("levels") !== "0",
  lowDelay: params.get("lowdelay") !== "0",
};

interface Peer {
  phoneId: string;
  connId: number;
  pc: RTCPeerConnection;
  audio: HTMLAudioElement;
  analyser: AnalyserNode | null;
  source: MediaStreamAudioSourceNode | null;
  pendingIce: Array<IceCandidate | null>;
  remoteSet: boolean;
  latencyMs: number | null;
  lastLevel: { rms: number; peak: number };
  /** Recent measurements, newest last (one every 50 ms, about 4 s kept). */
  history: Array<{ at: number; rms: number; peak: number }>;
}

interface LoggedEnvelope {
  type: string;
  from: string;
  payload: unknown;
  ts: number;
  /** performance.now() on arrival: for measuring gaps between messages. */
  at: number;
}

const peers = new Map<string, Peer>();
const log: LoggedEnvelope[] = [];
let queue: QueueItem[] = [];
let audioContext: AudioContext | null = null;

const hub = new HubClient<"host">({ url: hubUrl(), role: "host", name: "Host stand-in", reconnect: false });

let playback: PlaybackState = { trackId: null, status: "idle", positionSec: 0, atServerMs: Date.now(), rate: 1, lyricsRevision: 0 };
let mixer: MixerState = { stems: { instrumental: 1, lead: 0, backing: 1 }, master: 0.9, micMonitor: true, micMaster: 0.8, mics: {} };

const statusEl = document.getElementById("status") as HTMLElement;
const logEl = document.getElementById("log") as HTMLElement;

function note(text: string): void {
  logEl.textContent = `${new Date().toISOString().slice(11, 23)} ${text}\n${(logEl.textContent ?? "").slice(0, 4000)}`;
}

// ----------------------------------------------------------------------------- state publishing

function publishPlayback(patch: Partial<PlaybackState> = {}): PlaybackState {
  playback = { ...playback, atServerMs: Math.round(hub.serverNow()), ...patch };
  hub.send("playback.state", playback);
  return playback;
}

function publishMixer(patch: Partial<MixerState> = {}): MixerState {
  mixer = { ...mixer, ...patch };
  hub.send("mixer.state", mixer);
  return mixer;
}

function micChannel(phoneId: string): MicChannel {
  return mixer.mics[phoneId] ?? { gain: 1, muted: false, reverb: 0.2 };
}

function applyPlayback(command: PlaybackCommand): void {
  const now = hub.serverNow();
  const position = livePosition(playback, now);
  switch (command.action) {
    case "play":
      publishPlayback({ status: "playing", positionSec: position });
      break;
    case "pause":
      publishPlayback({ status: "paused", positionSec: position });
      break;
    case "seek":
      publishPlayback({ positionSec: command.positionSec ?? 0 });
      break;
    case "restart":
      publishPlayback({ status: "playing", positionSec: 0 });
      break;
    case "stop":
      publishPlayback({ status: "idle", trackId: null, positionSec: 0 });
      break;
    case "next": {
      const next = queue[0];
      if (next) {
        hub.send("queue.command", { action: "remove", queueId: next.queueId, trackId: null, toIndex: null });
        publishPlayback({ status: "playing", trackId: next.trackId, positionSec: 0 });
      } else {
        publishPlayback({ status: "idle", trackId: null, positionSec: 0 });
      }
      break;
    }
  }
}

function applyMixer(path: string, value: number | boolean): void {
  const parts = path.split(".");
  if (parts[0] === "stems" && typeof value === "number") {
    publishMixer({ stems: { ...mixer.stems, [parts[1]]: value } });
  } else if (path === "micMonitor" && typeof value === "boolean") {
    publishMixer({ micMonitor: value });
  } else if ((path === "master" || path === "micMaster") && typeof value === "number") {
    publishMixer({ [path]: value });
  } else if (parts[0] === "mics") {
    const channel = { ...micChannel(parts[1]), [parts[2]]: value };
    publishMixer({ mics: { ...mixer.mics, [parts[1]]: channel } });
  }
}

// ----------------------------------------------------------------------------- WebRTC answerer

/** What the contract asks the host to add to its answer. Deliberately separate from the app's own code. */
function withLowDelay(sdp: string): string {
  let out = sdp.replace(/a=fmtp:(\d+) (.*useinbandfec=1.*)\r\n/g, (line, pt: string, rest: string) => {
    const cleaned = rest
      .split(";")
      .filter((part) => !/^\s*(usedtx|stereo)=/.test(part))
      .join(";");
    return sdp.includes(`a=rtpmap:${pt} opus/`) ? `a=fmtp:${pt} ${cleaned};usedtx=0;stereo=0\r\n` : line;
  });
  if (!/a=ptime:10\r\n/.test(out)) out = out.replace(/(a=rtpmap:\d+ opus\/48000\/2\r\n)/, "$1a=ptime:10\r\n");
  return out;
}

function closePeer(phoneId: string): void {
  const peer = peers.get(phoneId);
  if (!peer) return;
  peers.delete(phoneId);
  peer.pc.onicecandidate = null;
  peer.pc.ontrack = null;
  try {
    peer.source?.disconnect();
    peer.pc.close();
  } catch {
    /* already closed */
  }
  peer.audio.remove();
}

function createPeer(phoneId: string, connId: number): Peer {
  closePeer(phoneId);
  const pc = new RTCPeerConnection({ iceServers: [] });
  // The contract's rule for hosts: a muted <audio> element as well as Web Audio.
  const audio = document.createElement("audio");
  audio.muted = true;
  audio.autoplay = true;
  document.body.appendChild(audio);

  const peer: Peer = { phoneId, connId, pc, audio, analyser: null, source: null, pendingIce: [], remoteSet: false, latencyMs: null, lastLevel: { rms: 0, peak: 0 }, history: [] };
  peers.set(phoneId, peer);

  pc.onicecandidate = (event) => {
    const candidate: IceCandidate | null = event.candidate
      ? {
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid ?? null,
          sdpMLineIndex: event.candidate.sdpMLineIndex ?? null,
          usernameFragment: event.candidate.usernameFragment ?? null,
        }
      : null;
    hub.send("rtc.ice", { connId, candidate }, phoneId);
  };
  pc.ontrack = (event) => {
    const stream = event.streams[0] ?? new MediaStream([event.track]);
    audio.srcObject = stream;
    void audio.play().catch(() => {});
    audioContext ??= new AudioContext();
    void audioContext.resume();
    peer.source = audioContext.createMediaStreamSource(stream);
    peer.analyser = audioContext.createAnalyser();
    peer.analyser.fftSize = 2048;
    peer.source.connect(peer.analyser); // measured, never connected to the speakers
  };
  pc.oniceconnectionstatechange = () => note(`${phoneId} #${connId} ice ${pc.iceConnectionState}`);
  return peer;
}

async function onOffer(phoneId: string, offer: RtcOffer): Promise<void> {
  const existing = peers.get(phoneId);
  if (existing && offer.connId < existing.connId) return; // stale
  if (!options.answer) return;
  if (offer.iceRestart && !options.answerRestarts) return;

  let peer = existing;
  if (!peer || peer.connId !== offer.connId || peer.pc.signalingState === "closed") peer = createPeer(phoneId, offer.connId);
  if (!mixer.mics[phoneId]) publishMixer({ mics: { ...mixer.mics, [phoneId]: micChannel(phoneId) } });

  const pc = peer.pc;
  await pc.setRemoteDescription({ type: "offer", sdp: offer.sdp });
  peer.remoteSet = true;
  for (const candidate of peer.pendingIce.splice(0)) await addCandidate(peer, candidate);
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  const sdp = pc.localDescription?.sdp ?? answer.sdp ?? "";
  hub.send("rtc.answer", { connId: offer.connId, sdp: options.lowDelay ? withLowDelay(sdp) : sdp }, phoneId);
  note(`${phoneId} #${offer.connId} answered${offer.iceRestart ? " (ice restart)" : ""}`);
}

async function addCandidate(peer: Peer, candidate: IceCandidate | null): Promise<void> {
  try {
    if (candidate) await peer.pc.addIceCandidate(candidate);
    else await peer.pc.addIceCandidate();
  } catch {
    /* candidates from an earlier generation */
  }
}

// ----------------------------------------------------------------------------- hub wiring

hub.onAny((envelope: AnyEnvelope) => {
  log.push({ type: envelope.type, from: envelope.from, payload: envelope.payload, ts: envelope.ts, at: performance.now() });
  if (log.length > 5000) log.splice(0, 1000);

  switch (envelope.type) {
    case "rtc.offer":
      void onOffer(envelope.from, envelope.payload).catch((error) => note(`offer failed: ${String(error)}`));
      break;
    case "rtc.ice": {
      const peer = peers.get(envelope.from);
      if (!peer || peer.connId !== envelope.payload.connId) break;
      if (peer.remoteSet) void addCandidate(peer, envelope.payload.candidate);
      else peer.pendingIce.push(envelope.payload.candidate);
      break;
    }
    case "rtc.hangup": {
      const peer = peers.get(envelope.from);
      if (peer && (envelope.payload.connId === null || envelope.payload.connId === peer.connId)) closePeer(envelope.from);
      break;
    }
    case "playback.command":
      applyPlayback(envelope.payload);
      break;
    case "mixer.command":
      applyMixer(envelope.payload.path, envelope.payload.value);
      break;
    case "mic.panic": {
      const mics: MixerState["mics"] = {};
      const ids = new Set([...Object.keys(mixer.mics), ...peers.keys()]);
      for (const id of ids) mics[id] = { ...micChannel(id), muted: true };
      publishMixer({ mics });
      break;
    }
    case "queue.state":
      queue = envelope.payload.items;
      break;
    case "error":
      note(`error ${envelope.payload.code}: ${envelope.payload.message}`);
      break;
    default:
      break;
  }
});

hub.onStatus((status) => {
  statusEl.textContent = `hub: ${status}${hub.fatalCode ? ` (${hub.fatalCode})` : ""}`;
});

// Levels: measured every 50 ms, reported five times a second (the loudest of the last
// four measurements), as a real host's meter would.
const samples = new Float32Array(2048);
let levelTick = 0;
setInterval(() => {
  levelTick += 1;
  for (const peer of peers.values()) {
    if (!peer.analyser) continue;
    const state = peer.pc.iceConnectionState;
    if (state !== "connected" && state !== "completed") continue;
    peer.analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    let peak = 0;
    for (const sample of samples) {
      sum += sample * sample;
      const magnitude = Math.abs(sample);
      if (magnitude > peak) peak = magnitude;
    }
    peer.history.push({ at: performance.now(), rms: Math.sqrt(sum / samples.length), peak });
    if (peer.history.length > 80) peer.history.shift();
    if (levelTick % 4 !== 0) continue;
    const recent = peer.history.slice(-4);
    const rms = Math.max(...recent.map((entry) => entry.rms));
    const loudest = Math.max(...recent.map((entry) => entry.peak));
    peer.lastLevel = { rms, peak: loudest };
    if (options.levels) hub.send("mic.level", { rms, peak: loudest, clipping: loudest >= 0.99, latencyMs: peer.latencyMs }, peer.phoneId);
  }
}, 50);

// Receive-side delay, from the jitter buffer statistics.
setInterval(() => {
  for (const peer of peers.values()) {
    void peer.pc.getStats().then((report) => {
      report.forEach((stat) => {
        if (stat.type === "inbound-rtp" && stat.kind === "audio" && stat.jitterBufferEmittedCount > 0) {
          peer.latencyMs = Math.round((stat.jitterBufferDelay / stat.jitterBufferEmittedCount) * 1000);
        }
      });
    });
  }
}, 500);

// ----------------------------------------------------------------------------- what the tests use

const ready = new Promise<string>((resolve) => {
  hub.on("hello", (hello) => {
    if (params.get("reset") === "1") {
      hub.send("queue.command", { action: "clear", trackId: null, queueId: null, toIndex: null });
      publishPlayback();
      publishMixer();
    }
    resolve(hello.clientId);
  });
});

async function inboundStats(phoneId: string): Promise<{ packetsReceived: number; bytesReceived: number; at: number } | null> {
  const peer = peers.get(phoneId);
  if (!peer) return null;
  const report = await peer.pc.getStats();
  let found: { packetsReceived: number; bytesReceived: number; at: number } | null = null;
  report.forEach((stat) => {
    if (stat.type === "inbound-rtp" && stat.kind === "audio") {
      found = { packetsReceived: stat.packetsReceived ?? 0, bytesReceived: stat.bytesReceived ?? 0, at: performance.now() };
    }
  });
  return found;
}

const api = {
  ready,
  options,
  log,
  get clientId(): string | null {
    return hub.clientId;
  },
  get status(): string {
    return hub.status;
  },
  get fatalCode(): string | null {
    return hub.fatalCode;
  },
  /** Everything received of one type (optionally from one client). */
  received(type: string, from?: string): LoggedEnvelope[] {
    return log.filter((entry) => entry.type === type && (from === undefined || entry.from === from));
  },
  peers(): Array<{ phoneId: string; connId: number; ice: string; signaling: string; hasAudio: boolean }> {
    return [...peers.values()].map((peer) => ({
      phoneId: peer.phoneId,
      connId: peer.connId,
      ice: peer.pc.iceConnectionState,
      signaling: peer.pc.signalingState,
      hasAudio: peer.analyser !== null,
    }));
  },
  level(phoneId: string): { rms: number; peak: number } | null {
    return peers.get(phoneId)?.lastLevel ?? null;
  },
  /** The loudest sample heard from this phone in the last `ms` milliseconds (0 when nothing was measured). */
  peakOver(phoneId: string, ms: number): number {
    const since = performance.now() - ms;
    const recent = (peers.get(phoneId)?.history ?? []).filter((entry) => entry.at >= since);
    return recent.length === 0 ? 0 : Math.max(...recent.map((entry) => entry.peak));
  },
  remoteSdp(phoneId: string): string | null {
    return peers.get(phoneId)?.pc.remoteDescription?.sdp ?? null;
  },
  inboundStats,
  /** Packets per second arriving from this phone, measured over `ms`. */
  async packetRate(phoneId: string, ms: number): Promise<number | null> {
    const first = await inboundStats(phoneId);
    await new Promise((resolve) => setTimeout(resolve, ms));
    const second = await inboundStats(phoneId);
    if (!first || !second) return null;
    return ((second.packetsReceived - first.packetsReceived) * 1000) / (second.at - first.at);
  },
  playback: () => playback,
  mixer: () => mixer,
  queue: () => queue,
  publishPlayback,
  publishMixer,
  /** End a connection the proper way. */
  hangup(phoneId: string, reason = "host_hangup"): void {
    const peer = peers.get(phoneId);
    hub.send("rtc.hangup", { connId: peer?.connId ?? null, reason }, phoneId);
    closePeer(phoneId);
  },
  /** Lose the connection without telling anyone (as a crashed host would). */
  killPc(phoneId: string): void {
    closePeer(phoneId);
  },
  clearQueue(): void {
    hub.send("queue.command", { action: "clear", trackId: null, queueId: null, toIndex: null });
  },
  queueAdd(trackId: string): void {
    hub.send("queue.command", { action: "add", trackId, queueId: null, toIndex: null });
  },
  /** Send anything a host may send (the tests use it for `score.update` and `score.final`). */
  send(type: string, payload: Record<string, unknown>, to: string | null = null): boolean {
    return hub.send(type as HostSendable, payload as never, to);
  },
};

export type HostStandIn = typeof api;

declare global {
  interface Window {
    host: HostStandIn;
  }
}

window.host = api;
hub.connect();
