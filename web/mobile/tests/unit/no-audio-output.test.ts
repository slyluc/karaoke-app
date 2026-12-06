/**
 * The phone page must never play audio (a phone that plays sound next to its own
 * microphone echoes). This scans the application source for every way a page could make
 * sound. The end-to-end suite checks the same thing in a running browser.
 *
 * Since pitch detection (D6) the page does use Web Audio, to *listen* to the captured
 * stream. So "no AudioContext anywhere" became: exactly one file may touch Web Audio
 * (`src/pitch/engine.ts`), and in that file the graph is pinned down connection by
 * connection. Everything else is as strict as before.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full) : [full];
  });
}

const relative = (file: string) => path.relative(root, file).replace(/\\/g, "/");

/** The one file that may build an audio graph. */
const ENGINE = "src/pitch/engine.ts";
/** The code that runs inside it, on the audio thread. */
const WORKLET = "src/pitch/worklet.ts";

/** Forbidden in every file, the engine included. */
const FORBIDDEN: Array<[RegExp, string]> = [
  [/<audio\b/i, "an <audio> element"],
  [/<video\b/i, "a <video> element"],
  [/createElement\(\s*["'`](audio|video)["'`]/, "a media element made in script"],
  [/new\s+Audio\s*\(/, "an Audio object"],
  [/\.srcObject\b/, "a stream attached to a media element"],
  [/createMediaElementSource|createMediaStreamDestination|MediaStreamAudioDestinationNode/, "a Web Audio path to or from a media element or stream"],
  [/createOscillator|OscillatorNode|createBufferSource|AudioBufferSourceNode|createConstantSource|ConstantSourceNode|createScriptProcessor|decodeAudioData|createBuffer\b/, "a Web Audio sound source"],
  [/\.play\s*\(/, "media playback"],
  [/speechSynthesis|SpeechSynthesisUtterance/, "speech output"],
  [/ontrack\b|addEventListener\(\s*["'`]track["'`]/, "a handler for incoming media"],
];

/** Web Audio itself: allowed in the engine only. */
const ENGINE_ONLY: Array<[RegExp, string]> = [
  [/AudioContext/, "an audio context"],
  [/createMediaStreamSource|MediaStreamAudioSourceNode/, "a Web Audio source on the microphone"],
  [/AudioWorkletNode|audioWorklet\b/, "an audio worklet node"],
  [/createGain|GainNode/, "a gain node"],
  [/\.destination\b/, "the audio destination (the speakers)"],
];

/** Code only: comments say "destination" and "connect" in prose. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

describe("no audio output path", () => {
  const sources = [...filesUnder(path.join(root, "src")), path.join(root, "index.html")];
  const read = (file: string) => readFileSync(file, "utf8");

  it("scans the whole application", () => {
    expect(sources.length).toBeGreaterThan(25);
    expect(sources.some((file) => file.endsWith("controller.ts"))).toBe(true);
    expect(sources.map(relative)).toContain(ENGINE);
    expect(sources.map(relative)).toContain(WORKLET);
  });

  it.each(FORBIDDEN)("the source never uses %s (%s)", (pattern) => {
    const offenders = sources.filter((file) => pattern.test(read(file))).map(relative);
    expect(offenders).toEqual([]);
  });

  it.each(ENGINE_ONLY)("only the pitch engine uses %s (%s)", (pattern) => {
    const users = sources.filter((file) => pattern.test(code(read(file)))).map(relative);
    expect(users).toEqual([ENGINE]);
  });

  it("only ever adds a send-only transceiver to the peer connection", () => {
    const controller = readFileSync(path.join(root, "src/mic/controller.ts"), "utf8");
    expect(controller).toContain('direction: "sendonly"');
    expect(controller).not.toMatch(/recvonly|sendrecv/);
  });

  describe("the pitch engine's audio graph", () => {
    const engine = code(read(path.join(root, ENGINE)));
    const worklet = code(read(path.join(root, WORKLET)));

    it("makes exactly these connections and no others", () => {
      const connections = [...engine.matchAll(/(\w[\w.]*)\.connect\s*\(([^)]*)\)/g)].map((match) => `${match[1]} -> ${match[2]}`);
      expect(connections).toEqual([
        "source -> node", // microphone into the listening worklet
        "node -> silence", // fallback only: worklet into a gain of 0 …
        "silence -> graph.context.destination", // … and that silence into the destination
      ]);
    });

    it("gives the worklet node no output, except in the silent fallback", () => {
      expect(engine).toContain("numberOfOutputs: anchored ? 1 : 0");
      expect(engine.match(/numberOfOutputs/g)?.length).toBe(1);
      // The node is only ever built without the fallback first; the fallback needs the watchdog.
      expect(engine).toContain("this.attachNode(graph, false)");
      expect(engine.match(/this\.attachNode\(graph, true\)/g)?.length).toBe(1);
    });

    it("reaches the destination only through a gain that is set to 0 and never changed", () => {
      expect(engine.match(/\.destination\b/g)?.length).toBe(1);
      const anchor = engine.slice(engine.indexOf("private anchor("), engine.indexOf("private detachNode("));
      expect(anchor).toContain("const silence = graph.context.createGain();");
      expect(anchor).toContain("silence.gain.value = 0;");
      expect(anchor).toContain("silence.connect(graph.context.destination);");
      // Nothing else in the file touches a gain or schedules a parameter.
      expect(engine.match(/\.gain\b/g)?.length).toBe(1);
      expect(engine).not.toMatch(/setValueAtTime|linearRampToValueAtTime|exponentialRampToValueAtTime|setTargetAtTime|setValueCurveAtTime/);
      expect(engine.match(/createGain/g)?.length).toBe(1);
    });

    it("never captures by itself: it listens to the stream it is handed", () => {
      expect(engine).not.toMatch(/getUserMedia|mediaDevices/);
      expect(worklet).not.toMatch(/getUserMedia|mediaDevices/);
    });

    it("runs a processor that only reads: it never writes to an output", () => {
      expect(worklet).toMatch(/process\(inputs: Float32Array\[\]\[\]\): boolean/);
      expect(worklet).not.toMatch(/\boutputs?\b/);
    });
  });
});
