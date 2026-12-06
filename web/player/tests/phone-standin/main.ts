/**
 * A minimal phone, for the player's end-to-end tests only (the real phone app is another
 * module). It follows contracts/README.md section 5 as the offering side:
 * getUserMedia first, then one RTCPeerConnection, `rtc.offer` with an increasing connId,
 * trickled ICE, and a re-offer whenever `room.state.hostEpoch` changes.
 *
 * Everything it sees is recorded on `window.__phone` so a test can assert on it.
 *
 * Query parameters: `name` (display name), `mic=0` (join as a remote only, no microphone).
 *
 * For scoring it can also sing: `sing(trackId, mode)` sends `pitch.frames` about five times a
 * second, built from the track's `pitch.json` at the position it derives from `playback.state`
 * (exactly as a phone that hears the song would), on the melody, a fourth off it, or silent.
 */
import {
  HubClient,
  hubUrl,
  livePosition,
  type PitchData,
  type ScoreFinal,
  type ScoreUpdate,
  type MicLevel,
  type MixerState,
  type PhoneSendable,
  type PlaybackState,
  type QueueState,
  type RoomState,
  type WsError,
  type WsPayloads,
} from "@contracts";

const query = new URLSearchParams(location.search);

export type SingMode = "reference" | "wrong" | "octaveDown" | "silent";
const SING_HOP_MS = 20;
const SING_EVERY_MS = 200;
let singTimer: ReturnType<typeof setInterval> | null = null;
let singMode: SingMode = "reference";
let singRef: PitchData | null = null;
let nextFrameMs = 0;

function refAt(positionSec: number): number {
  if (!singRef) return 0;
  const k = Math.floor(positionSec / (singRef.hopMs / 1000));
  return k >= 0 && k < singRef.f0.length ? singRef.f0[k] : 0;
}

/** Send the frames captured since the last batch. */
function sendPitch(): void {
  const now = hub.serverNow();
  const state = phone.playbackStates.at(-1);
  const f0: number[] = [];
  const rms: number[] = [];
  const start = nextFrameMs;
  while (nextFrameMs + SING_HOP_MS <= now) {
    const position = state && state.status === "playing" ? livePosition(state, nextFrameMs) : -1;
    const ref = position >= 0 ? refAt(position) : 0;
    const factor = singMode === "wrong" ? 2 ** (5 / 12) : singMode === "octaveDown" ? 0.5 : singMode === "silent" ? 0 : 1;
    const hz = ref * factor;
    f0.push(hz);
    rms.push(hz > 0 ? 0.1 : 0.001);
    nextFrameMs += SING_HOP_MS;
  }
  if (f0.length === 0) return;
  if (hub.send("pitch.frames", { startServerMs: start, hopMs: SING_HOP_MS, f0, rms })) phone.pitchMessages += 1;
}

export interface PhoneHandle {
  clientId: string | null;
  hubStatus: string;
  connId: number;
  pcState: string;
  iceState: string;
  /** The answer SDP exactly as it arrived from the host. */
  answerSdp: string | null;
  answers: number;
  hostCandidates: number;
  levels: MicLevel[];
  mixerStates: MixerState[];
  playbackStates: Array<PlaybackState & { receivedAtServerMs: number }>;
  queueStates: QueueState[];
  room: RoomState | null;
  hangups: Array<{ connId: number | null; reason: string; from: string }>;
  errors: WsError[];
  micSettings: MediaTrackSettings | null;
  scoreUpdates: ScoreUpdate[];
  scoreFinals: ScoreFinal[];
  /** Number of `pitch.frames` messages sent. */
  pitchMessages: number;
  serverNow(): number;
  /** Start sending pitch for this track: on the melody, a fourth off it, an octave down, or silence. */
  sing(trackId: string, mode: SingMode): Promise<void>;
  setSingMode(mode: SingMode): void;
  stopSinging(): void;
  send<K extends PhoneSendable>(type: K, payload: WsPayloads[K]): boolean;
  enableMic(): Promise<void>;
  /** Start a brand new connection (connId + 1). */
  reconnectMic(): Promise<void>;
  /** Re-offer on the current connection with `iceRestart: true` (same connId). */
  restartIce(): Promise<void>;
  hangup(reason?: string): void;
  /** Replace the microphone with a steady pure sine tone: what a feedback howl looks like. */
  useTone(hz: number, gain: number): Promise<void>;
  /** Replace the microphone with a steady sung-note stand-in: a fundamental with strong harmonics. */
  useVoice(hz: number, gain: number): Promise<void>;
  useSilence(): Promise<void>;
  useMic(): Promise<void>;
  outbound(): Promise<{ packetsSent: number; timestamp: number } | null>;
  closeSocket(): void;
}

