/**
 * Keeps the screen awake while the microphone is on. A phone that locks stops capturing,
 * so this matters more than it looks. The browser drops the lock whenever the page is
 * hidden; `refresh()` asks for it again when the page comes back.
 */

export type WakeLockStatus = "idle" | "held" | "unsupported" | "failed";

interface SentinelLike {
  released: boolean;
  release(): Promise<void>;
  addEventListener(type: "release", listener: () => void): void;
}

export interface WakeLockApi {
  request(type: "screen"): Promise<SentinelLike>;
}

export class WakeLockKeeper {
  status: WakeLockStatus = "idle";

  private readonly api: WakeLockApi | null;
  private readonly isVisible: () => boolean;
  private readonly onChange: (status: WakeLockStatus) => void;
  private wanted = false;
  private sentinel: SentinelLike | null = null;
  private pending = false;

  constructor(options: { api: WakeLockApi | null; isVisible: () => boolean; onChange?: (status: WakeLockStatus) => void }) {
    this.api = options.api;
    this.isVisible = options.isVisible;
    this.onChange = options.onChange ?? (() => {});
  }

  /** Say whether the screen should be kept awake from now on. */
  set(wanted: boolean): void {
    if (this.wanted === wanted) {
      if (wanted) this.refresh();
      return;
    }
    this.wanted = wanted;
    if (wanted) {
      this.refresh();
    } else {
      const sentinel = this.sentinel;
      this.sentinel = null;
      if (sentinel && !sentinel.released) void sentinel.release().catch(() => {});
      this.setStatus(this.api ? "idle" : "unsupported");
    }
  }

  /** Ask again if the lock is wanted but not held (call when the page becomes visible). */
  refresh(): void {
    if (!this.wanted) return;
    if (!this.api) {
      this.setStatus("unsupported");
      return;
    }
    if (this.pending || (this.sentinel && !this.sentinel.released) || !this.isVisible()) return;
    this.pending = true;
    this.api.request("screen").then(
      (sentinel) => {
        this.pending = false;
        if (!this.wanted) {
          void sentinel.release().catch(() => {});
          return;
        }
        this.sentinel = sentinel;
        sentinel.addEventListener("release", () => {
          if (this.sentinel === sentinel) {
            this.sentinel = null;
            if (this.wanted) this.setStatus("idle");
          }
        });
        this.setStatus("held");
      },
      () => {
        // Refused: low battery, power-saving mode, or the page was hidden in the meantime.
        this.pending = false;
        if (this.wanted) this.setStatus("failed");
      },
    );
  }

  private setStatus(status: WakeLockStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.onChange(status);
  }
}
