/**
 * Typed client for the karaoke WebSocket hub. Framework-free; used by both frontends.
 *
 *   const hub = new HubClient({ url: hubUrl(), role: "phone", token, name });
 *   hub.on("playback.state", (state) => ...);
 *   hub.connect();
 *   hub.send("playback.command", { action: "pause", positionSec: null });
 *
 * It reconnects with backoff, keeps the same clientId across reconnects, and keeps a
 * clock offset so `serverNow()` matches the server's `ts` / `atServerMs` values.
 */
import type { AnyEnvelope, Envelope, HostSendable, PhoneSendable, WsPayloads, WsType } from "./events";
import type { Hello, Role } from "./types";

export type HubStatus = "idle" | "connecting" | "open" | "reconnecting" | "closed";

export type SendableBy<R extends Role> = R extends "host" ? HostSendable : PhoneSendable;

export interface HubClientOptions<R extends Role = Role> {
  /** WebSocket URL of the hub without query string, for example `wss://192.168.1.20:8443/ws`. See `hubUrl()`. */
  url: string;
  role: R;
  /** Room token from the join link. Not needed for a host on the server's own machine. */
  token?: string;
  /** Display name (phones). */
  name?: string;
  /** Reuse a known id. Otherwise the server assigns one and it is kept for reconnects. */
  clientId?: string;
  /** When set, the clientId is remembered in localStorage under this key. */
  storageKey?: string;
  /** Reconnect automatically after an unexpected close. Default true. */
  reconnect?: boolean;
  minDelayMs?: number;
  maxDelayMs?: number;
  /** Injection points for tests. */
  WebSocketImpl?: typeof WebSocket;
  now?: () => number;
}

type Handler<K extends WsType> = (payload: WsPayloads[K], envelope: Envelope<K>) => void;
type AnyHandler = (envelope: AnyEnvelope) => void;
type StatusHandler = (status: HubStatus) => void;

const SYNC_BURST = 5;
const SYNC_BURST_GAP_MS = 250;
const SYNC_INTERVAL_MS = 30_000;
const SYNC_KEEP = 8;
/** Server errors after which reconnecting would only fight a newer connection. */
const FATAL_CODES = new Set(["HOST_REPLACED", "CLIENT_REPLACED", "UNAUTHORIZED"]);
/** WebSocket close codes after which reconnecting cannot succeed, and the error code each stands for. */
const FATAL_CLOSE_CODES: Record<number, string> = { 4400: "BAD_REQUEST", 4401: "UNAUTHORIZED", 4403: "FORBIDDEN" };

/** The hub URL for the page's own origin (`ws://` or `wss://` + host + `/ws`). */
export function hubUrl(origin: { protocol: string; host: string } = window.location): string {
  return `${origin.protocol === "https:" ? "wss:" : "ws:"}//${origin.host}/ws`;
}

export class HubClient<R extends Role = Role> {
  status: HubStatus = "idle";
  /** The last `hello` received, or null before the first connection. */
  hello: Hello | null = null;
  clientId: string | null;
  /** Why the client stopped for good (a fatal server error code), if it did. */
  fatalCode: string | null = null;
  /** Close code of the most recent socket close, or null if none was reported. */
  lastCloseCode: number | null = null;

  private readonly opts: HubClientOptions<R>;
  private readonly WS: typeof WebSocket;
  private readonly now: () => number;
  private socket: WebSocket | null = null;
  private handlers = new Map<string, Set<Handler<WsType>>>();
  private anyHandlers = new Set<AnyHandler>();
  private statusHandlers = new Set<StatusHandler>();
  private attempt = 0;
  private wantOpen = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private syncSamples: Array<{ rtt: number; offset: number }> = [];
  private offsetMs = 0;

  constructor(options: HubClientOptions<R>) {
    this.opts = options;
    this.WS = options.WebSocketImpl ?? WebSocket;
    this.now = options.now ?? (() => Date.now());
    this.clientId = options.clientId ?? this.readStoredId();
  }

  // ------------------------------------------------------------------ lifecycle

