/**
 * The microphone side of the audio graph. One chain per phone, all meeting on a bus that
 * is limited and then fed to the engine's master as the monitor signal:
 *
 *   phone stream ─┬▶ input tap (meter)
 *                 └▶ high-pass 100 Hz ─▶ noise gate ─▶ gain/mute ─┬▶ dry ───────────────┐
 *                                                                 └▶ reverb send ─▶ reverb ─┤
 *                                                                                        ▼
 *   mic sum ─▶ notch filters (feedback guard) ─▶ guard tap ─▶ limiter ─▶ mic master
 *           ─▶ guard duck ─▶ monitor gain ─▶ monitor tap, and on to the engine's master gain
 *
 * `micMonitor: false` sets the monitor gain to zero: the voices leave the speakers, while
 * the input taps (meters, mic.level) keep working because they sit before it.
 */
import { createLimiter, rampTo } from "./engine";
import { createTap, type Level, type LevelTap, SILENT } from "./levels";

export interface MicParams {
  gain: number;
  muted: boolean;
  reverb: number;
}

/** How many narrow notch filters the feedback guard may place. */
export const NOTCH_COUNT = 6;
export const NOTCH_Q = 30;

const HIGH_PASS_HZ = 100;
const GATE_MODULE = new URL("./worklets/mic-gate.js", import.meta.url);

interface MicChain {
  source: MediaStreamAudioSourceNode;
  inputTap: LevelTap;
  highPass: BiquadFilterNode;
  gate: AudioNode;
  gain: GainNode;
  send: GainNode;
  params: MicParams;
}

export interface MicBusDebug {
  gateAvailable: boolean;
  monitorGainTarget: number;
  monitorGain: number;
  micMasterTarget: number;
  duckGainTarget: number;
  monitorLevel: Level;
  busLevel: Level;
  notches: Array<number | null>;
  mics: Record<string, { level: Level; gainTarget: number; gain: number; send: number; gated: boolean }>;
}

/** A small plate-like impulse response: decaying noise, darker towards the tail. */
export function createReverbImpulse(ctx: BaseAudioContext, seconds = 1.6, rt60 = 1.4): AudioBuffer {
  const rate = ctx.sampleRate;
  const length = Math.max(1, Math.round(seconds * rate));
  const buffer = ctx.createBuffer(2, length, rate);
  const preDelay = Math.round(0.012 * rate);
  const decay = Math.log(1000) / (rt60 * rate); // -60 dB after rt60 seconds
  // A fixed seed: the reverb sounds the same every time the page loads.
  let seed = 0x2f6e2b1;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x80000000 - 1;
  };
  for (let channel = 0; channel < 2; channel++) {
    const data = buffer.getChannelData(channel);
    let smooth = 0;
    for (let i = preDelay; i < length; i++) {
      const t = i - preDelay;
      // One-pole low-pass whose corner falls as the tail decays: highs die first, like a real room.
      const damping = 0.25 + 0.6 * Math.min(1, t / (0.6 * rate));
      smooth = smooth * damping + random() * (1 - damping);
      data[i] = smooth * Math.exp(-decay * t);
    }
  }
  return buffer;
}

export class MicBus {
  /** Resolves once the noise-gate worklet has loaded, or failed to (the gate is then bypassed). */
  readonly ready: Promise<void>;

  private readonly ctx: AudioContext;
  private readonly sum: GainNode;
  private readonly reverbIn: GainNode;
  private readonly notchFilters: BiquadFilterNode[] = [];
  private readonly notchFreqs: Array<number | null> = [];
  private readonly guardTap: LevelTap;
  private readonly busTap: LevelTap;
  private readonly micMaster: GainNode;
  private readonly duck: GainNode;
  private readonly monitor: GainNode;
  private readonly monitorTap: LevelTap;
  private readonly mics = new Map<string, MicChain>();
  private gateAvailable = false;
  private micMasterTarget = 0.6;
  private monitorTarget = 1;
  private duckTarget = 1;

  constructor(ctx: AudioContext, destination: AudioNode) {
    this.ctx = ctx;
    this.sum = ctx.createGain();
    this.reverbIn = ctx.createGain();

    const reverb = ctx.createConvolver();
    reverb.buffer = createReverbImpulse(ctx);
    const reverbReturn = ctx.createGain();
    reverbReturn.gain.value = 0.9;
    this.reverbIn.connect(reverb);
    reverb.connect(reverbReturn);
    reverbReturn.connect(this.sum);

    // The notch slots are always in the chain. A peaking filter at 0 dB passes everything
    // unchanged; the feedback guard turns a slot into a notch when it catches a howl.
    let tail: AudioNode = this.sum;
    for (let i = 0; i < NOTCH_COUNT; i++) {
      const filter = ctx.createBiquadFilter();
      filter.type = "peaking";
      filter.frequency.value = 1000;
      filter.Q.value = NOTCH_Q;
      filter.gain.value = 0;
      tail.connect(filter);
      tail = filter;
      this.notchFilters.push(filter);
      this.notchFreqs.push(null);
    }
    this.guardTap = createTap(ctx, tail);

    // The microphone bus limiter: whatever happens upstream (shouting, a howl building up),
    // this is the ceiling of what the voices can send to the speakers.
    const limiter = createLimiter(ctx, { thresholdDb: -10, ratio: 20, attackSec: 0.001, releaseSec: 0.12 });
    tail.connect(limiter.input);
    this.busTap = createTap(ctx, limiter.output);

    this.micMaster = ctx.createGain();
    this.micMaster.gain.value = this.micMasterTarget;
    this.duck = ctx.createGain();
    this.monitor = ctx.createGain();
    limiter.output.connect(this.micMaster);
    this.micMaster.connect(this.duck);
    this.duck.connect(this.monitor);
    this.monitor.connect(destination);
    this.monitorTap = createTap(ctx, this.monitor);

    this.ready = this.loadGate();
  }

