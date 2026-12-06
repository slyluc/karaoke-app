/**
 * The queue. The server owns it (`queue.state`); this screen shows it, sends
 * `queue.command`s, and is the one that takes the next song off it: on "next" or when a
 * song ends, item 0 is removed and loaded. The song on stage is never in the queue.
 */
import type { QueueCommand, QueueItem } from "@contracts";
import type { Core } from "./core";
import type { PlaybackFeature } from "./playbackFeature";

/** After a song ends, the next one starts by itself after this pause (time to hand over the phone). */
export const UP_NEXT_DELAY_MS = 6000;

function command(patch: Partial<QueueCommand> & Pick<QueueCommand, "action">): QueueCommand {
  return { trackId: null, queueId: null, toIndex: null, ...patch };
}

export class QueueFeature {
  private offs: Array<() => void> = [];
  private upNextTimer: ReturnType<typeof setTimeout> | null = null;
  /** While true (the lyric editor is open), a song that ends is not followed by the next one. */
  private held = false;
  /**
   * Asked when a song ends: how long to wait before announcing the next one. Scoring uses it
   * to show the results card first.
   */
  delayUpNext: (() => number) | null = null;

  constructor(
    private readonly core: Core,
    private readonly playback: PlaybackFeature,
  ) {}

  start(): void {
    const { store } = this.core;
    this.playback.onSongEnded = () => this.scheduleUpNext();
    // Pressing play with an empty stage starts the first song in the queue.
    this.playback.onPlayWithNothingLoaded = () => this.next();
    this.offs.push(
      store.subscribe(() => {
        const state = store.get();
        if (!state.upNext) return;
        // The countdown only makes sense while the finished song is still on stage and the item is still first in line.
        const first = state.queue[0];
        if (state.playback.status !== "ended" || !first || first.queueId !== state.upNext.queueId) this.cancelUpNext();
      }),
    );
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) off();
    this.clearTimer();
    this.playback.onSongEnded = null;
    this.playback.onPlayWithNothingLoaded = null;
  }

  get items(): QueueItem[] {
    return this.core.store.get().queue;
  }

  /** The name to show as the singer of a queued song: nobody in particular when it was queued on this screen. */
  private singerOf(item: QueueItem): string | null {
    return item.requestedById === this.core.store.get().hostClientId ? null : item.requestedBy;
  }

  // ------------------------------------------------------------------ commands to the server

  add(trackId: string): boolean {
    return this.send(command({ action: "add", trackId }));
  }

  remove(queueId: string): boolean {
    return this.send(command({ action: "remove", queueId }));
  }

  move(queueId: string, toIndex: number): boolean {
    return this.send(command({ action: "move", queueId, toIndex: Math.max(0, Math.round(toIndex)) }));
  }

  clear(): boolean {
    return this.send(command({ action: "clear" }));
  }

  private send(payload: QueueCommand): boolean {
    const sent = this.core.hub.send("queue.command", payload);
    if (!sent) this.core.notify("error", "The queue can't be changed right now: the karaoke app is not connected.", { key: "queue-offline" });
    return sent;
  }

  // ------------------------------------------------------------------ taking the next song

  /**
   * "Next": take the first song off the queue and put it on stage, playing.
   * With an empty queue the current song simply ends. Returns true when a song was taken.
   */
  next(): boolean {
    this.cancelUpNext();
    const first = this.items[0];
    if (!first) {
      this.playback.finish();
      return false;
    }
    if (!this.remove(first.queueId)) return false;
    // Do not wait for the server's queue.state: a second "next" must not take the same song again.
    this.core.store.set((state) => ({ queue: state.queue.filter((item) => item.queueId !== first.queueId) }));
    void this.playback.loadTrack(first.trackId, { autoplay: true, requestedBy: this.singerOf(first) });
    return true;
  }

  /** The song on stage ended by itself: announce the next one and start it after a short pause. */
  private scheduleUpNext(): void {
    if (!this.items[0] || this.held) return;
    this.clearTimer();
    const wait = this.delayUpNext?.() ?? 0;
    if (wait <= 0) {
      this.announceUpNext();
      return;
    }
    this.upNextTimer = setTimeout(() => {
      this.upNextTimer = null;
      // Only if the finished song is still on stage (nobody played it again or moved on).
      if (this.core.store.get().playback.status === "ended" && !this.held) this.announceUpNext();
    }, wait);
  }

  private announceUpNext(): void {
    const first = this.items[0];
    if (!first) return;
    this.clearTimer();
    this.core.store.set({
      upNext: { queueId: first.queueId, title: first.title, artist: first.artist, requestedBy: this.singerOf(first), startsAtMs: Date.now() + UP_NEXT_DELAY_MS },
    });
    this.upNextTimer = setTimeout(() => {
      this.upNextTimer = null;
      this.next();
    }, UP_NEXT_DELAY_MS);
  }

  /**
   * Stop (or allow again) the automatic start of the next song. The lyric editor holds it:
   * a song played to its end while someone is editing must not be replaced by the next one.
   */
  holdAutoAdvance(hold: boolean): void {
    this.held = hold;
    if (hold) this.cancelUpNext();
  }

  /** Stay on the finished song; the queue is left as it is. */
  cancelUpNext(): void {
    this.clearTimer();
    if (this.core.store.get().upNext) this.core.store.set({ upNext: null });
  }

  private clearTimer(): void {
    if (this.upNextTimer) clearTimeout(this.upNextTimer);
    this.upNextTimer = null;
  }
}
