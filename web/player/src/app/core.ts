/**
 * What every feature module gets from the controller: the store, the hub connection,
 * the REST client and a way to tell the person something.
 */
import type { HubClient } from "@contracts";
import type { Api } from "../api/rest";
import type { AudioEngine } from "../audio/engine";
import type { MicBus } from "../audio/micBus";
import type { Store } from "../lib/store";
import type { AppState, Notice, NoticeKind } from "./state";

export interface NotifyOptions {
  sticky?: boolean;
  key?: string;
  actionLabel?: string;
  action?: () => void;
  /** Milliseconds before the notice goes away by itself (ignored when sticky). */
  ttlMs?: number;
}

export interface Core {
  readonly store: Store<AppState>;
  readonly hub: HubClient<"host">;
  readonly api: Api;
  readonly engine: AudioEngine;
  readonly micBus: MicBus;
  notify(kind: NoticeKind, text: string, options?: NotifyOptions): number;
  dismissNotice(idOrKey: number | string): void;
}

const DEFAULT_TTL_MS = 6000;

/** Notice handling shared by the controller. */
export class Notices {
  private nextId = 1;
  private timers = new Map<number, ReturnType<typeof setTimeout>>();

  constructor(private readonly store: Store<AppState>) {}

  notify(kind: NoticeKind, text: string, options: NotifyOptions = {}): number {
    const id = this.nextId++;
    const notice: Notice = {
      id,
      kind,
      text,
      sticky: options.sticky ?? false,
      key: options.key,
      actionLabel: options.actionLabel,
      action: options.action,
    };
    this.store.set((state) => {
      const kept = state.notices.filter((n) => {
        const replaced = options.key !== undefined && n.key === options.key;
        if (replaced) this.clearTimer(n.id);
        return !replaced;
      });
      // Keep the stack short: the oldest non-sticky notices give way.
      while (kept.length >= 4) {
        const victim = kept.find((n) => !n.sticky) ?? kept[0];
        this.clearTimer(victim.id);
        kept.splice(kept.indexOf(victim), 1);
      }
      return { notices: [...kept, notice] };
    });
    if (!notice.sticky) {
      this.timers.set(
        id,
        setTimeout(() => this.dismiss(id), options.ttlMs ?? DEFAULT_TTL_MS),
      );
    }
    return id;
  }

  dismiss(idOrKey: number | string): void {
    this.store.set((state) => ({
      notices: state.notices.filter((n) => {
        const match = typeof idOrKey === "number" ? n.id === idOrKey : n.key === idOrKey;
        if (match) this.clearTimer(n.id);
        return !match;
      }),
    }));
  }

  dispose(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private clearTimer(id: number): void {
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
  }
}
