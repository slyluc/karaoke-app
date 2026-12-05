/**
 * The phone's connection to the hub: one `HubClient` (from the contracts) plus the state
 * the screens read. It lives outside React so a re-render can never open a second socket.
 */
import {
  HubClient,
  type AnyEnvelope,
  type Envelope,
  type Hello,
  type MixerState,
  type PhoneSendable,
  type PlaybackState,
  type QueueItem,
  type RoomState,
  type WsPayloads,
  type WsType,
} from "@contracts";
import type { Api } from "../lib/api";
import type { DebugOptions } from "../lib/debug";
import { STORAGE_KEYS } from "../lib/join";
import { createStore, type Store } from "../lib/store";

export type ConnPhase =
  /** Not joined yet (no name chosen). */
  | "idle"
  /** First connection in progress. */
  | "connecting"
  | "open"
  /** Was connected; trying to get back. */
  | "reconnecting"
  /** Another tab or window took over this singer (`CLIENT_REPLACED`). */
  | "replaced"
  /** The server does not accept the token of this join link (`UNAUTHORIZED`). */
  | "expired";

export interface ConnState {
  phase: ConnPhase;
  /** Not connected for several seconds: show the "same Wi-Fi?" help. */
  struggling: boolean;
  /**
   * Result of the last reachability check while struggling: the server answers plain web
   * requests ("ok") or not ("unreachable"). null until checked.
   */
  probe: "ok" | "unreachable" | null;
}

export interface Me {
  clientId: string;
  name: string;
  color: string;
}

export interface Toast {
  id: number;
  text: string;
  tone: "info" | "warn" | "good";
}

type Handler<K extends WsType> = (payload: WsPayloads[K], envelope: Envelope<K>) => void;

export interface SessionOptions {
  token: string;
  /** WebSocket URL without query string. */
  url: string;
  api: Api;
  debug: DebugOptions;
  WebSocketImpl?: typeof WebSocket;
  now?: () => number;
}

const STRUGGLE_AFTER_MS = 5000;
const PROBE_EVERY_MS = 8000;
const LIVENESS_EVERY_MS = 15000;
const LIVENESS_TIMEOUT_MS = 5000;
const FALLBACK_COLOR = "#ff5c8a";

export class Session {
  readonly conn: Store<ConnState> = createStore<ConnState>({ phase: "idle", struggling: false, probe: null });
  readonly me: Store<Me | null> = createStore<Me | null>(null);
  readonly room: Store<RoomState | null> = createStore<RoomState | null>(null);
  readonly playback: Store<PlaybackState | null> = createStore<PlaybackState | null>(null);
  readonly mixer: Store<MixerState | null> = createStore<MixerState | null>(null);
  readonly queue: Store<QueueItem[]> = createStore<QueueItem[]>([]);
  readonly toasts: Store<Toast[]> = createStore<Toast[]>([]);

  /** Every message sent, newest last (development builds only; used by the tests). */
  readonly sentLog: Array<{ type: string; payload: unknown; at: number }> = [];

  private readonly opts: SessionOptions;
  private readonly now: () => number;
  private hub: HubClient<"phone"> | null = null;
  private hubGeneration = 0;
  private everOpen = false;
  private handlers = new Map<string, Set<Handler<WsType>>>();
  private openHandlers = new Set<(hello: Hello) => void>();
  private downHandlers = new Set<() => void>();
  private struggleTimer: ReturnType<typeof setTimeout> | null = null;
  private livenessTimer: ReturnType<typeof setInterval> | null = null;
  private livenessDeadline: ReturnType<typeof setTimeout> | null = null;
  private lastSocket: WebSocket | null = null;
  private nextToastId = 1;

  constructor(options: SessionOptions) {
    this.opts = options;
    this.now = options.now ?? (() => Date.now());
  }

  // ------------------------------------------------------------------ lifecycle

  get clientId(): string | null {
    return this.hub?.clientId ?? this.me.get()?.clientId ?? null;
  }

  get isOpen(): boolean {
    return this.conn.get().phase === "open";
  }

  /** Connect to the hub under this name. Calling it again reconnects with the new name. */
  join(name: string): void {
    this.dispose(false);
    const generation = ++this.hubGeneration;
    const debug = this.opts.debug;

    if (debug.has("expired")) {
      this.conn.set({ phase: "expired", struggling: false, probe: null });
      return;
    }

    const Base = this.opts.WebSocketImpl ?? WebSocket;
    const session = this;
    /** Lets the session see close codes (the hub client itself does not expose them). */
    class ObservedWebSocket extends Base {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        session.lastSocket = this;
        this.addEventListener("close", (event) => {
          if (generation === session.hubGeneration) session.handleSocketClose((event as CloseEvent).code);
        });
      }
    }

