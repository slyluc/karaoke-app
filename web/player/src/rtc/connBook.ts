/**
 * `connId` bookkeeping for the answering side (contracts/README.md section 5).
 *
 * Each phone numbers its connection attempts 1, 2, 3, ... Both sides ignore `rtc.*`
 * messages whose connId is older than the current one. An offer with `iceRestart` on the
 * current connId renegotiates the same connection. `connId: null` in a hangup means
 * "everything with this peer" and also resets the numbering, because a phone that reloaded
 * its page starts again at 1.
 *
 * Pure state, no WebRTC objects: the mic feature asks this what to do with each message.
 */

export type OfferDecision =
  /** Create a new peer connection (closing the previous one for this phone when `replaces`). */
  | { action: "new"; replaces: boolean }
  /** Apply the offer to the existing peer connection (ICE restart or a repeated offer). */
  | { action: "renegotiate" }
  | { action: "ignore" };

export type HangupDecision = "close" | "ignore";

interface Entry {
  /** Highest connId seen from this phone. */
  current: number;
  /** True while a peer connection exists for `current`. */
  live: boolean;
}

export class ConnBook {
  private readonly entries = new Map<string, Entry>();

  /** connId of this phone's current attempt (0 when none has been seen). */
  currentOf(clientId: string): number {
    return this.entries.get(clientId)?.current ?? 0;
  }

  isLive(clientId: string): boolean {
    return this.entries.get(clientId)?.live ?? false;
  }

  onOffer(clientId: string, connId: number): OfferDecision {
    const entry = this.entries.get(clientId);
    if (!entry) {
      this.entries.set(clientId, { current: connId, live: true });
      return { action: "new", replaces: false };
    }
    if (connId < entry.current) return { action: "ignore" };
    if (connId === entry.current && entry.live) return { action: "renegotiate" };
    const replaces = entry.live;
    entry.current = connId;
    entry.live = true;
    return { action: "new", replaces };
  }

  /** May this ICE candidate be given to the current peer connection? */
  acceptsIce(clientId: string, connId: number): boolean {
    const entry = this.entries.get(clientId);
    return !!entry && entry.live && connId === entry.current;
  }

  /** Is `connId` still the attempt this phone is on? (Checked again after every await.) */
  isCurrent(clientId: string, connId: number): boolean {
    const entry = this.entries.get(clientId);
    return !!entry && entry.live && connId === entry.current;
  }

  onHangup(clientId: string, connId: number | null): HangupDecision {
    const entry = this.entries.get(clientId);
    if (connId === null) {
      // Every connection with this peer, and its numbering starts over.
      this.entries.delete(clientId);
      return entry?.live ? "close" : "ignore";
    }
    if (!entry) return "ignore";
    if (connId < entry.current) return "ignore";
    const wasLive = entry.live;
    // A hangup for the current attempt (or one we never saw an offer for) ends it; anything
    // older than this is stale from now on.
    entry.current = connId;
    entry.live = false;
    return wasLive ? "close" : "ignore";
  }

  /** The host closed this phone's connection itself (error, phone left the room). */
  markClosed(clientId: string): void {
    const entry = this.entries.get(clientId);
    if (entry) entry.live = false;
  }

  /** The phone is gone: forget its numbering. */
  forget(clientId: string): void {
    this.entries.delete(clientId);
  }

  /** The signalling channel dropped: every connection is void and numbering starts over. */
  reset(): void {
    this.entries.clear();
  }

  liveClients(): string[] {
    return [...this.entries].filter(([, entry]) => entry.live).map(([id]) => id);
  }
}