  connect(): void {
    this.wantOpen = true;
    this.fatalCode = null;
    // A pending automatic reconnect would otherwise open a second socket next to this one.
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) return;
    this.open();
  }

  close(): void {
    this.wantOpen = false;
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onclose = null;
      socket.close();
    }
    this.setStatus("closed");
  }

  // ------------------------------------------------------------------ messaging

  /** Send a message. Returns false when the socket is not open (the message is not queued). */
  send<K extends SendableBy<R>>(type: K, payload: WsPayloads[K], to: string | null = null): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) return false;
    socket.send(JSON.stringify({ v: 1, type, to, payload }));
    return true;
  }

  /** Subscribe to one message type. Returns an unsubscribe function. */
  on<K extends WsType>(type: K, handler: Handler<K>): () => void {
    let set = this.handlers.get(type);
    if (!set) this.handlers.set(type, (set = new Set()));
    set.add(handler as unknown as Handler<WsType>);
    return () => set.delete(handler as unknown as Handler<WsType>);
  }

  /** Subscribe to every message. */
  onAny(handler: AnyHandler): () => void {
    this.anyHandlers.add(handler);
    return () => this.anyHandlers.delete(handler);
  }

  onStatus(handler: StatusHandler): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  // ------------------------------------------------------------------ clock

  /** Current server time in milliseconds, from the best recent time.ping sample. */
  serverNow(): number {
    return this.now() + this.offsetMs;
  }

  /** Offset to add to the local clock to get server time. */
  get clockOffsetMs(): number {
    return this.offsetMs;
  }

  // ------------------------------------------------------------------ internals

  private open(): void {
    const params = new URLSearchParams({ role: this.opts.role });
    if (this.opts.token) params.set("t", this.opts.token);
    if (this.opts.name) params.set("name", this.opts.name);
    if (this.clientId) params.set("clientId", this.clientId);
    this.setStatus(this.attempt === 0 ? "connecting" : "reconnecting");

    const socket = new this.WS(`${this.opts.url}?${params.toString()}`);
    this.socket = socket;
    socket.onmessage = (event) => this.handleMessage(event.data);
    socket.onclose = (event?: { code?: number }) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.clearTimers();
      this.lastCloseCode = typeof event?.code === "number" ? event.code : null;
      const fatal = this.lastCloseCode !== null ? FATAL_CLOSE_CODES[this.lastCloseCode] : undefined;
      if (fatal && !this.fatalCode) this.fatalCode = fatal;
      if (this.wantOpen && this.opts.reconnect !== false && !this.fatalCode) {
        this.scheduleReconnect();
      } else {
        this.setStatus("closed");
      }
    };
    socket.onerror = () => {
      /* a close event always follows */
    };
  }

  private scheduleReconnect(): void {
    const min = this.opts.minDelayMs ?? 500;
    const max = this.opts.maxDelayMs ?? 8000;
    const delay = Math.min(max, min * 2 ** this.attempt) * (0.75 + Math.random() * 0.5);
    this.attempt += 1;
    this.setStatus("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.wantOpen && !this.socket) this.open();
    }, delay);
  }

  private handleMessage(data: unknown): void {
    let envelope: AnyEnvelope;
    try {
      envelope = JSON.parse(String(data)) as AnyEnvelope;
    } catch {
      return;
    }
    if (!envelope || typeof envelope.type !== "string") return;

    if (envelope.type === "hello") {
      const hello = envelope.payload as Hello;
      this.hello = hello;
      this.clientId = hello.clientId;
      this.storeId(hello.clientId);
      this.attempt = 0;
      this.offsetMs = hello.serverMs - this.now();
      this.syncSamples = [];
      this.setStatus("open");
      this.startSync();
    } else if (envelope.type === "time.pong") {
      const pong = envelope.payload as WsPayloads["time.pong"];
      const rtt = Math.max(0, this.now() - pong.t0);
      this.syncSamples.push({ rtt, offset: pong.serverMs - (pong.t0 + rtt / 2) });
      if (this.syncSamples.length > SYNC_KEEP) this.syncSamples.shift();
      this.offsetMs = this.syncSamples.reduce((best, s) => (s.rtt < best.rtt ? s : best)).offset;
    } else if (envelope.type === "error") {
      const error = envelope.payload as WsPayloads["error"];
      if (FATAL_CODES.has(error.code)) this.fatalCode = error.code;
    }

    for (const handler of this.anyHandlers) handler(envelope);
    const set = this.handlers.get(envelope.type);
    if (set) for (const handler of [...set]) handler(envelope.payload as never, envelope as never);
  }

  private startSync(): void {
    let sent = 0;
    const ping = () => {
      const socket = this.socket;
      if (!socket || socket.readyState !== 1) return;
      socket.send(JSON.stringify({ v: 1, type: "time.ping", to: null, payload: { t0: this.now() } }));
      sent += 1;
      this.syncTimer = setTimeout(ping, sent < SYNC_BURST ? SYNC_BURST_GAP_MS : SYNC_INTERVAL_MS);
    };
    if (this.syncTimer) clearTimeout(this.syncTimer);
    ping();
  }

  private clearTimers(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.reconnectTimer = this.syncTimer = null;
  }

  private setStatus(status: HubStatus): void {
    if (this.status === status) return;
    this.status = status;
    for (const handler of [...this.statusHandlers]) handler(status);
  }

  private readStoredId(): string | null {
    if (!this.opts.storageKey) return null;
    try {
      return globalThis.localStorage?.getItem(this.opts.storageKey) ?? null;
    } catch {
      return null;
    }
  }

  private storeId(id: string): void {
    if (!this.opts.storageKey) return;
    try {
      globalThis.localStorage?.setItem(this.opts.storageKey, id);
    } catch {
      /* private mode or blocked storage: the id simply is not remembered */
    }
  }
}