    const hub = new HubClient<"phone">({
      url: debug.has("unreachable") ? `${this.opts.url}-unreachable` : this.opts.url,
      role: "phone",
      token: this.opts.token,
      name,
      storageKey: STORAGE_KEYS.clientId,
      WebSocketImpl: ObservedWebSocket as unknown as typeof WebSocket,
      now: this.now,
    });
    this.hub = hub;

    hub.onStatus((status) => {
      if (generation !== this.hubGeneration) return;
      if (status === "open") return; // handled on `hello`, which carries the room
      if (status === "connecting" || status === "reconnecting") {
        this.enterWaiting();
      } else if (status === "closed") {
        if (hub.fatalCode === "CLIENT_REPLACED") this.stopFor("replaced");
        else if (hub.fatalCode === "UNAUTHORIZED") this.stopFor("expired");
      }
    });

    hub.onAny((envelope) => {
      if (generation !== this.hubGeneration) return;
      this.handleEnvelope(envelope);
    });

    this.conn.set({ phase: this.everOpen ? "reconnecting" : "connecting", struggling: false, probe: null });
    hub.connect();
    this.armStruggleTimer();

    if (debug.has("replaced")) {
      // Behave as if the hub had told us another tab took over.
      setTimeout(() => {
        if (generation !== this.hubGeneration) return;
        hub.close();
        this.stopFor("replaced");
      }, 400);
    }
  }

  /** After `CLIENT_REPLACED`: connect again from here (which replaces the other tab in turn). */
  takeOver(): void {
    const name = this.me.get()?.name ?? this.lastName;
    if (name) this.join(name);
  }

  /** Force a reconnect now instead of waiting for the back-off (page became visible, Wi-Fi is back…). */
  kick(): void {
    const hub = this.hub;
    const phase = this.conn.get().phase;
    if (!hub || phase === "replaced" || phase === "expired" || phase === "idle") return;
    this.clearLivenessDeadline();
    const wasOpen = phase === "open";
    hub.close();
    if (wasOpen) this.notifyDown();
    this.conn.set({ ...this.conn.get(), phase: this.everOpen ? "reconnecting" : "connecting" });
    hub.connect();
    this.armStruggleTimer();
  }

  /**
   * Is the socket really alive? A phone coming back from the background can hold a socket
   * that looks open but is dead. Ask for a pong; reconnect when none arrives in time.
   */
  checkAlive(timeoutMs: number = LIVENESS_TIMEOUT_MS): void {
    const hub = this.hub;
    if (!hub) return;
    const phase = this.conn.get().phase;
    if (phase === "reconnecting" || phase === "connecting") {
      this.kick();
      return;
    }
    if (phase !== "open" || this.livenessDeadline) return;
    if (!this.send("time.ping", { t0: this.now() })) {
      this.kick();
      return;
    }
    this.livenessDeadline = setTimeout(() => {
      this.livenessDeadline = null;
      this.kick();
    }, timeoutMs);
  }

  /** Stop everything (page is going away, or a rename is about to reconnect). */
  dispose(resetIdentity = true): void {
    this.hubGeneration += 1;
    this.clearTimers();
    const wasOpen = this.conn.get().phase === "open";
    this.hub?.close();
    this.hub = null;
    if (wasOpen) this.notifyDown();
    if (resetIdentity) {
      this.conn.set({ phase: "idle", struggling: false, probe: null });
    }
  }

  // ------------------------------------------------------------------ messaging

  send<K extends PhoneSendable>(type: K, payload: WsPayloads[K]): boolean {
    const sent = this.hub?.send(type, payload) ?? false;
    if (this.opts.debug.enabled && sent) {
      this.sentLog.push({ type, payload, at: this.now() });
      if (this.sentLog.length > 2000) this.sentLog.splice(0, 500);
    }
    return sent;
  }

  on<K extends WsType>(type: K, handler: Handler<K>): () => void {
    let set = this.handlers.get(type);
    if (!set) this.handlers.set(type, (set = new Set()));
    set.add(handler as unknown as Handler<WsType>);
    return () => set.delete(handler as unknown as Handler<WsType>);
  }

  /** Called with every `hello`: the hub connection is (again) usable. */
  onOpen(handler: (hello: Hello) => void): () => void {
    this.openHandlers.add(handler);
    return () => this.openHandlers.delete(handler);
  }

  /** Called when an open connection stops being usable. */
  onDown(handler: () => void): () => void {
    this.downHandlers.add(handler);
    return () => this.downHandlers.delete(handler);
  }

  serverNow(): number {
    return this.hub ? this.hub.serverNow() : this.now();
  }

  toast(text: string, tone: Toast["tone"] = "info"): void {
    const id = this.nextToastId++;
    const current = this.toasts.get().filter((toast) => toast.text !== text);
    this.toasts.set([...current.slice(-2), { id, text, tone }]);
  }

  dismissToast(id: number): void {
    this.toasts.set(this.toasts.get().filter((toast) => toast.id !== id));
  }

  /** Development only: cut the socket as a network drop would. */
  debugDropSocket(): void {
    this.lastSocket?.close();
  }

  // ------------------------------------------------------------------ internals

  private lastName: string | null = null;

  private handleEnvelope(envelope: AnyEnvelope): void {
    this.clearLivenessDeadline();

    switch (envelope.type) {
      case "hello": {
        const hello = envelope.payload;
        this.everOpen = true;
        this.lastName = hello.name;
        this.clearStruggleTimer();
        this.me.set({ clientId: hello.clientId, name: hello.name, color: hello.color ?? FALLBACK_COLOR });
        this.room.set(hello.room);
        this.conn.set({ phase: "open", struggling: false, probe: null });
        this.armLiveness();
        for (const handler of [...this.openHandlers]) handler(hello);
        break;
      }
      case "room.state":
        this.room.set(envelope.payload);
        break;
      case "playback.state":
        this.playback.set(envelope.payload);
        break;
      case "mixer.state":
        this.mixer.set(envelope.payload);
        break;
      case "queue.state":
        this.queue.set(envelope.payload.items);
        break;
      case "error":
        this.handleError(envelope.payload);
        break;
      default:
        break;
    }

    const set = this.handlers.get(envelope.type);
    if (set) for (const handler of [...set]) handler(envelope.payload as never, envelope as never);
  }

  private handleError(error: WsPayloads["error"]): void {
    switch (error.code) {
      case "NO_HOST":
        if (error.replyTo === "playback.command" || error.replyTo === "mixer.command" || error.replyTo === "mic.panic") {
          this.toast("The karaoke screen is not open, so that did nothing.", "warn");
        }
        break;
      case "NOT_FOUND":
        if (error.replyTo === "queue.command") this.toast("That song is no longer there.", "warn");
        break;
      case "ROOM_FULL":
      case "CLIENT_REPLACED":
      case "UNAUTHORIZED":
      case "HOST_REPLACED":
        break; // handled elsewhere
      default:
        console.warn("hub error", error);
        if (error.replyTo && error.replyTo !== "rtc.ice" && error.replyTo !== "rtc.hangup" && error.replyTo !== "mic.state") {
          this.toast("That did not go through. Try again.", "warn");
        }
    }
  }

  private handleSocketClose(code: number): void {
    // 4401: the real server refuses the token on the WebSocket handshake.
    if (code === 4401) {
      this.hub?.close();
      this.stopFor("expired");
    }
  }

  private enterWaiting(): void {
    const current = this.conn.get();
    const wasOpen = current.phase === "open";
    if (current.phase === "replaced" || current.phase === "expired") return;
    this.clearLivenessDeadline();
    this.stopLiveness();
    this.conn.set({ ...current, phase: this.everOpen ? "reconnecting" : "connecting" });
    if (wasOpen) this.notifyDown();
    this.armStruggleTimer();
  }

  private stopFor(phase: "replaced" | "expired"): void {
    const wasOpen = this.conn.get().phase === "open";
    this.clearTimers();
    this.conn.set({ phase, struggling: false, probe: null });
    if (wasOpen) this.notifyDown();
  }

  private notifyDown(): void {
    for (const handler of [...this.downHandlers]) handler();
  }

  private armStruggleTimer(): void {
    if (this.struggleTimer) return;
    const generation = this.hubGeneration;
    const check = async () => {
      this.struggleTimer = null;
      if (generation !== this.hubGeneration) return;
      const phase = this.conn.get().phase;
      if (phase !== "connecting" && phase !== "reconnecting") return;
      const result = this.opts.debug.has("unreachable") ? "unreachable" : await this.opts.api.probe();
      if (generation !== this.hubGeneration) return;
      const after = this.conn.get();
      if (after.phase !== "connecting" && after.phase !== "reconnecting") return;
      if (result === "unauthorized") {
        this.hub?.close();
        this.stopFor("expired");
        return;
      }
      this.conn.set({ ...after, struggling: true, probe: result });
      this.struggleTimer = setTimeout(check, PROBE_EVERY_MS);
    };
    this.struggleTimer = setTimeout(check, STRUGGLE_AFTER_MS);
  }

  private clearStruggleTimer(): void {
    if (this.struggleTimer) clearTimeout(this.struggleTimer);
    this.struggleTimer = null;
  }

  private armLiveness(): void {
    this.stopLiveness();
    this.livenessTimer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      this.checkAlive();
    }, LIVENESS_EVERY_MS);
  }

  private stopLiveness(): void {
    if (this.livenessTimer) clearInterval(this.livenessTimer);
    this.livenessTimer = null;
  }

  private clearLivenessDeadline(): void {
    if (this.livenessDeadline) clearTimeout(this.livenessDeadline);
    this.livenessDeadline = null;
  }

  private clearTimers(): void {
    this.clearStruggleTimer();
    this.stopLiveness();
    this.clearLivenessDeadline();
  }
}
