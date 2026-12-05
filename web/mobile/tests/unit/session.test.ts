import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Session } from "../../src/hub/session";
import type { Api } from "../../src/lib/api";
import { parseDebug } from "../../src/lib/debug";

/** A WebSocket the test drives by hand. Subclassable, like the real one. */
class FakeSocket {
  static all: FakeSocket[] = [];
  static get last(): FakeSocket {
    return FakeSocket.all[FakeSocket.all.length - 1];
  }
  readyState = 0;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
  private listeners = new Map<string, Array<(event: { code: number }) => void>>();
  readonly url: URL;

  constructor(url: string | URL) {
    this.url = new URL(String(url));
    FakeSocket.all.push(this);
  }
  addEventListener(type: string, listener: (event: { code: number }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.serverClose(1000);
  }
  /** The connection ends (from either side). */
  serverClose(code: number) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    for (const listener of this.listeners.get("close") ?? []) listener({ code });
    this.onclose?.({ code });
  }
  deliver(type: string, payload: unknown, from = "server") {
    this.onmessage?.({ data: JSON.stringify({ v: 1, type, ts: Date.now(), from, to: null, payload }) });
  }
  hello(overrides: Record<string, unknown> = {}, room: Record<string, unknown> = {}) {
    this.readyState = 1;
    this.deliver("hello", {
      clientId: "cli_phone001",
      role: "phone",
      name: this.url.searchParams.get("name") ?? "Singer 1",
      color: "#4dd0e1",
      serverMs: Date.now(),
      contractsVersion: "1.0.0",
      iceServers: [],
      room: { hostConnected: false, hostEpoch: 0, maxMics: 4, phones: [], ...room },
      ...overrides,
    });
  }
}