  private async loadGate(): Promise<void> {
    try {
      if (!this.ctx.audioWorklet) throw new Error("AudioWorklet is not available here");
      await this.ctx.audioWorklet.addModule(GATE_MODULE.href);
      this.gateAvailable = true;
    } catch (error) {
      // Without the gate the microphones still work; they are just not silenced between phrases.
      console.warn("[karaoke] noise gate unavailable, microphones run ungated:", error);
      this.gateAvailable = false;
    }
  }

  // ------------------------------------------------------------------ microphones

  has(id: string): boolean {
    return this.mics.has(id);
  }

  /** Attach a phone's stream. Replaces an earlier stream of the same phone. */
  addMic(id: string, stream: MediaStream, params: MicParams): void {
    this.removeMic(id);
    const ctx = this.ctx;
    const source = ctx.createMediaStreamSource(stream);
    const inputTap = createTap(ctx, source);

    const highPass = ctx.createBiquadFilter();
    highPass.type = "highpass";
    highPass.frequency.value = HIGH_PASS_HZ;
    highPass.Q.value = 0.707;

    let gate: AudioNode;
    if (this.gateAvailable) {
      gate = new AudioWorkletNode(ctx, "mic-gate", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit" });
    } else {
      gate = ctx.createGain();
    }

    const gain = ctx.createGain();
    gain.gain.value = params.muted ? 0 : params.gain;
    const send = ctx.createGain();
    send.gain.value = params.reverb;

    source.connect(highPass);
    highPass.connect(gate);
    gate.connect(gain);
    gain.connect(this.sum);
    gain.connect(send);
    send.connect(this.reverbIn);

    this.mics.set(id, { source, inputTap, highPass, gate, gain, send, params: { ...params } });
  }

  removeMic(id: string): void {
    const chain = this.mics.get(id);
    if (!chain) return;
    this.mics.delete(id);
    for (const node of [chain.source, chain.highPass, chain.gate, chain.gain, chain.send, chain.inputTap.analyser]) {
      try {
        node.disconnect();
      } catch {
        /* already disconnected */
      }
    }
  }

  setMicParams(id: string, params: MicParams): void {
    const chain = this.mics.get(id);
    if (!chain) return;
    const now = this.ctx.currentTime;
    const target = params.muted ? 0 : params.gain;
    if ((chain.params.muted ? 0 : chain.params.gain) !== target) rampTo(chain.gain.gain, target, now);
    if (chain.params.reverb !== params.reverb) rampTo(chain.send.gain, params.reverb, now);
    chain.params = { ...params };
  }

  // ------------------------------------------------------------------ bus controls

  setMicMaster(value: number): void {
    this.micMasterTarget = value;
    rampTo(this.micMaster.gain, value, this.ctx.currentTime);
  }

  /** `false` takes the voices out of the speakers; meters are not affected. */
  setMonitor(on: boolean): void {
    this.monitorTarget = on ? 1 : 0;
    rampTo(this.monitor.gain, this.monitorTarget, this.ctx.currentTime);
  }

  // ------------------------------------------------------------------ feedback guard hooks

  get sampleRate(): number {
    return this.ctx.sampleRate;
  }

  /** The latest block of the microphone mix after the notches (what the howl detector listens to). */
  guardSamples(): Float32Array {
    return this.guardTap.samples();
  }

  /** Turn notch slot `index` into a notch at `freqHz`, or clear it with `null`. */
  setNotch(index: number, freqHz: number | null): void {
    const filter = this.notchFilters[index];
    if (!filter) return;
    this.notchFreqs[index] = freqHz;
    if (freqHz === null) {
      filter.type = "peaking";
      filter.gain.value = 0;
    } else {
      filter.frequency.value = Math.min(freqHz, this.ctx.sampleRate / 2 - 100);
      filter.Q.value = NOTCH_Q;
      filter.type = "notch";
    }
  }

  /** Extra attenuation of the monitor by the feedback guard, as a linear gain (1 = none). */
  setDuck(gain: number): void {
    this.duckTarget = gain;
    rampTo(this.duck.gain, gain, this.ctx.currentTime, 0.03);
  }

  /** For tests: feed a node (for example an oscillator) into the microphone mix. */
  debugInput(): AudioNode {
    return this.sum;
  }

  // ------------------------------------------------------------------ levels

  /** Input level of one microphone, before gate, gain and mute. */
  micLevel(id: string): Level {
    return this.mics.get(id)?.inputTap.read() ?? SILENT;
  }

  /** Level of the voices on their way into the master (zero when the monitor is off). */
  monitorLevel(): Level {
    return this.monitorTap.read();
  }

  /** Level of the microphone mix after the limiter, before the master and monitor gains. */
  busLevel(): Level {
    return this.busTap.read();
  }

  debug(): MicBusDebug {
    const mics: MicBusDebug["mics"] = {};
    for (const [id, chain] of this.mics) {
      mics[id] = {
        level: chain.inputTap.read(),
        gainTarget: chain.params.muted ? 0 : chain.params.gain,
        gain: chain.gain.gain.value,
        send: chain.send.gain.value,
        gated: typeof AudioWorkletNode !== "undefined" && chain.gate instanceof AudioWorkletNode,
      };
    }
    return {
      gateAvailable: this.gateAvailable,
      monitorGainTarget: this.monitorTarget,
      monitorGain: this.monitor.gain.value,
      micMasterTarget: this.micMasterTarget,
      duckGainTarget: this.duckTarget,
      monitorLevel: this.monitorTap.read(),
      busLevel: this.busTap.read(),
      notches: [...this.notchFreqs],
      mics,
    };
  }
}