declare global {
  interface Window {
    __phone?: PhoneHandle;
  }
}

const hub = new HubClient<"phone">({
  url: hubUrl(),
  role: "phone",
  name: query.get("name") ?? "Test phone",
  token: query.get("t") ?? "dev",
  clientId: query.get("clientId") ?? undefined,
});

let micStream: MediaStream | null = null;
let micTrack: MediaStreamTrack | null = null;
let pc: RTCPeerConnection | null = null;
let sender: RTCRtpSender | null = null;
let toneContext: AudioContext | null = null;
let toneNodes: { oscillators: OscillatorNode[]; track: MediaStreamTrack } | null = null;
let lastEpoch: number | null = null;
let micWanted = false;

const statusElement = document.getElementById("status");

function micState(status: "off" | "connecting" | "live" | "score_only"): void {
  const settings = micTrack?.getSettings();
  hub.send("mic.state", {
    status,
    muted: false,
    constraints: settings
      ? {
          echoCancellation: Boolean(settings.echoCancellation),
          noiseSuppression: Boolean(settings.noiseSuppression),
          autoGainControl: Boolean(settings.autoGainControl),
        }
      : null,
  });
}

function closePc(): void {
  if (!pc) return;
  pc.onicecandidate = null;
  pc.onconnectionstatechange = null;
  pc.oniceconnectionstatechange = null;
  pc.close();
  pc = null;
  sender = null;
  phone.pcState = "closed";
  phone.iceState = "closed";
}

async function offer(options: { fresh: boolean; iceRestart?: boolean }): Promise<void> {
  if (!micTrack || !micStream) throw new Error("enable the microphone first");
  if (options.fresh || !pc) {
    closePc();
    phone.connId += 1;
    const connection = new RTCPeerConnection({ iceServers: [] });
    pc = connection;
    const connId = phone.connId;
    sender = connection.addTrack(toneNodes?.track ?? micTrack, micStream);
    connection.onicecandidate = (event) => {
      if (pc !== connection) return;
      hub.send("rtc.ice", {
        connId,
        candidate: event.candidate
          ? {
              candidate: event.candidate.candidate,
              sdpMid: event.candidate.sdpMid,
              sdpMLineIndex: event.candidate.sdpMLineIndex,
              usernameFragment: event.candidate.usernameFragment ?? null,
            }
          : null,
      });
    };
    connection.onconnectionstatechange = () => {
      if (pc !== connection) return;
      phone.pcState = connection.connectionState;
      if (connection.connectionState === "connected") micState("live");
    };
    connection.oniceconnectionstatechange = () => {
      if (pc === connection) phone.iceState = connection.iceConnectionState;
    };
    micState("connecting");
  }
  const connection = pc!;
  const description = await connection.createOffer({ iceRestart: options.iceRestart ?? false });
  await connection.setLocalDescription(description);
  hub.send("rtc.offer", { connId: phone.connId, sdp: description.sdp ?? "", iceRestart: options.iceRestart ?? false });
}

/** Send a mix of sine partials instead of the microphone: `[frequency, amplitude]` pairs. */
async function synth(partials: Array<[number, number]>): Promise<void> {
  if (!toneContext) toneContext = new AudioContext();
  await toneContext.resume();
  for (const old of toneNodes?.oscillators ?? []) old.stop();
  const destination = toneContext.createMediaStreamDestination();
  const oscillators = partials.map(([hz, amplitude]) => {
    const osc = toneContext!.createOscillator();
    osc.frequency.value = hz;
    const level = toneContext!.createGain();
    level.gain.value = amplitude;
    osc.connect(level).connect(destination);
    osc.start();
    return osc;
  });
  const track = destination.stream.getAudioTracks()[0];
  toneNodes = { oscillators, track };
  if (sender) await sender.replaceTrack(track);
}

const tone = (hz: number, gain: number) => synth([[hz, gain]]);