function makeSession(probe: () => Promise<"ok" | "unauthorized" | "unreachable"> = async () => "ok", debug = "") {
  const api = { probe } as unknown as Api;
  return new Session({
    token: "room-token",
    url: "ws://karaoke.test/ws",
    api,
    debug: parseDebug(debug, true),
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(Math, "random").mockReturnValue(0.5); // reconnect jitter: exactly the base delay
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("joining", () => {
  it("connects as a phone with the token as t and the chosen name", () => {
    const session = makeSession();
    expect(session.conn.get().phase).toBe("idle");
    session.join("Sam");
    expect(session.conn.get().phase).toBe("connecting");
    const params = FakeSocket.last.url.searchParams;
    expect(FakeSocket.last.url.pathname).toBe("/ws");
    expect(params.get("role")).toBe("phone");
    expect(params.get("t")).toBe("room-token");
    expect(params.get("name")).toBe("Sam");
  });

  it("is open after hello and keeps the name and colour the hub assigned", () => {
    const session = makeSession();
    const opened: string[] = [];
    session.onOpen((hello) => opened.push(hello.clientId));
    session.join("Sam");
    FakeSocket.last.hello();
    expect(session.conn.get().phase).toBe("open");
    expect(session.me.get()).toEqual({ clientId: "cli_phone001", name: "Sam", color: "#4dd0e1" });
    expect(session.room.get()?.hostConnected).toBe(false);
    expect(opened).toEqual(["cli_phone001"]);
  });

  it("stores the states the hub replays and the ones that follow", () => {
    const session = makeSession();
    session.join("Sam");
    const socket = FakeSocket.last;
    socket.hello();
    socket.deliver("playback.state", { trackId: null, status: "idle", positionSec: 0, atServerMs: 1, rate: 1, lyricsRevision: 0 }, "cli_host0001");
    socket.deliver("mixer.state", { stems: { instrumental: 1, lead: 0, backing: 0.6 }, master: 0.9, micMonitor: true, micMaster: 0.8, mics: {} }, "cli_host0001");
    socket.deliver("queue.state", { items: [{ queueId: "q_demo0001", trackId: "trk_demo00000001", title: "Demo", artist: null, requestedBy: "Sam", requestedById: "cli_phone001" }] });
    socket.deliver("room.state", { hostConnected: true, hostEpoch: 1, maxMics: 4, phones: [] });
    expect(session.playback.get()?.status).toBe("idle");
    expect(session.mixer.get()?.stems.backing).toBe(0.6);
    expect(session.queue.get()).toHaveLength(1);
    expect(session.room.get()).toMatchObject({ hostConnected: true, hostEpoch: 1 });
  });

  it("passes typed messages to subscribers and sends through the socket", () => {
    const session = makeSession();
    const levels: number[] = [];
    session.on("mic.level", (level) => levels.push(level.rms));
    session.join("Sam");
    expect(session.send("mic.panic", {})).toBe(false); // not open yet
    FakeSocket.last.hello();
    FakeSocket.last.deliver("mic.level", { rms: 0.2, peak: 0.4, clipping: false, latencyMs: 30 }, "cli_host0001");
    expect(levels).toEqual([0.2]);
    expect(session.send("mic.panic", {})).toBe(true);
    expect(FakeSocket.last.sent.at(-1)).toMatchObject({ type: "mic.panic", payload: {} });
  });
});

describe("losing the connection", () => {
  it("reconnects by itself with the same clientId, and says it is down in the meantime", async () => {
    const session = makeSession();
    let downs = 0;
    session.onDown(() => downs++);
    session.join("Sam");
    FakeSocket.last.hello();
    FakeSocket.last.serverClose(1006);
    expect(session.conn.get().phase).toBe("reconnecting");
    expect(downs).toBe(1);
    await vi.advanceTimersByTimeAsync(600);
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.last.url.searchParams.get("clientId")).toBe("cli_phone001");
    FakeSocket.last.hello();
    expect(session.conn.get().phase).toBe("open");
    expect(downs).toBe(1);
  });

  it("shows the Wi-Fi help when it cannot get back for a while", async () => {
    const session = makeSession(async () => "unreachable");
    session.join("Sam");
    FakeSocket.last.hello();
    FakeSocket.last.serverClose(1006);
    expect(session.conn.get().struggling).toBe(false);
    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(500);
      if (FakeSocket.last.readyState !== 3) FakeSocket.last.serverClose(1006);
    }
    expect(session.conn.get()).toMatchObject({ phase: "reconnecting", struggling: true, probe: "unreachable" });
  });

  it("stops with 'expired' when the server no longer accepts the token (REST probe says 401)", async () => {
    const session = makeSession(async () => "unauthorized");
    session.join("Sam");
    for (let i = 0; i < 12; i++) {
      if (FakeSocket.last.readyState !== 3) FakeSocket.last.serverClose(1006);
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(session.conn.get().phase).toBe("expired");
    const count = FakeSocket.all.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(FakeSocket.all).toHaveLength(count); // no more attempts
  });

  it("stops with 'expired' when the WebSocket is refused with close code 4401", async () => {
    const session = makeSession();
    session.join("Sam");
    FakeSocket.last.serverClose(4401);
    expect(session.conn.get().phase).toBe("expired");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("steps aside when another tab takes over, and can take it back", async () => {
    const session = makeSession();
    let downs = 0;
    session.onDown(() => downs++);
    session.join("Sam");
    const first = FakeSocket.last;
    first.hello();
    first.deliver("error", { code: "CLIENT_REPLACED", message: "this client connected again elsewhere", replyTo: null });
    first.serverClose(1000);
    expect(session.conn.get().phase).toBe("replaced");
    expect(downs).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(FakeSocket.all).toHaveLength(1); // no reconnect fight with the other tab

    session.takeOver();
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.last.url.searchParams.get("name")).toBe("Sam");
    FakeSocket.last.hello();
    expect(session.conn.get().phase).toBe("open");
  });

  it("reconnects at once when kicked, without leaving a second socket behind", async () => {
    const session = makeSession();
    session.join("Sam");
    FakeSocket.last.hello();
    FakeSocket.last.serverClose(1006); // waiting for the back-off timer now
    session.kick();
    expect(FakeSocket.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(20_000);
    // The cancelled back-off timer did not open another one.
    expect(FakeSocket.all.filter((socket) => socket.readyState !== 3)).toHaveLength(1);
  });

  it("detects a dead socket that still looks open and replaces it", async () => {
    const session = makeSession();
    session.join("Sam");
    const zombie = FakeSocket.last;
    zombie.hello();
    session.checkAlive(2500);
    expect(zombie.sent.at(-1)?.type).toBe("time.ping");
    await vi.advanceTimersByTimeAsync(2600);
    expect(FakeSocket.all.length).toBeGreaterThanOrEqual(2);
    expect(session.conn.get().phase).toBe("reconnecting");
  });

  it("leaves a socket alone when it answers", async () => {
    const session = makeSession();
    session.join("Sam");
    const socket = FakeSocket.last;
    socket.hello();
    session.checkAlive(2500);
    const ping = socket.sent.at(-1);
    socket.deliver("time.pong", { t0: ping?.payload.t0, serverMs: Date.now() });
    await vi.advanceTimersByTimeAsync(5000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(session.conn.get().phase).toBe("open");
  });
});

describe("renaming", () => {
  it("reconnects under the new name", () => {
    const session = makeSession();
    session.join("Sam");
    FakeSocket.last.hello();
    session.join("Samantha");
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.all[0].readyState).toBe(3);
    expect(FakeSocket.last.url.searchParams.get("name")).toBe("Samantha");
    expect(session.conn.get().phase).toBe("reconnecting");
  });
});

describe("errors from the hub", () => {
  it("explains a command that went nowhere because the screen is closed", () => {
    const session = makeSession();
    session.join("Sam");
    FakeSocket.last.hello();
    FakeSocket.last.deliver("error", { code: "NO_HOST", message: "no host is connected", replyTo: "playback.command" });
    expect(session.toasts.get().map((toast) => toast.text)).toEqual(["The karaoke screen is not open, so that did nothing."]);
    // Repeats do not pile up.
    FakeSocket.last.deliver("error", { code: "NO_HOST", message: "no host is connected", replyTo: "mixer.command" });
    expect(session.toasts.get()).toHaveLength(1);
  });

  it("stays quiet about errors the microphone code handles itself", () => {
    const session = makeSession();
    session.join("Sam");
    FakeSocket.last.hello();
    FakeSocket.last.deliver("error", { code: "ROOM_FULL", message: "all 4 microphone slots are in use", replyTo: "rtc.offer" });
    FakeSocket.last.deliver("error", { code: "NO_HOST", message: "no host is connected", replyTo: "rtc.offer" });
    expect(session.toasts.get()).toEqual([]);
  });
});

describe("test hooks", () => {
  it("can pretend the link has expired or the server is unreachable", async () => {
    const expired = makeSession(undefined, "?debug=expired");
    expired.join("Sam");
    expect(expired.conn.get().phase).toBe("expired");
    expect(FakeSocket.all).toHaveLength(0);

    const unreachable = makeSession(undefined, "?debug=unreachable");
    unreachable.join("Sam");
    expect(FakeSocket.last.url.pathname).toBe("/ws-unreachable");
  });
});
