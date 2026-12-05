/**
 * The audio engine. Framework-free: React never touches Web Audio, it only calls this.
 *
 * Graph (music side):
 *
 *   stem source ─▶ stem gain ─┐
 *   stem source ─▶ stem gain ─┼─▶ music bus ─▶ master gain ─▶ limiter ─▶ destination
 *   stem source ─▶ stem gain ─┘                    ▲
 *                                                  └── microphone monitor (see micBus.ts)
 *
 * - Every stem's AudioBufferSourceNode is started with the same `when`, so the stems are
 *   sample-synchronous. Pause and seek stop the nodes and create new ones at the new offset.
 * - The position is the audio clock. `position()` is what is being *heard*: the rendered
 *   position minus the output latency.
 * - Gain changes are short exponential ramps, never steps (no zipper noise).
 */
import type { Track } from "@contracts";
import { createTap, type Level, type LevelTap } from "./levels";
import { STEM_NAMES, type StemName } from "./mixerState";
import {
  hasEnded,
  heardPosition,
  pauseAt,
  publishPoint,
  renderedPosition,
  restAt,
  startAt,
  START_LEAD_SEC,
  type PublishPoint,
  type Transport,
} from "./transport";

/** Time constant of gain ramps: about 95 % of the way there after 40 ms. */
export const GAIN_RAMP_SEC = 0.013;

export function rampTo(param: AudioParam, value: number, now: number, timeConstant: number = GAIN_RAMP_SEC): void {
  param.cancelScheduledValues(now);
  param.setTargetAtTime(value, now, timeConstant);
}

/**
 * The engine never runs faster than this. Some sound cards are set to 96 or 192 kHz; at the
 * device's own rate every decoded song would take two to four times the memory (a four-minute
 * song is over a gigabyte at 192 kHz) and every filter the same factor more work, for nothing
 * anyone can hear.
 */
export const MAX_SAMPLE_RATE = 48000;

/**
 * One interactive-latency AudioContext at the output device's own rate (no resampling on the
 * way out), unless that rate is above `MAX_SAMPLE_RATE`.
 */
export function createAudioContext(): AudioContext {
  const context = new AudioContext({ latencyHint: "interactive" });
  if (context.sampleRate <= MAX_SAMPLE_RATE) return context;
  void context.close();
  return new AudioContext({ latencyHint: "interactive", sampleRate: MAX_SAMPLE_RATE });
}

/**
 * Chrome's DynamicsCompressorNode adds make-up gain on its own, derived from its settings:
 * the gain reduction a full-scale signal would get, raised to the power 0.6. Used as a
 * limiter that would quietly make everything below the threshold louder, so each limiter in
 * this app is followed by a trim that takes exactly that boost back out.
 * (Hard knee: a full-scale input comes out at `threshold * (1 - 1 / ratio)` dB.)
 */
export function limiterMakeupGain(thresholdDb: number, ratio: number): number {
  const fullScaleOutDb = thresholdDb * (1 - 1 / ratio);
  return 10 ** ((-fullScaleOutDb * 0.6) / 20);
}

export interface LimiterSettings {
  thresholdDb: number;
  ratio: number;
  attackSec: number;
  releaseSec: number;
}

/** A limiter (hard-knee compressor plus make-up compensation). Returns its input and output nodes. */
export function createLimiter(ctx: BaseAudioContext, settings: LimiterSettings): { input: DynamicsCompressorNode; output: GainNode } {
  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = settings.thresholdDb;
  compressor.knee.value = 0;
  compressor.ratio.value = settings.ratio;
  compressor.attack.value = settings.attackSec;
  compressor.release.value = settings.releaseSec;
  const trim = ctx.createGain();
  trim.gain.value = 1 / limiterMakeupGain(settings.thresholdDb, settings.ratio);
  compressor.connect(trim);
  return { input: compressor, output: trim };
}

export interface LoadOptions {
  /** Fetch one stem file of the track as bytes. */
  fetchStem: (path: string, signal: AbortSignal) => Promise<ArrayBuffer>;
  signal: AbortSignal;
  /** 0..1 while stems download and decode. */
  onProgress?: (fraction: number) => void;
}

interface StemChannel {
  gain: GainNode;
  tap: LevelTap;
  buffer: AudioBuffer | null;
  source: AudioBufferSourceNode | null;
  /** The gain most recently asked for (the AudioParam ramps towards it). */
  target: number;
}

export interface EngineDebug {
  contextState: AudioContextState;
  sampleRate: number;
  currentTime: number;
  baseLatencySec: number;
  outputLatencySec: number;
  loaded: boolean;
  playing: boolean;
  duration: number;
  renderedPosition: number;
  heardPosition: number;
  anchorCtx: number;
  anchorPos: number;
  /** `when` and `offset` passed to each stem's `start()` the last time playback started. */
  lastStart: Array<{ stem: StemName; when: number; offset: number }> | null;
  stems: Record<StemName, { present: boolean; target: number; gain: number; level: Level; frames: number }>;
  master: { target: number; gain: number; level: Level };
}

