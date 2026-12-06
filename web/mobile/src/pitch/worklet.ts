/**
 * The audio-thread half of pitch detection. Loaded into the worklet scope by `engine.ts`.
 *
 * It only listens: samples come in, numbers go out through the message port. `process`
 * never writes to an output, so even where the node is given one (see the engine's notes
 * on browsers that need it) what leaves this processor is silence.
 */
import { PitchFramer, type PitchBatch } from "./framer";
import { PROCESSOR_NAME, type FromWorklet, type ToWorklet } from "./protocol";

// The worklet scope's own globals (not part of TypeScript's DOM library).
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;

const QUANTUM = 128;

class PitchProcessor extends AudioWorkletProcessor {
  private readonly framer: PitchFramer;
  private active = false;
  private stopped = false;

  constructor() {
    super();
    this.framer = new PitchFramer({ sampleRate }, (batch: PitchBatch) => this.post({ type: "batch", batch }));
    this.port.onmessage = (event: MessageEvent<ToWorklet>) => {
      const message = event.data;
      if (message.type === "active") {
        // Every stretch of singing starts clean: no sound left over from before a pause.
        if (message.active && !this.active) this.framer.reset();
        this.active = message.active;
      } else if (message.type === "stop") {
        this.stopped = true;
      }
    };
    this.post({ type: "ready", sampleRate });
  }

  process(inputs: Float32Array[][]): boolean {
    if (this.stopped) return false;
    if (!this.active) return true; // idle: nothing is measured
    const channel = inputs[0]?.[0];
    // A source that is not delivering (a muted track) shows up as no channel: that is silence.
    this.framer.push(channel ?? null, Date.now(), channel ? channel.length : QUANTUM);
    return true;
  }

  private post(message: FromWorklet): void {
    this.port.postMessage(message);
  }
}

registerProcessor(PROCESSOR_NAME, PitchProcessor);
