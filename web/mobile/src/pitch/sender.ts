/**
 * Decides when pitch is measured and turns the worklet's batches into `pitch.frames`.
 *
 * Frames are wanted only while all of this holds: the microphone is on and delivering, it
 * is not muted (by the singer, by hold-to-sing, or by the phone itself), a song is playing,
 * and there is a host to send them to. Whether the audio connection is up does not matter:
 * scores must not depend on it (`contracts/README.md` section 6).
 */
import type { PitchFrames, PlaybackState, WsPayloads } from "@contracts";
import { createStore, type Store } from "../lib/store";
import { effectiveMuted, type MicMachineState } from "../mic/machine";
import type { PitchBatch } from "./framer";

export function framesWanted(mic: MicMachineState, playback: PlaybackState | null): boolean {
  return (
    mic.wanted &&
    mic.blocked === null &&
    mic.capture.kind === "ready" &&
    !mic.capture.systemMuted &&
    !effectiveMuted(mic) &&
    mic.hubOpen &&
    mic.hostConnected &&
    playback !== null &&
    playback.trackId !== null &&
    playback.status === "playing"
  );
}

/** Used when the browser does not say how long its microphone input buffers sound. */
export const DEFAULT_INPUT_LATENCY_MS = 20;
/** Sound waits about this long between the browser's capture and the worklet. */
export const PIPELINE_DELAY_MS = 10;
const MAX_INPUT_LATENCY_MS = 150;

/**
 * How long ago the sound a worklet block holds was captured, in milliseconds: the input
 * latency the browser reports for the track (`getSettings().latency`, in seconds), or a
 * typical value when it reports none, plus the hop from capture to worklet. An estimate:
 * the host searches a window around it.
 */
export function captureDelayMs(settings: { latency?: unknown } | null | undefined): number {
  const reported = settings?.latency;
  const input =
    typeof reported === "number" && Number.isFinite(reported) && reported >= 0 ? Math.min(reported * 1000, MAX_INPUT_LATENCY_MS) : DEFAULT_INPUT_LATENCY_MS;
  return input + PIPELINE_DELAY_MS;
}

/** The wire form of a batch. `clockOffsetMs` is server time minus this phone's clock. */
export function toPitchFrames(batch: PitchBatch, clockOffsetMs: number, delayMs: number): PitchFrames {
  return {
    startServerMs: Math.round((batch.firstFrameAtMs - delayMs + clockOffsetMs) * 10) / 10,
    hopMs: batch.hopMs,
    f0: batch.f0,
    rms: batch.rms,
  };
}

/** What the phone itself last measured: shown where the host's meter is not available. */
export interface PitchReading {
  /** Local time of the reading; 0 when there is none. */
  at: number;
  /** Loudest frame of the last batch (linear). */
  rms: number;
  /** Last sung pitch in the batch, in Hz; 0 when none. */
  f0: number;
}

export const NO_READING: PitchReading = { at: 0, rms: 0, f0: 0 };

export interface PitchSenderDeps {
  hub: {
    send(type: "pitch.frames", payload: WsPayloads["pitch.frames"]): boolean;
    serverNow(): number;
    playback: Store<PlaybackState | null>;
  };
  mic: { state: Store<MicMachineState>; stream: Store<MediaStream | null> };
  engine: { setStream(stream: MediaStream | null): void; setActive(active: boolean): void };
  now?: () => number;
}

export class PitchSender {
  readonly reading: Store<PitchReading> = createStore<PitchReading>(NO_READING);
  readonly counters = { sent: 0, dropped: 0, frames: 0 };

  private readonly deps: PitchSenderDeps;
  private readonly now: () => number;
  private readonly unsubscribe: Array<() => void> = [];
  private delayMs = captureDelayMs(null);
  private wanted = false;

  constructor(deps: PitchSenderDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.unsubscribe.push(
      deps.mic.stream.subscribe(() => this.onStream()),
      deps.mic.state.subscribe(() => this.update()),
      deps.hub.playback.subscribe(() => this.update()),
    );
    this.onStream();
  }

  destroy(): void {
    for (const off of this.unsubscribe.splice(0)) off();
    this.deps.engine.setActive(false);
    this.deps.engine.setStream(null);
  }

  /** A batch from the worklet. */
  handleBatch(batch: PitchBatch): void {
    // Sound measured just before a pause or a mute can arrive just after it: not sent.
    if (!this.isWanted() || !Number.isFinite(batch.firstFrameAtMs)) {
      this.counters.dropped += 1;
      return;
    }
    const clockOffsetMs = this.deps.hub.serverNow() - this.now();
    if (this.deps.hub.send("pitch.frames", toPitchFrames(batch, clockOffsetMs, this.delayMs))) {
      this.counters.sent += 1;
      this.counters.frames += batch.f0.length;
    } else {
      this.counters.dropped += 1;
    }
    let rms = 0;
    let f0 = 0;
    for (let i = 0; i < batch.f0.length; i++) {
      if (batch.rms[i] > rms) rms = batch.rms[i];
      if (batch.f0[i] > 0) f0 = batch.f0[i];
    }
    this.reading.set({ at: this.now(), rms, f0 });
  }

  private isWanted(): boolean {
    return framesWanted(this.deps.mic.state.get(), this.deps.hub.playback.get());
  }

  private onStream(): void {
    const stream = this.deps.mic.stream.get();
    let settings: MediaTrackSettings | null = null;
    try {
      settings = stream?.getAudioTracks()[0]?.getSettings() ?? null;
    } catch {
      settings = null;
    }
    this.delayMs = captureDelayMs(settings as { latency?: unknown } | null);
    this.deps.engine.setStream(stream);
    this.update();
  }

  private update(): void {
    const wanted = this.isWanted();
    if (wanted === this.wanted) return;
    this.wanted = wanted;
    if (!wanted) this.reading.set(NO_READING);
    this.deps.engine.setActive(wanted);
  }
}