const phone: PhoneHandle = {
  clientId: null,
  hubStatus: "idle",
  connId: 0,
  pcState: "new",
  iceState: "new",
  answerSdp: null,
  answers: 0,
  hostCandidates: 0,
  levels: [],
  mixerStates: [],
  playbackStates: [],
  queueStates: [],
  room: null,
  hangups: [],
  errors: [],
  micSettings: null,
  scoreUpdates: [],
  scoreFinals: [],
  pitchMessages: 0,
  serverNow: () => hub.serverNow(),
  async sing(trackId, mode) {
    singRef = (await (await fetch(`/media/${encodeURIComponent(trackId)}/pitch.json`)).json()) as PitchData;
    singMode = mode;
    if (singTimer) clearInterval(singTimer);
    nextFrameMs = Math.floor(hub.serverNow());
    singTimer = setInterval(sendPitch, SING_EVERY_MS);
  },
  setSingMode(mode) {
    singMode = mode;
  },
  stopSinging() {
    if (singTimer) clearInterval(singTimer);
    singTimer = null;
  },
  send: (type, payload) => hub.send(type, payload),
  async enableMic() {
    micWanted = true;
    if (!micStream) {
      // Once, and before the peer connection exists, so the ICE candidates carry the real address.
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      });
      micTrack = micStream.getAudioTracks()[0];
      phone.micSettings = micTrack.getSettings();
    }
    await offer({ fresh: true });
  },
  reconnectMic: () => offer({ fresh: true }),
  restartIce: () => offer({ fresh: false, iceRestart: true }),
  hangup(reason = "user") {
    micWanted = false;
    hub.send("rtc.hangup", { connId: phone.connId, reason });
    closePc();
    micState("off");
  },
  useTone: tone,
  useVoice: (hz, gain) =>
    synth([
      [hz, gain * 0.5],
      [hz * 2, gain * 0.45],
      [hz * 3, gain * 0.25],
    ]),
  useSilence: () => tone(440, 0),
  async useMic() {
    for (const old of toneNodes?.oscillators ?? []) old.stop();
    toneNodes = null;
    if (sender && micTrack) await sender.replaceTrack(micTrack);
  },
  async outbound() {
    if (!pc) return null;
    const report = await pc.getStats();
    let found: { packetsSent: number; timestamp: number } | null = null;
    report.forEach((entry: Record<string, unknown>) => {
      if (entry.type === "outbound-rtp" && entry.kind === "audio") {
        found = { packetsSent: Number(entry.packetsSent ?? 0), timestamp: Number(entry.timestamp ?? 0) };
      }
    });
    return found;
  },
  closeSocket: () => hub.close(),
};
window.__phone = phone;

hub.onStatus((status) => {
  phone.hubStatus = status;
});
hub.on("hello", (hello) => {
  phone.clientId = hello.clientId;
  phone.room = hello.room;
  lastEpoch = hello.room.hostEpoch;
  if (query.get("mic") !== "0" && !micWanted) void phone.enableMic();
});
hub.on("room.state", (room) => {
  phone.room = room;
  // A new host page joined: whatever connection existed is gone, so offer again.
  if (lastEpoch !== null && room.hostEpoch !== lastEpoch && room.hostConnected && micWanted && micTrack) {
    void offer({ fresh: true });
  }
  lastEpoch = room.hostEpoch;
});
hub.on("rtc.answer", (answer) => {
  if (!pc || answer.connId !== phone.connId) return;
  phone.answerSdp = answer.sdp;
  phone.answers += 1;
  void pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
});
hub.on("rtc.ice", (ice) => {
  if (!pc || ice.connId !== phone.connId || !ice.candidate) return;
  phone.hostCandidates += 1;
  void pc.addIceCandidate(ice.candidate).catch(() => undefined);
});
hub.on("rtc.hangup", (hangup, envelope) => {
  phone.hangups.push({ ...hangup, from: envelope.from });
  if (hangup.connId === null || hangup.connId === phone.connId) closePc();
});
hub.on("mic.level", (level) => {
  phone.levels.push(level);
  if (phone.levels.length > 400) phone.levels.splice(0, 200);
});
hub.on("mixer.state", (state) => phone.mixerStates.push(state));
hub.on("playback.state", (state) => phone.playbackStates.push({ ...state, receivedAtServerMs: hub.serverNow() }));
hub.on("queue.state", (state) => phone.queueStates.push(state));
hub.on("error", (error) => phone.errors.push(error));
hub.on("score.update", (update) => phone.scoreUpdates.push(update));
hub.on("score.final", (final) => phone.scoreFinals.push(final));

setInterval(() => {
  if (statusElement) {
    statusElement.textContent = `client ${phone.clientId}\nhub ${phone.hubStatus}\nconnId ${phone.connId}\npeer ${phone.pcState}\nmic.level messages ${phone.levels.length}`;
  }
}, 500);

hub.connect();
