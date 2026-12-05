import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Envelope, Hello, WsPayloads, WsType } from "@contracts";
import { STORAGE_KEYS, type KeyValueStore } from "../../src/lib/join";
import { MicController, type MicHub } from "../../src/mic/controller";
import { hasLowDelayOpus } from "../../src/mic/sdp";

// ----------------------------------------------------------------------------- fakes

const calls: string[] = [];

class FakeTrack extends EventTarget {
  kind = "audio";
  enabled = true;
  muted = false;
  readyState: "live" | "ended" = "live";
  contentHint = "";
  settings: Record<string, unknown> = { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1, sampleRate: 48000 };
  getSettings() {
    return this.settings;
  }
  stop() {
    this.readyState = "ended";
  }
}

class FakeStream {
  constructor(readonly tracks: FakeTrack[]) {}
  getAudioTracks() {
    return this.tracks;
  }
  getTracks() {
    return this.tracks;
  }
}

class FakePc {
  static all: FakePc[] = [];
  signalingState = "stable";
  iceConnectionState = "new";
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  onicecandidate: ((event: { candidate: unknown }) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  closed = false;
  offers = 0;
  transceivers: Array<{ track: FakeTrack; init: { direction: string } }> = [];
  senderTrack: FakeTrack | null = null;
  added: unknown[] = [];

  constructor(readonly config: RTCConfiguration) {
    calls.push("RTCPeerConnection");
    FakePc.all.push(this);
  }
  addTransceiver(track: FakeTrack, init: { direction: string }) {
    this.transceivers.push({ track, init });
    this.senderTrack = track;
    return {
      sender: {
        replaceTrack: async (next: FakeTrack) => {
          this.senderTrack = next;
        },
      },
    };
  }
  async createOffer(options?: { iceRestart?: boolean }) {
    this.offers += 1;
    return { type: "offer", sdp: `offer-${this.offers}${options?.iceRestart ? "-restart" : ""}` };
  }
  async setLocalDescription(description: { type: string; sdp: string }) {
    this.localDescription = description;
    this.signalingState = "have-local-offer";
  }
  async setRemoteDescription(description: { type: string; sdp: string }) {
    this.remoteDescription = description;
    this.signalingState = "stable";
  }
  async addIceCandidate(candidate?: unknown) {
    this.added.push(candidate ?? null);
  }
  close() {
    this.closed = true;
  }
  ice(state: string) {
    this.iceConnectionState = state;
    this.oniceconnectionstatechange?.();
  }
  candidate(candidate: unknown) {
    this.onicecandidate?.({ candidate });
  }
}

class FakeHub implements MicHub {
  sent: Array<{ type: string; payload: unknown }> = [];
  private handlers = new Map<string, Set<(payload: unknown, envelope: unknown) => void>>();
  private openHandlers = new Set<(hello: Hello) => void>();
  private downHandlers = new Set<() => void>();
  isOpen = false;

