/**
 * Noise gate for one microphone, as an AudioWorklet module (plain JavaScript on purpose:
 * the browser loads this file as it is).
 *
 * The gate closes when nobody sings into the phone, so room noise, handling noise and the
 * music picked up from the loudspeakers do not get amplified back into the room. It runs on
 * the audio thread, sample by sample, and adds no delay.
 *
 * `GateCore` is exported so the unit tests can run the exact same code.
 */

/** @param {number} db */
function dbToGain(db) {
  return Math.pow(10, db / 20);
}

export class GateCore {
  /**
   * @param {number} sampleRate
   * @param {{ openDb?: number, closeDb?: number, attackMs?: number, holdMs?: number, releaseMs?: number, floorDb?: number }} [options]
   */
  constructor(sampleRate, options = {}) {
    this.sampleRate = sampleRate;
    this.attackMs = options.attackMs ?? 2;
    this.holdMs = options.holdMs ?? 250;
    this.releaseMs = options.releaseMs ?? 160;
    /** Gain while closed. Not quite zero, so the gate breathes instead of chopping. */
    this.floor = dbToGain(options.floorDb ?? -50);
    this.setThreshold(options.openDb ?? -50, options.closeDb);

    this.envelope = 0;
    this.gain = this.floor;
    this.open = false;
    this.holdLeft = 0;
    // The level detector lets go over about 10 ms, so single cycles of a low note do not flutter the gate.
    this.envelopeDecay = Math.exp(-1 / (0.01 * sampleRate));
    this.attackCoef = 1 - Math.exp(-1 / ((this.attackMs / 1000) * sampleRate));
    this.releaseCoef = 1 - Math.exp(-1 / ((this.releaseMs / 1000) * sampleRate));
    this.holdSamples = Math.round((this.holdMs / 1000) * sampleRate);
  }

  /**
   * The gate opens above `openDb` and closes below `closeDb` (6 dB lower unless given),
   * so a level hovering around the threshold does not make it chatter.
   * @param {number} openDb
   * @param {number} [closeDb]
   */
  setThreshold(openDb, closeDb) {
    this.openDb = openDb;
    this.openLevel = dbToGain(openDb);
    this.closeLevel = dbToGain(closeDb ?? openDb - 6);
  }

  /**
   * Gate `input` into `output` (same length; may be the same array).
   * @param {Float32Array} input
   * @param {Float32Array} output
   */
  process(input, output) {
    let envelope = this.envelope;
    let gain = this.gain;
    let open = this.open;
    let holdLeft = this.holdLeft;
    for (let i = 0; i < input.length; i++) {
      const x = input[i];
      const level = x < 0 ? -x : x;
      envelope = level > envelope ? level : envelope * this.envelopeDecay;
      if (envelope >= this.openLevel) {
        open = true;
        holdLeft = this.holdSamples;
      } else if (open) {
        if (envelope >= this.closeLevel) holdLeft = this.holdSamples;
        else if (holdLeft > 0) holdLeft -= 1;
        else open = false;
      }
      const target = open ? 1 : this.floor;
      gain += (target - gain) * (target > gain ? this.attackCoef : this.releaseCoef);
      output[i] = x * gain;
    }
    // Flush denormals so a long silence costs nothing.
    this.envelope = envelope < 1e-12 ? 0 : envelope;
    this.gain = gain;
    this.open = open;
    this.holdLeft = holdLeft;
  }
}

if (typeof registerProcessor === "function") {
  class MicGateProcessor extends AudioWorkletProcessor {
    static get parameterDescriptors() {
      return [
        { name: "thresholdDb", defaultValue: -50, minValue: -100, maxValue: 0, automationRate: "k-rate" },
        // 0 bypasses the gate (the signal passes untouched).
        { name: "enabled", defaultValue: 1, minValue: 0, maxValue: 1, automationRate: "k-rate" },
      ];
    }

    constructor() {
      super();
      this.core = new GateCore(sampleRate);
    }

    /**
     * @param {Float32Array[][]} inputs
     * @param {Float32Array[][]} outputs
     * @param {Record<string, Float32Array>} parameters
     */
    process(inputs, outputs, parameters) {
      const input = inputs[0];
      const output = outputs[0];
      if (!input || input.length === 0 || !output || output.length === 0) return true;
      const threshold = parameters.thresholdDb[0];
      if (threshold !== this.core.openDb) this.core.setThreshold(threshold);
      const enabled = parameters.enabled[0] >= 0.5;

      // A microphone is mono; the first channel drives the gate.
      const source = input[0];
      const target = output[0];
      if (enabled) {
        this.core.process(source, target);
      } else {
        target.set(source);
      }
      for (let channel = 1; channel < output.length; channel++) output[channel].set(target);
      return true;
    }
  }

  registerProcessor("mic-gate", MicGateProcessor);
}
