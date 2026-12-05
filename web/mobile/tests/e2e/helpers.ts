import { expect, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";

export const APP_URL = "/m/?t=dev";
export const HOST_URL = "/m/tests/host/index.html";
export const HUB_WS = "ws://127.0.0.1:8788/ws";
export const HUB_HTTP = "http://127.0.0.1:8788";

export const DEMO_TRACK = "trk_demo00000001";
export const DEMO_TRACK_TITLE = "Demo song (synthetic)";
export const DEMO_TRACK_2 = "trk_demo00000002";

/** A page-side handle on the phone app (development builds expose it for the tests). */
export interface Karaoke {
  session: {
    me: { get(): { clientId: string; name: string; color: string } | null };
    conn: { get(): { phase: string; struggling: boolean } };
    sentLog: Array<{ type: string; payload: Record<string, unknown>; at: number }>;
    debugDropSocket(): void;
    checkAlive(ms?: number): void;
  };
  mic: {
    state: { get(): Record<string, unknown> & { connId: number; phase: string; wanted: boolean } };
    counters: { getUserMediaCalls: number; peerConnections: number; offers: number };
    captureTrack: MediaStreamTrack | null;
    peerConnection: RTCPeerConnection | null;
    debugSimulate(what: string): void;
    checkHealth(): void;
  };
  wakeLock: { get(): string };
}

/** What the instrumentation script records in the phone page. */
export interface Recorded {
  what: string;
  detail?: unknown;
}

/**
 * Runs before any page script in a phone context. It records every way the page could
 * capture or play sound, so the tests can check the order of the capture calls and that
 * nothing is ever played.
 */
function instrument(): void {
  const w = window as unknown as Record<string, unknown> & { __calls: Recorded[] };
  w.__calls = [];
  const record = (what: string, detail?: unknown) => w.__calls.push({ what, detail });

  const devices = navigator.mediaDevices;
  if (devices?.getUserMedia) {
    const original = devices.getUserMedia.bind(devices);
    devices.getUserMedia = (constraints?: MediaStreamConstraints) => {
      record("getUserMedia", JSON.parse(JSON.stringify(constraints ?? null)));
      return original(constraints);
    };
  }

  const NativePc = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends NativePc {
    constructor(config?: RTCConfiguration) {
      super(config);
      record("RTCPeerConnection", JSON.parse(JSON.stringify(config ?? null)));
    }
  };

  for (const name of ["AudioContext", "webkitAudioContext", "OfflineAudioContext"]) {
    const Native = w[name] as (new (...args: unknown[]) => object) | undefined;
    if (!Native) continue;
    w[name] = class extends Native {
      constructor(...args: unknown[]) {
        super(...args);
        record(name);
      }
    };
  }

  const NativeAudio = window.Audio;
  window.Audio = class extends NativeAudio {
    constructor(src?: string) {
      super(src);
      record("Audio");
    }
  } as typeof Audio;

  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
    record("play");
    return play.call(this);
  };

  const createElement = document.createElement.bind(document);
  document.createElement = ((tag: string, elementOptions?: ElementCreationOptions) => {
    if (/^(audio|video)$/i.test(tag)) record("media-element", tag);
    return createElement(tag, elementOptions);
  }) as typeof document.createElement;
}

export interface Phone {
  context: BrowserContext;
  page: Page;
}

/**
 * A fresh phone (its own storage, so its own clientId). With a name it goes straight in.
 * `prepare` runs before the app loads (for routes that must be in place from the start).
 */
export async function openPhone(browser: Browser, name: string | null, query = "", prepare?: (page: Page) => Promise<void>): Promise<Phone> {
  const context = await browser.newContext();
  await context.addInitScript(instrument);
  if (name !== null) {
    await context.addInitScript((value) => {
      if (!window.localStorage.getItem("karaoke.mobile.name")) window.localStorage.setItem("karaoke.mobile.name", value);
    }, name);
  }
  const page = await context.newPage();
  if (prepare) await prepare(page);
  await page.goto(APP_URL + query);
  if (name !== null) await expect(page.getByTestId("screen")).toHaveAttribute("data-screen", "app");
  return { context, page };
}

/** Switches for a phone whose hub connection the test can break. */
export interface Network {
  /** false: every new connection to the hub fails at once (Wi-Fi off). */
  wifi: boolean;
  /** Make the sockets that exist now go dead without closing: nothing in, nothing out. */
  freeze(): void;
}

/**
 * A phone whose WebSocket to the hub goes through a Playwright route, so a test can take
 * the network away. (The route must exist before the app loads, which is why this is its
 * own helper.) The WebRTC audio itself is not affected: on one machine it cannot be cut.
 */
export async function openPhoneWithNetwork(browser: Browser, name: string, query = ""): Promise<Phone & { network: Network }> {
  const sockets: Array<{ frozen: boolean }> = [];
  const network: Network = {
    wifi: true,
    freeze() {
      for (const socket of sockets) socket.frozen = true;
    },
  };
  const phone = await openPhone(browser, name, query, async (page) => {
    await page.routeWebSocket(/\/ws\?/, (socket) => {
      if (!network.wifi) {
        void socket.close();
        return;
      }
      const state = { frozen: false };
      sockets.push(state);
      const server = socket.connectToServer();
      socket.onMessage((message) => {
        if (!state.frozen) server.send(message);
      });
      server.onMessage((message) => {
        if (!state.frozen) socket.send(message);
      });
    });
  });
  return { ...phone, network };
}