export class AudioEngine {
  readonly ctx: AudioContext;
  /** Sum of the stems. */
  readonly musicBus: GainNode;
  /** Everything that reaches the speakers passes through here (music and microphone monitor). */
  readonly master: GainNode;
  readonly limiter: DynamicsCompressorNode;

  /** Called when the song reaches its end by itself. */
  onEnded: (() => void) | null = null;
  /** Called when the AudioContext starts, suspends or closes. */
  onContextState: ((state: AudioContextState) => void) | null = null;

  private readonly stems: Record<StemName, StemChannel>;
  private readonly masterTap: LevelTap;
  private masterTarget = 0.9;
  private transport: Transport = restAt(0, 0);
  private loaded = false;
  /** Bumped whenever sources are stopped or restarted, so stale `onended` callbacks are ignored. */
  private generation = 0;
  private lastStart: EngineDebug["lastStart"] = null;

  constructor(context?: AudioContext) {
    // Created up front (suspended until a user gesture) so stems can be decoded and
    // microphones attached before anyone presses Start.
    this.ctx = context ?? createAudioContext();
    const ctx = this.ctx;

    this.musicBus = ctx.createGain();
    this.master = ctx.createGain();
    this.master.gain.value = this.masterTarget;

    // A DynamicsCompressor set up as a limiter: hard knee, high ratio, fast attack.
    // It only catches peaks when several loud stems and voices add up.
    const limiter = createLimiter(ctx, { thresholdDb: -2, ratio: 20, attackSec: 0.002, releaseSec: 0.15 });
    this.limiter = limiter.input;

    this.musicBus.connect(this.master);
    this.master.connect(limiter.input);
    limiter.output.connect(ctx.destination);
    this.masterTap = createTap(ctx, limiter.output);

    const makeStem = (target: number): StemChannel => {
      const gain = ctx.createGain();
      gain.gain.value = target;
      gain.connect(this.musicBus);
      return { gain, tap: createTap(ctx, gain), buffer: null, source: null, target };
    };
    this.stems = { instrumental: makeStem(1), lead: makeStem(0), backing: makeStem(1) };

    ctx.onstatechange = () => this.onContextState?.(ctx.state);
  }

  // ------------------------------------------------------------------ context

  get running(): boolean {
    return this.ctx.state === "running";
  }

  /** Resume the AudioContext. Must be called from a user gesture (the Start button). */
  async start(): Promise<void> {
    if (this.ctx.state !== "running") await this.ctx.resume();
  }

  /** Seconds between a sample being rendered and it leaving the speakers, as the browser reports it. */
  outputLatencySec(): number {
    const output = this.ctx.outputLatency;
    if (Number.isFinite(output) && output > 0) return output;
    const base = this.ctx.baseLatency;
    return Number.isFinite(base) && base > 0 ? base : 0;
  }

  // ------------------------------------------------------------------ loading

  get isLoaded(): boolean {
    return this.loaded;
  }

  get duration(): number {
    return this.transport.duration;
  }

  hasStem(name: StemName): boolean {
    return this.stems[name].buffer !== null;
  }

  /**
   * Download and decode the stems of a track. The previous track is released first.
   * Rejects with an AbortError when `signal` fires; the engine is then left empty.
   */
  async load(track: Track, options: LoadOptions): Promise<void> {
    this.unload();
    const wanted = STEM_NAMES.flatMap((name) => {
      const stem = track.audio.stems[name];
      return stem ? [{ name, path: stem.path }] : [];
    });
    let done = 0;
    const steps = wanted.length * 2;
    const step = () => options.onProgress?.(++done / steps);

    const buffers = await Promise.all(
      wanted.map(async ({ name, path }) => {
        const bytes = await options.fetchStem(path, options.signal);
        step();
        const buffer = await this.ctx.decodeAudioData(bytes);
        step();
        return { name, buffer };
      }),
    );
    if (options.signal.aborted) throw new DOMException("Loading was cancelled", "AbortError");

    let duration = Infinity;
    for (const { name, buffer } of buffers) {
      this.stems[name].buffer = buffer;
      duration = Math.min(duration, buffer.duration);
    }
    if (!Number.isFinite(duration) || duration <= 0) throw new Error("The song has no audio in it.");
    this.transport = restAt(0, duration);
    this.loaded = true;
  }

  /** Stop and drop the decoded audio of the current track so its memory can be reclaimed. */
  unload(): void {
    this.stopSources();
    for (const name of STEM_NAMES) this.stems[name].buffer = null;
    this.transport = restAt(0, 0);
    this.loaded = false;
    this.lastStart = null;
  }

  // ------------------------------------------------------------------ transport

  get playing(): boolean {
    return this.transport.playing;
  }