  send<K extends WsType>(type: K, payload: WsPayloads[K]): boolean {
    if (!this.isOpen) return false;
    this.sent.push({ type, payload });
    return true;
  }
  on<K extends WsType>(type: K, handler: (payload: WsPayloads[K], envelope: Envelope<K>) => void): () => void {
    let set = this.handlers.get(type);
    if (!set) this.handlers.set(type, (set = new Set()));
    set.add(handler as never);
    return () => set.delete(handler as never);
  }
  onOpen(handler: (hello: Hello) => void) {
    this.openHandlers.add(handler);
    return () => this.openHandlers.delete(handler);
  }
  onDown(handler: () => void) {
    this.downHandlers.add(handler);
    return () => this.downHandlers.delete(handler);
  }
  open(hostConnected = true, hostEpoch = 1, clientId = "cli_phone001") {
    this.isOpen = true;
    const hello: Hello = {
      clientId,
      role: "phone",
      name: "Sam",
      color: "#ff5c8a",
      serverMs: 0,
      contractsVersion: "1.0.0",
      iceServers: [],
      room: { hostConnected, hostEpoch, maxMics: 4, phones: [] },
    };
    for (const handler of this.openHandlers) handler(hello);
  }
  down() {
    this.isOpen = false;
    for (const handler of this.downHandlers) handler();
  }
  emit<K extends WsType>(type: K, payload: WsPayloads[K], from = "cli_host0001") {
    for (const handler of this.handlers.get(type) ?? []) handler(payload, { v: 1, type, ts: 0, from, to: null, payload });
  }
  of(type: string) {
    return this.sent.filter((message) => message.type === type).map((message) => message.payload as Record<string, unknown>);
  }
}

function memory(): KeyValueStore {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

interface Rig {
  hub: FakeHub;
  mic: MicController;
  storage: KeyValueStore;
  tracks: FakeTrack[];
  gum: ReturnType<typeof vi.fn>;
}

function rig(options: { storage?: KeyValueStore; gumError?: string } = {}): Rig {
  const hub = new FakeHub();
  const storage = options.storage ?? memory();
  const tracks: FakeTrack[] = [];
  const gum = vi.fn(async (constraints: MediaStreamConstraints) => {
    calls.push("getUserMedia");
    void constraints;
    if (options.gumError) throw Object.assign(new Error("nope"), { name: options.gumError });
    const track = new FakeTrack();
    tracks.push(track);
    return new FakeStream([track]) as unknown as MediaStream;
  });
  const mic = new MicController({
    hub,
    getUserMedia: gum,
    createPeerConnection: (config) => new FakePc(config) as unknown as RTCPeerConnection,
    storage,
    secure: true,
  });
  return { hub, mic, storage, tracks, gum };
}

const SETTLE = 200;
const flush = () => vi.advanceTimersByTimeAsync(0);

/** Enable the microphone and let the first offer go out. */
async function offered(r: Rig): Promise<FakePc> {
  r.hub.open();
  r.mic.enable();
  await vi.advanceTimersByTimeAsync(SETTLE);
  return FakePc.all[FakePc.all.length - 1];
}

async function live(r: Rig): Promise<FakePc> {
  const pc = await offered(r);
  r.hub.emit("rtc.answer", { connId: r.mic.state.get().connId, sdp: ANSWER });
  await flush();
  pc.ice("checking");
  pc.ice("connected");
  await flush();
  return pc;
}

const ANSWER = ["v=0", "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=rtpmap:111 opus/48000/2", "a=fmtp:111 minptime=10;useinbandfec=1", "a=recvonly", ""].join("\r\n");

beforeEach(() => {
  vi.useFakeTimers();
  calls.length = 0;
  FakePc.all = [];
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ----------------------------------------------------------------------------- tests

describe("capture comes first", () => {
  it("calls getUserMedia once, with plain constraints, before any RTCPeerConnection exists", async () => {
    const r = rig();
    r.hub.open();
    r.mic.enable();
    // Synchronously inside the tap: the capture call has been made, and nothing else.
    expect(calls).toEqual(["getUserMedia"]);
    expect(r.gum).toHaveBeenCalledTimes(1);
    expect(FakePc.all).toHaveLength(0);
    expect(r.gum.mock.calls[0][0]).toEqual({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      video: false,
    });
    await vi.advanceTimersByTimeAsync(SETTLE);
    expect(calls).toEqual(["getUserMedia", "RTCPeerConnection"]);
    expect(r.mic.counters).toMatchObject({ getUserMediaCalls: 1, peerConnections: 1, offers: 1 });
  });

  it("marks the track as music and sends it one way only", async () => {
    const r = rig();
    const pc = await offered(r);
    expect(r.tracks[0].contentHint).toBe("music");
    expect(pc.transceivers).toHaveLength(1);
    expect(pc.transceivers[0].init.direction).toBe("sendonly");
    expect(pc.config.iceServers).toEqual([]);
  });

  it("does not create a peer connection when the permission is refused", async () => {
    const r = rig({ gumError: "NotAllowedError" });
    r.hub.open();
    r.mic.enable();
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakePc.all).toHaveLength(0);
    expect(r.mic.state.get().capture).toEqual({ kind: "error", error: "denied" });
    expect(r.hub.of("mic.state")).toEqual([]);
    expect(r.hub.of("rtc.offer")).toEqual([]);
  });

  it("reports an unsupported browser when there is no getUserMedia at all", async () => {
    const hub = new FakeHub();
    const mic = new MicController({ hub, getUserMedia: null, createPeerConnection: () => new FakePc({}) as unknown as RTCPeerConnection, storage: memory(), secure: true });
    hub.open();
    mic.enable();
    await vi.advanceTimersByTimeAsync(10);
    expect(mic.state.get().capture).toEqual({ kind: "error", error: "unsupported" });
  });

  it("stops a stream that arrives after the microphone was turned off again", async () => {
    const r = rig();
    r.hub.open();
    r.mic.enable();
    r.mic.disable();
    await vi.advanceTimersByTimeAsync(SETTLE);
    expect(r.tracks[0].readyState).toBe("ended");
    expect(FakePc.all).toHaveLength(0);
    expect(r.mic.state.get().wanted).toBe(false);
  });
});

describe("offer, trickle ICE, answer", () => {
  it("offers with connId 1 and publishes connecting with the real settings", async () => {
    const r = rig();
    await offered(r);
    expect(r.hub.of("rtc.offer")).toEqual([{ connId: 1, sdp: "offer-1", iceRestart: false }]);
    // The fake phone kept automatic gain on: that is what gets reported, not what was asked for.
    expect(r.hub.of("mic.state")).toEqual([{ status: "connecting", muted: false, constraints: { echoCancellation: false, noiseSuppression: false, autoGainControl: true } }]);
  });

  it("trickles candidates in contract form and marks the end with null", async () => {
    const r = rig();
    const pc = await offered(r);
    pc.candidate({ candidate: "candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host", sdpMid: "0", sdpMLineIndex: 0, usernameFragment: "abcd", extra: "dropped" });
    pc.candidate(null);
    expect(r.hub.of("rtc.ice")).toEqual([
      { connId: 1, candidate: { candidate: "candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host", sdpMid: "0", sdpMLineIndex: 0, usernameFragment: "abcd" } },
      { connId: 1, candidate: null },
    ]);
  });

  it("never sends a candidate ahead of the offer it belongs to", async () => {
    const r = rig();
    r.hub.open();
    r.mic.enable();
    await vi.advanceTimersByTimeAsync(SETTLE - 60); // capture done, settle timer still running
    expect(FakePc.all).toHaveLength(0);
    vi.advanceTimersByTime(60); // the peer connection is created; its offer is still being made
    const pc = FakePc.all[0];
    expect(pc).toBeDefined();
    pc.candidate({ candidate: "candidate:early", sdpMid: "0", sdpMLineIndex: 0, usernameFragment: null });
    expect(r.hub.of("rtc.ice")).toEqual([]);
    await flush();
    const order = r.hub.sent.filter((m) => m.type.startsWith("rtc.")).map((m) => m.type);
    expect(order).toEqual(["rtc.offer", "rtc.ice"]);
  });

  it("applies the answer with the low-delay Opus settings", async () => {
    const r = rig();
    const pc = await offered(r);
    r.hub.emit("rtc.answer", { connId: 1, sdp: ANSWER });
    await flush();
    expect(pc.remoteDescription?.type).toBe("answer");
    expect(hasLowDelayOpus(pc.remoteDescription?.sdp ?? "")).toBe(true);
    expect(pc.remoteDescription?.sdp).toContain("a=ptime:10");
  });

  it("holds remote candidates until the answer is applied", async () => {
    const r = rig();
    const pc = await offered(r);
    const candidate = { candidate: "candidate:host", sdpMid: "0", sdpMLineIndex: 0, usernameFragment: "h" };
    r.hub.emit("rtc.ice", { connId: 1, candidate });
    expect(pc.added).toEqual([]);
    r.hub.emit("rtc.answer", { connId: 1, sdp: ANSWER });
    await flush();
    expect(pc.added).toEqual([candidate]);
    r.hub.emit("rtc.ice", { connId: 1, candidate: null });
    await flush();
    expect(pc.added).toEqual([candidate, null]);
  });

  it("ignores rtc messages for another connId", async () => {
    const r = rig();
    const pc = await offered(r);
    r.hub.emit("rtc.answer", { connId: 2, sdp: ANSWER });
    r.hub.emit("rtc.ice", { connId: 9, candidate: null });
    r.hub.emit("rtc.hangup", { connId: 5, reason: "stale" });
    await flush();
    expect(pc.remoteDescription).toBeNull();
    expect(pc.added).toEqual([]);
    expect(pc.closed).toBe(false);
  });

  it("goes live when ICE connects: mic.state connecting, then live", async () => {
    const r = rig();
    await live(r);
    expect(r.hub.of("mic.state").map((m) => m.status)).toEqual(["connecting", "live"]);
    expect(r.mic.state.get().phase).toBe("connected");
    expect(r.mic.connectedAt.get()).toBeGreaterThan(0);
  });
});

describe("mute", () => {
  it("uses track.enabled and publishes the change", async () => {
    const r = rig();
    await live(r);
    r.mic.setMuted(true);
    expect(r.tracks[0].enabled).toBe(false);
    r.mic.setMuted(false);
    expect(r.tracks[0].enabled).toBe(true);
    expect(r.hub.of("mic.state").map((m) => [m.status, m.muted])).toEqual([
      ["connecting", false],
      ["live", false],
      ["live", true],
      ["live", false],
    ]);
  });

  it("keeps a hold-to-talk microphone disabled except while held", async () => {
    const r = rig();
    r.mic.setHoldToTalk(true);
    await live(r);
    expect(r.tracks[0].enabled).toBe(false);
    r.mic.talk(true);
    expect(r.tracks[0].enabled).toBe(true);
    r.mic.talk(false);
    expect(r.tracks[0].enabled).toBe(false);
  });
});

describe("recovery", () => {
  it("re-offers with iceRestart on the same connId, three times, then hangs up and starts over with connId 2", async () => {
    const r = rig();
    const pc = await live(r);
    pc.ice("failed");
    await flush();
    expect(r.hub.of("rtc.offer").slice(1)).toEqual([{ connId: 1, sdp: "offer-2-restart", iceRestart: true }]);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(r.hub.of("rtc.offer").map((o) => [o.connId, o.iceRestart])).toEqual([
      [1, false],
      [1, true],
      [1, true],
      [1, true],
    ]);
    expect(r.hub.of("rtc.hangup")).toEqual([]);
    await vi.advanceTimersByTimeAsync(4000);
    expect(r.hub.of("rtc.hangup")).toEqual([{ connId: 1, reason: "ice_failed" }]);
    expect(pc.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(SETTLE);
    expect(r.hub.of("rtc.offer")[4]).toEqual({ connId: 2, sdp: "offer-1", iceRestart: false });
    expect(FakePc.all).toHaveLength(2);
    // The same capture is reused for every attempt.
    expect(r.gum).toHaveBeenCalledTimes(1);
    expect(FakePc.all[1].transceivers[0].track).toBe(r.tracks[0]);
  });

  it("waits 3 s on disconnected before restarting, and not at all if it recovers", async () => {
    const r = rig();
    const pc = await live(r);
    pc.ice("disconnected");
    await vi.advanceTimersByTimeAsync(2900);
    expect(r.hub.of("rtc.offer")).toHaveLength(1);
    pc.ice("connected");
    await vi.advanceTimersByTimeAsync(5000);
    expect(r.hub.of("rtc.offer")).toHaveLength(1);

    pc.ice("disconnected");
    await vi.advanceTimersByTimeAsync(3000);
    expect(r.hub.of("rtc.offer")[1]).toMatchObject({ connId: 1, iceRestart: true });
  });

  it("holds the restarted host's candidates until the restart answer is in", async () => {
    const r = rig();
    const pc = await live(r);
    pc.ice("failed");
    await flush();
    const fresh = { candidate: "candidate:new-generation", sdpMid: "0", sdpMLineIndex: 0, usernameFragment: "n" };
    r.hub.emit("rtc.ice", { connId: 1, candidate: fresh });
    expect(pc.added).toEqual([]);
    r.hub.emit("rtc.answer", { connId: 1, sdp: ANSWER });
    await flush();
    expect(pc.added).toEqual([fresh]);
    pc.ice("connected");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(r.hub.of("rtc.offer")).toHaveLength(2); // recovered: no further restarts
    expect(r.mic.state.get().phase).toBe("connected");
  });

  it("makes a fresh offer when hostEpoch changes (host page reloaded)", async () => {
    const r = rig();
    const first = await live(r);
    r.hub.emit("rtc.hangup", { connId: null, reason: "host_left" }, "server");
    r.hub.emit("room.state", { hostConnected: false, hostEpoch: 1, maxMics: 4, phones: [] }, "server");
    await vi.advanceTimersByTimeAsync(1000);
    expect(first.closed).toBe(true);
    expect(FakePc.all).toHaveLength(1);
    r.hub.emit("room.state", { hostConnected: true, hostEpoch: 2, maxMics: 4, phones: [] }, "server");
    await vi.advanceTimersByTimeAsync(SETTLE);
    expect(FakePc.all).toHaveLength(2);
    expect(r.hub.of("rtc.offer")[1]).toEqual({ connId: 2, sdp: "offer-1", iceRestart: false });
    expect(r.gum).toHaveBeenCalledTimes(1);
  });

  it("makes a fresh offer when the host hangs up", async () => {
    const r = rig();
    await live(r);
    r.hub.emit("rtc.hangup", { connId: 1, reason: "host_reset" });
    await vi.advanceTimersByTimeAsync(SETTLE);
    expect(r.hub.of("rtc.offer").map((o) => o.connId)).toEqual([1, 2]);
  });

  it("starts fresh after the hub connection drops and returns", async () => {
    const r = rig();
    const first = await live(r);
    r.hub.down();
    expect(first.closed).toBe(false); // audio may still be flowing
    r.hub.open();
    await vi.advanceTimersByTimeAsync(SETTLE);
    expect(first.closed).toBe(true);
    expect(r.hub.of("rtc.offer").map((o) => o.connId)).toEqual([1, 2]);
    // The new hub connection is told about the microphone again.
    expect(r.hub.of("mic.state").map((m) => m.status)).toEqual(["connecting", "live", "connecting"]);
    expect(r.gum).toHaveBeenCalledTimes(1);
  });
});

describe("the phone taking the microphone away", () => {
  it("resumes on tap with a second capture only after the first is stopped, on the same connection", async () => {
    const r = rig();
    const pc = await live(r);
    r.tracks[0].readyState = "ended";
    r.tracks[0].dispatchEvent(new Event("ended"));
    expect(r.mic.state.get().capture.kind).toBe("lost");
    expect(r.gum).toHaveBeenCalledTimes(1);

    r.mic.resume();
    expect(r.gum).toHaveBeenCalledTimes(2);
    await flush();
    expect(r.tracks).toHaveLength(2);
    expect(r.tracks[0].readyState).toBe("ended");
    expect(pc.closed).toBe(false);
    expect(pc.senderTrack).toBe(r.tracks[1]);
    expect(FakePc.all).toHaveLength(1);
    expect(r.mic.state.get().phase).toBe("connected");
    expect(r.hub.of("mic.state").map((m) => [m.status, m.muted])).toEqual([
      ["connecting", false],
      ["live", false],
      ["connecting", true],
      ["live", false],
    ]);
  });

  it("follows system mute and unmute events", async () => {
    const r = rig();
    await live(r);
    r.tracks[0].muted = true;
    r.tracks[0].dispatchEvent(new Event("mute"));
    expect(r.hub.of("mic.state").at(-1)).toMatchObject({ status: "live", muted: true });
    r.tracks[0].muted = false;
    r.tracks[0].dispatchEvent(new Event("unmute"));
    expect(r.hub.of("mic.state").at(-1)).toMatchObject({ status: "live", muted: false });
  });

  it("notices on checkHealth what happened while the page was in the background", async () => {
    const r = rig();
    const pc = await live(r);
    // No events were delivered while hidden.
    r.tracks[0].readyState = "ended";
    pc.iceConnectionState = "failed";
    r.mic.checkHealth();
    await flush();
    expect(r.mic.state.get().capture.kind).toBe("lost");
    expect(r.hub.of("rtc.offer").at(-1)).toMatchObject({ connId: 1, iceRestart: true });
  });
});

describe("connId across reloads, and turning off", () => {
  it("continues the connId sequence after a page reload", async () => {
    const storage = memory();
    const first = rig({ storage });
    await offered(first);
    expect(JSON.parse(storage.getItem(STORAGE_KEYS.connId) ?? "{}")).toEqual({ clientId: "cli_phone001", connId: 1 });

    const second = rig({ storage }); // the reloaded page
    await offered(second);
    expect(second.hub.of("rtc.offer")).toEqual([{ connId: 2, sdp: "offer-1", iceRestart: false }]);
  });

  it("hangs up, closes and releases the microphone when turned off", async () => {
    const r = rig();
    const pc = await live(r);
    r.mic.disable();
    expect(r.hub.of("rtc.hangup")).toEqual([{ connId: 1, reason: "mic_off" }]);
    expect(pc.closed).toBe(true);
    expect(r.tracks[0].readyState).toBe("ended");
    expect(r.hub.of("mic.state").at(-1)).toEqual({ status: "off", muted: false, constraints: null });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(FakePc.all).toHaveLength(1);
  });

  it("explains ROOM_FULL by turning off and releasing the capture", async () => {
    const r = rig();
    r.hub.open();
    r.mic.enable();
    await flush();
    r.hub.emit("error", { code: "ROOM_FULL", message: "all 4 microphone slots are in use", replyTo: "mic.state" }, "server");
    await vi.advanceTimersByTimeAsync(SETTLE);
    expect(r.mic.state.get().blocked).toBe("room_full");
    expect(r.tracks[0].readyState).toBe("ended");
    expect(FakePc.all).toHaveLength(0);
    expect(r.hub.of("mic.state").at(-1)).toEqual({ status: "off", muted: false, constraints: null });
  });

  it("stores the level readings the host sends", async () => {
    const r = rig();
    await live(r);
    r.hub.emit("mic.level", { rms: 0.12, peak: 0.48, clipping: false, latencyMs: 42 });
    expect(r.mic.level.get()).toMatchObject({ rms: 0.12, peak: 0.48, clipping: false, latencyMs: 42 });
    expect(r.mic.level.get().at).toBeGreaterThan(0);
  });
});