/** The host stand-in page. Opening one replaces any earlier host (and bumps hostEpoch). */
export async function openHost(context: BrowserContext, query = "?reset=1"): Promise<Page> {
  const page = await context.newPage();
  await page.goto(HOST_URL + query);
  await page.waitForFunction(() => window.host !== undefined);
  await page.evaluate(() => window.host.ready);
  return page;
}

export function disc(page: Page): Locator {
  return page.getByTestId("mic-disc");
}

export async function expectMic(page: Page, state: string, timeout = 15_000): Promise<void> {
  await expect(disc(page)).toHaveAttribute("data-mic", state, { timeout });
}

/** Tap "Turn on microphone" and wait until the host hears the phone. */
export async function micOn(page: Page): Promise<void> {
  await page.getByTestId("mic-enable").click();
  await expectMic(page, "live");
}

export async function clientId(page: Page): Promise<string> {
  const id = await page.evaluate(() => (window as unknown as { __karaoke: Karaoke }).__karaoke.session.me.get()?.clientId ?? null);
  if (!id) throw new Error("the phone has no clientId yet");
  return id;
}

export async function recorded(page: Page): Promise<Recorded[]> {
  return page.evaluate(() => (window as unknown as { __calls: Recorded[] }).__calls);
}

export async function tab(page: Page, name: "mic" | "remote" | "songs"): Promise<void> {
  await page.getByTestId(`nav-${name}`).click();
  await expect(page.getByTestId(`tab-${name}`)).toBeVisible();
}

/**
 * Scroll an element to the middle of the screen and return its box. Needed before driving
 * the mouse by coordinates: the fixed tab bar covers the bottom of the page.
 */
export async function centred(locator: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  await locator.evaluate((element) => element.scrollIntoView({ block: "center" }));
  const box = await locator.boundingBox();
  if (!box) throw new Error("element has no box");
  return box;
}

/** No sideways scrolling: the layout fits the 360 px viewport. */
export async function expectNoHorizontalScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => {
    const root = document.documentElement;
    const wide = [...document.querySelectorAll<HTMLElement>("body *")]
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && (rect.right > root.clientWidth + 0.5 || rect.left < -0.5);
      })
      .slice(0, 5)
      .map((element) => `${element.tagName.toLowerCase()}.${element.className}`);
    return { scrollWidth: root.scrollWidth, clientWidth: root.clientWidth, wide };
  });
  expect(overflow.wide, `elements wider than the screen: ${overflow.wide.join(", ")}`).toEqual([]);
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
}

/** Envelopes the host stand-in has received, of one type, optionally from one client. */
export async function hostReceived<T = Record<string, unknown>>(
  host: Page,
  type: string,
  from?: string,
): Promise<Array<{ type: string; from: string; payload: T; ts: number; at: number }>> {
  return host.evaluate(([t, f]) => window.host.received(t as string, f as string | undefined) as never, [type, from]);
}

/** A bare hub client used to fill microphone slots or play a second singer. */
export class RawPhone {
  readonly socket: WebSocket;
  readonly messages: Array<{ type: string; payload: Record<string, unknown> }> = [];
  clientId = "";

  private constructor(socket: WebSocket) {
    this.socket = socket;
  }

  static async join(name: string): Promise<RawPhone> {
    const socket = new WebSocket(`${HUB_WS}?role=phone&name=${encodeURIComponent(name)}&t=dev`);
    const phone = new RawPhone(socket);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("message", (event) => {
        const envelope = JSON.parse(String(event.data));
        phone.messages.push(envelope);
        if (envelope.type === "hello") {
          phone.clientId = envelope.payload.clientId;
          resolve();
        }
      });
      socket.addEventListener("error", () => reject(new Error("raw phone could not connect")));
    });
    return phone;
  }

  send(type: string, payload: Record<string, unknown>): void {
    this.socket.send(JSON.stringify({ v: 1, type, to: null, payload }));
  }

  claimMic(): void {
    this.send("mic.state", { status: "connecting", muted: false, constraints: null });
  }

  async close(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      this.socket.addEventListener("close", () => resolve());
      this.socket.close();
    });
  }
}

declare global {
  interface Window {
    // Declared fully in tests/host/host.ts; repeated loosely here because the two are
    // type-checked by different tsconfig files.
    host: {
      ready: Promise<string>;
      options: { answer: boolean; answerRestarts: boolean; levels: boolean; lowDelay: boolean };
      clientId: string | null;
      status: string;
      fatalCode: string | null;
      received(type: string, from?: string): Array<{ type: string; from: string; payload: unknown; ts: number; at: number }>;
      peers(): Array<{ phoneId: string; connId: number; ice: string; signaling: string; hasAudio: boolean }>;
      level(phoneId: string): { rms: number; peak: number } | null;
      peakOver(phoneId: string, ms: number): number;
      remoteSdp(phoneId: string): string | null;
      packetRate(phoneId: string, ms: number): Promise<number | null>;
      playback(): Record<string, unknown>;
      mixer(): { stems: Record<string, number>; micMonitor: boolean; mics: Record<string, { gain: number; muted: boolean; reverb: number }> };
      queue(): Array<{ queueId: string; trackId: string; title: string }>;
      publishPlayback(patch?: Record<string, unknown>): unknown;
      publishMixer(patch?: Record<string, unknown>): unknown;
      hangup(phoneId: string, reason?: string): void;
      killPc(phoneId: string): void;
      clearQueue(): void;
      queueAdd(trackId: string): void;
    };
  }
}