  /** Start (or continue) playing. Returns false when there is nothing loaded. */
  play(): boolean {
    if (!this.loaded) return false;
    if (this.transport.playing) return true;
    const from = this.transport.anchorPos >= this.transport.duration - 0.02 ? 0 : this.transport.anchorPos;
    this.startSources(from);
    return true;
  }

  pause(): void {
    if (!this.transport.playing) return;
    const next = pauseAt(this.transport, this.ctx.currentTime);
    this.stopSources();
    this.transport = next;
  }

  /** Jump to a position. Keeps playing if it was playing. */
  seek(positionSec: number): void {
    if (!this.loaded) return;
    if (this.transport.playing) {
      this.startSources(positionSec);
    } else {
      this.transport = restAt(positionSec, this.transport.duration);
    }
  }

  /** The position being heard right now (rendered position minus output latency). */
  position(): number {
    return heardPosition(this.transport, this.ctx.currentTime, this.outputLatencySec());
  }

  /** The position of the sample being rendered right now. */
  renderedPosition(): number {
    return renderedPosition(this.transport, this.ctx.currentTime);
  }

  /** The point to put in `playback.state`. */
  publishPoint(serverNowMs: number): PublishPoint {
    return publishPoint(this.transport, this.ctx.currentTime, this.outputLatencySec(), serverNowMs);
  }

  private startSources(positionSec: number): void {
    this.stopSources();
    const generation = this.generation;
    const ctx = this.ctx;
    this.transport = startAt(positionSec, ctx.currentTime, this.transport.duration, START_LEAD_SEC);
    const when = this.transport.anchorCtx;
    const offset = this.transport.anchorPos;

    const started: NonNullable<EngineDebug["lastStart"]> = [];
    for (const name of STEM_NAMES) {
      const channel = this.stems[name];
      if (!channel.buffer) continue;
      const source = ctx.createBufferSource();
      source.buffer = channel.buffer;
      source.connect(channel.gain);
      // The same `when` for every stem is what keeps them sample-aligned.
      source.start(when, offset);
      if (started.length === 0) {
        source.onended = () => {
          if (generation === this.generation && hasEnded(this.transport, ctx.currentTime + 0.05)) this.handleEnded();
        };
      }
      channel.source = source;
      started.push({ stem: name, when, offset });
    }
    this.lastStart = started;
  }

  private stopSources(): void {
    this.generation += 1;
    for (const name of STEM_NAMES) {
      const channel = this.stems[name];
      const source = channel.source;
      if (!source) continue;
      source.onended = null;
      try {
        source.stop();
      } catch {
        /* never started */
      }
      source.disconnect();
      channel.source = null;
    }
  }

  private handleEnded(): void {
    const duration = this.transport.duration;
    this.stopSources();
    this.transport = restAt(duration, duration);
    this.onEnded?.();
  }

  // ------------------------------------------------------------------ mixer

  setStemGain(name: StemName, value: number): void {
    const channel = this.stems[name];
    channel.target = value;
    rampTo(channel.gain.gain, value, this.ctx.currentTime);
  }

  setMasterGain(value: number): void {
    this.masterTarget = value;
    rampTo(this.master.gain, value, this.ctx.currentTime);
  }

  // ------------------------------------------------------------------ inspection (tests, meters)

  /** Level of one stem after its fader. */
  stemLevel(name: StemName): Level {
    return this.stems[name].tap.read();
  }

  /** The decoded samples of a stem (first channel), for tests that check the fixture's timing. */
  stemSamples(name: StemName): Float32Array | null {
    return this.stems[name].buffer?.getChannelData(0) ?? null;
  }

  /** The latest block of samples of a stem after its fader, with the audio time of its end. */
  stemWindow(name: StemName): { samples: Float32Array; endCtxTime: number } {
    return { samples: this.stems[name].tap.samples(), endCtxTime: this.ctx.currentTime };
  }

  debug(): EngineDebug {
    const stems = {} as EngineDebug["stems"];
    for (const name of STEM_NAMES) {
      const channel = this.stems[name];
      stems[name] = {
        present: channel.buffer !== null,
        target: channel.target,
        gain: channel.gain.gain.value,
        level: channel.tap.read(),
        frames: channel.buffer?.length ?? 0,
      };
    }
    return {
      contextState: this.ctx.state,
      sampleRate: this.ctx.sampleRate,
      currentTime: this.ctx.currentTime,
      baseLatencySec: this.ctx.baseLatency,
      outputLatencySec: this.ctx.outputLatency,
      loaded: this.loaded,
      playing: this.transport.playing,
      duration: this.transport.duration,
      renderedPosition: this.renderedPosition(),
      heardPosition: this.position(),
      anchorCtx: this.transport.anchorCtx,
      anchorPos: this.transport.anchorPos,
      lastStart: this.lastStart,
      stems,
      master: { target: this.masterTarget, gain: this.master.gain.value, level: this.masterTap.read() },
    };
  }
}
