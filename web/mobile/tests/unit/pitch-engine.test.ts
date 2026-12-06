/**
 * The pitch engine (the only code that touches Web Audio) against a fake audio context, and
 * the sender that decides when frames go out. The real thing runs in the end-to-end suite.
 */
import { describe, expect, it } from "vitest";
import type { PlaybackState } from "@contracts";
import { parseDebug } from "../../src/lib/debug";
import { createStore } from "../../src/lib/store";
import { initialMicState, type MicMachineState } from "../../src/mic/machine";
import { BLOCKED_AFTER_MS, PitchEngine, STALL_AFTER_MS, type PitchEngineDeps } from "../../src/pitch/engine";
import type { PitchBatch } from "../../src/pitch/framer";
import { PROCESSOR_NAME } from "../../src/pitch/protocol";
import { DEFAULT_INPUT_LATENCY_MS, PIPELINE_DELAY_MS, PitchSender, captureDelayMs, toPitchFrames } from "../../src/pitch/sender";

// ----------------------------------------------------------------------------- fakes

/** Every connection made in a fake context, as "from -> to". */
type Wiring = string[];

class FakeNode {
  readonly port = { onmessage: null as ((event: { data: unknown }) => void) | null, posted: [] as unknown[], postMessage: (message: unknown) => void this.port.posted.push(message) };
  readonly gain = { value: 1 };
  constructor(
    readonly label: string,
    private readonly wiring: Wiring,
    readonly options: AudioWorkletNodeOptions | null = null,
  ) {}
  connect(target: FakeNode): void {
    this.wiring.push(`${this.label} -> ${target.label}`);
  }
  disconnect(target?: FakeNode): void {
    const prefix = `${this.label} -> ${target ? target.label : ""}`;
    for (let i = this.wiring.length - 1; i >= 0; i--) if (this.wiring[i].startsWith(prefix)) this.wiring.splice(i, 1);
  }
  /** Deliver a message from the worklet. */
  emit(data: unknown): void {
    this.port.onmessage?.({ data });
  }
}

class FakeContext {
  state: "suspended" | "running" | "closed" | "interrupted" = "suspended";
  /** Does `resume()` work (false: the browser wants a tap first)? */
  canResume = true;
  resumes = 0;
  suspends = 0;
  readonly wiring: Wiring = [];
  readonly destination: FakeNode;
  readonly sources: Array<{ node: FakeNode; stream: unknown }> = [];
  readonly gains: FakeNode[] = [];
  private readonly listeners = new Set<() => void>();
  private moduleSettle: { resolve(): void; reject(error: Error): void } | null = null;
  readonly modules: string[] = [];
  readonly audioWorklet: { addModule(url: string): Promise<void> } | undefined;

  constructor(options: { worklet?: boolean; holdModule?: boolean } = {}) {
    this.destination = new FakeNode("destination", this.wiring);
    this.audioWorklet =
      options.worklet === false
        ? undefined
        : {
            addModule: (url: string) => {
              this.modules.push(url);
              if (!options.holdModule) return Promise.resolve();
              return new Promise<void>((resolve, reject) => {
                this.moduleSettle = { resolve, reject };
              });
            },
          };
  }
  finishModule(): void {
    this.moduleSettle?.resolve();
  }
  failModule(): void {
    this.moduleSettle?.reject(new Error("404"));
  }
  set(state: FakeContext["state"]): void {
    if (this.state === state) return;
    this.state = state;
    for (const listener of [...this.listeners]) listener();
  }
  addEventListener(_type: string, listener: () => void): void {
    this.listeners.add(listener);
  }
  resume(): Promise<void> {
    this.resumes += 1;
    if (this.canResume && this.state !== "closed") this.set("running");
    return Promise.resolve();
  }
  suspend(): Promise<void> {
    this.suspends += 1;
    if (this.state !== "closed") this.set("suspended");
    return Promise.resolve();
  }
  close(): Promise<void> {
    this.set("closed");
    return Promise.resolve();
  }
  createMediaStreamSource(stream: unknown): FakeNode {
    const node = new FakeNode("source", this.wiring);
    this.sources.push({ node, stream });
    return node;
  }
  createGain(): FakeNode {
    const node = new FakeNode("gain", this.wiring);
    this.gains.push(node);
    return node;
  }
}

class Timers {
  now = 1000;
  private next = 1;
  private readonly pending = new Map<number, { at: number; fn: () => void }>();
  set = (fn: () => void, ms: number): unknown => {
    const id = this.next++;
    this.pending.set(id, { at: this.now + ms, fn });
    return id;
  };
  clear = (handle: unknown): void => void this.pending.delete(handle as number);
  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      const due = [...this.pending.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.pending.delete(due[0]);
      this.now = due[1].at;
      due[1].fn();
    }
    this.now = end;
  }
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const STREAM = { id: "capture-1" } as unknown as MediaStream;
const STREAM_2 = { id: "capture-2" } as unknown as MediaStream;

function batch(firstFrame = 0): PitchBatch {
  return { f0: [0, 220, 221, 0, 0, 0, 0, 0, 0, 0], rms: [0, 0.2, 0.25, 0.01, 0, 0, 0, 0, 0, 0], hopMs: 20, firstFrameAtMs: 5000 + firstFrame * 20, firstFrame, producedAtMs: 5200 + firstFrame * 20 };
}

function setup(options: { context?: FakeContext; flags?: string; noContext?: boolean } = {}) {
  const contexts: FakeContext[] = [];
  const nodes: FakeNode[] = [];
  const batches: PitchBatch[] = [];
  const timers = new Timers();
  const deps: PitchEngineDeps = {
    createContext: options.noContext
      ? null
      : () => {
          const context = contexts.length === 0 && options.context ? options.context : new FakeContext();
          contexts.push(context);
          return context as unknown as AudioContext;
        },
    createNode: (context, name, nodeOptions) => {
      expect(name).toBe(PROCESSOR_NAME);
      const node = new FakeNode(`worklet${nodes.length + 1}`, (context as unknown as FakeContext).wiring, nodeOptions);
      nodes.push(node);
      return node as unknown as AudioWorkletNode;
    },
    moduleUrl: "/m/assets/worklet.js",
    onBatch: (b) => batches.push(b),
    debug: parseDebug(`?debug=${options.flags ?? ""}`, true),
    now: () => timers.now,
    setTimeout: timers.set,
    clearTimeout: timers.clear,
  };
  const engine = new PitchEngine(deps);
  return { engine, contexts, nodes, batches, timers };
}

// ----------------------------------------------------------------------------- the engine

describe("PitchEngine: the audio graph", () => {
  it("does nothing at all until there is a capture", () => {
    const { engine, contexts } = setup();
    expect(engine.state.get()).toBe("off");
    engine.setActive(true);
    engine.setActive(false);
    engine.refresh();
    engine.unlock();
    expect(contexts.length).toBe(0);
  });

  it("listens to the stream it is given: source into a worklet node without outputs, and nothing else", async () => {
    const { engine, contexts, nodes } = setup();
    engine.setStream(STREAM);
    await tick();
    expect(contexts.length).toBe(1);
    const context = contexts[0];
    expect(context.modules).toEqual(["/m/assets/worklet.js"]);
    expect(context.sources.map((source) => source.stream)).toEqual([STREAM]);
    expect(nodes.length).toBe(1);
    expect(nodes[0].options).toEqual({ numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit", channelInterpretation: "speakers" });
    expect(context.wiring).toEqual(["source -> worklet1"]);
    expect(context.gains).toEqual([]);
    expect(engine.anchored).toBe(false);
  });

  it("stays suspended while no frames are wanted, even if the browser starts the context by itself", async () => {
    const { engine, contexts, nodes } = setup();
    engine.setStream(STREAM);
    await tick();
    expect(engine.state.get()).toBe("idle");
    contexts[0].set("running"); // Chrome starts a new context when it is allowed to
    expect(contexts[0].state).toBe("suspended");
    expect(nodes[0].port.posted).toEqual([]);
    expect(engine.state.get()).toBe("idle");
  });

  it("runs while frames are wanted, passes batches on, and goes back to sleep afterwards", async () => {
    const { engine, contexts, nodes, batches } = setup();
    engine.setStream(STREAM);
    await tick();
    engine.setActive(true);
    expect(contexts[0].state).toBe("running");
    expect(nodes[0].port.posted).toEqual([{ type: "active", active: true }]);
    expect(engine.state.get()).toBe("starting");

    nodes[0].emit({ type: "ready", sampleRate: 48000 });
    nodes[0].emit({ type: "batch", batch: batch(0) });
    expect(engine.state.get()).toBe("running");
    expect(batches).toEqual([batch(0)]);

    engine.setActive(false);
    expect(nodes[0].port.posted).toEqual([
      { type: "active", active: true },
      { type: "active", active: false },
    ]);
    expect(contexts[0].state).toBe("suspended");
    expect(engine.state.get()).toBe("idle");
    // A batch measured before the pause and delivered after it goes nowhere.
    nodes[0].emit({ type: "batch", batch: batch(10) });
    expect(batches.length).toBe(1);
  });

  it("tells the worklet to start once its module has loaded, when frames were wanted before that", async () => {
    const context = new FakeContext({ holdModule: true });
    const { engine, nodes } = setup({ context });
    engine.setStream(STREAM);
    engine.setActive(true);
    await tick();
    expect(nodes.length).toBe(0);
    expect(engine.state.get()).toBe("starting");
    context.finishModule();
    await tick();
    expect(nodes[0].port.posted).toEqual([{ type: "active", active: true }]);
  });

  it("closes everything when the capture goes, and builds anew for a new capture", async () => {
    const { engine, contexts, nodes } = setup();
    engine.setStream(STREAM);
    await tick();
    engine.setActive(true);
    engine.setStream(null);
    expect(contexts[0].state).toBe("closed");
    expect(contexts[0].wiring).toEqual([]);
    expect(nodes[0].port.posted[nodes[0].port.posted.length - 1]).toEqual({ type: "stop" });
    expect(engine.state.get()).toBe("off");

    engine.setStream(STREAM_2); // "Tap to resume": a new capture
    await tick();
    expect(contexts.length).toBe(2);
    expect(contexts[1].sources.map((source) => source.stream)).toEqual([STREAM_2]);
    // Frames are still wanted: the new graph starts straight away.
    expect(contexts[1].state).toBe("running");
    expect(nodes[1].port.posted).toEqual([{ type: "active", active: true }]);
  });

  it("does not rebuild for the stream it already has", async () => {
    const { engine, contexts } = setup();
    engine.setStream(STREAM);
    engine.setStream(STREAM);
    await tick();
    engine.setStream(STREAM);
    expect(contexts.length).toBe(1);
  });

  it("ignores a worklet module that finishes loading after the capture has gone", async () => {
    const context = new FakeContext({ holdModule: true });
    const { engine, nodes } = setup({ context });
    engine.setStream(STREAM);
    engine.setStream(null);
    context.finishModule();
    await tick();
    expect(nodes.length).toBe(0);
    expect(context.sources.length).toBe(0);
  });
});

describe("PitchEngine: things that go wrong", () => {
  it("says unsupported when the browser has no audio context or no worklet", async () => {
    const none = setup({ noContext: true });
    none.engine.setStream(STREAM);
    expect(none.engine.state.get()).toBe("unsupported");

    const context = new FakeContext({ worklet: false });
    const old = setup({ context });
    old.engine.setStream(STREAM);
    expect(old.engine.state.get()).toBe("unsupported");
    expect(context.state).toBe("closed");
  });

  it("says failed when the worklet cannot be loaded, and does not keep trying for the same capture", async () => {
    const context = new FakeContext({ holdModule: true });
    const { engine, contexts } = setup({ context });
    engine.setStream(STREAM);
    context.failModule();
    await tick();
    expect(engine.state.get()).toBe("failed");
    expect(context.state).toBe("closed");
    engine.setStream(STREAM);
    engine.setActive(true);
    expect(contexts.length).toBe(1);
  });

  it("asks for a tap when the browser will not start audio processing, and starts on that tap", async () => {
    const context = new FakeContext();
    context.canResume = false;
    const { engine, nodes, timers, batches } = setup({ context });
    engine.setStream(STREAM);
    await tick();
    engine.setActive(true);
    expect(context.resumes).toBe(1);
    expect(engine.state.get()).toBe("starting");
    timers.advance(BLOCKED_AFTER_MS);
    expect(engine.state.get()).toBe("blocked");
    expect(nodes[0].port.posted).toEqual([]);

    context.canResume = true; // inside a tap the browser allows it
    engine.unlock();
    expect(context.resumes).toBe(2);
    expect(context.state).toBe("running");
    expect(nodes[0].port.posted).toEqual([{ type: "active", active: true }]);
    nodes[0].emit({ type: "batch", batch: batch() });
    expect(engine.state.get()).toBe("running");
    expect(batches.length).toBe(1);
  });

  it("does not call it blocked when the context starts in time", async () => {
    const { engine, nodes, timers } = setup();
    engine.setStream(STREAM);
    await tick();
    engine.setActive(true);
    nodes[0].emit({ type: "batch", batch: batch() });
    timers.advance(BLOCKED_AFTER_MS + 100);
    expect(engine.state.get()).toBe("running");
  });

  it("starts again when the system interrupts the context (a call) and lets it go", async () => {
    const { engine, contexts, nodes } = setup();
    engine.setStream(STREAM);
    await tick();
    engine.setActive(true);
    nodes[0].emit({ type: "batch", batch: batch() });
    const context = contexts[0];
    context.canResume = false;
    context.set("interrupted");
    expect(context.resumes).toBe(2); // tried at once, refused
    expect(engine.state.get()).toBe("starting");
    context.canResume = true;
    engine.refresh(); // the page is visible again
    expect(context.state).toBe("running");
  });

  it("test hook pitch-blocked: stays suspended until unlock()", async () => {
    const { engine, contexts, nodes, timers } = setup({ flags: "pitch-blocked" });
    engine.setStream(STREAM);
    await tick();
    engine.setActive(true);
    contexts[0].set("running"); // the real browser would start it
    expect(contexts[0].state).toBe("suspended");
    timers.advance(BLOCKED_AFTER_MS);
    expect(engine.state.get()).toBe("blocked");
    engine.unlock();
    expect(contexts[0].state).toBe("running");
    expect(nodes[0].port.posted).toEqual([{ type: "active", active: true }]);
  });
});

describe("PitchEngine: a browser that does not call a worklet without outputs", () => {
  it("is left alone while batches keep arriving", async () => {
    const { engine, nodes, timers } = setup();
    engine.setStream(STREAM);
    await tick();
    engine.setActive(true);
    for (let i = 0; i < 100; i++) {
      timers.advance(200);
      nodes[0].emit({ type: "batch", batch: batch(i * 10) });
    }
    expect(nodes.length).toBe(1);
    expect(engine.anchored).toBe(false);
    expect(engine.counters.anchors).toBe(0);
    expect(engine.state.get()).toBe("running");
  });

  it("falls back to a node tied to the destination through a gain of exactly 0", async () => {
    const { engine, contexts, nodes, timers, batches } = setup();
    engine.setStream(STREAM);
    await tick();
    engine.setActive(true);
    const context = contexts[0];
    expect(context.wiring).toEqual(["source -> worklet1"]);

    timers.advance(STALL_AFTER_MS); // running, told to start, and not a single batch
    expect(nodes.length).toBe(2);
    expect(nodes[0].port.posted).toEqual([{ type: "active", active: true }, { type: "stop" }]);
    expect(nodes[1].options).toMatchObject({ numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    expect(context.wiring).toEqual(["source -> worklet2", "worklet2 -> gain", "gain -> destination"]);
    expect(context.gains.length).toBe(1);
    expect(context.gains[0].gain.value).toBe(0);
    expect(engine.anchored).toBe(true);
    expect(engine.counters.anchors).toBe(1);
    expect(nodes[1].port.posted).toEqual([{ type: "active", active: true }]);

    nodes[1].emit({ type: "batch", batch: batch() });
    expect(engine.state.get()).toBe("running");
    expect(batches.length).toBe(1);
    // The old node is deaf: nothing it might still send is passed on.
    nodes[0].emit({ type: "batch", batch: batch(10) });
    expect(batches.length).toBe(1);
    // The fallback is made once; the gain is never touched again.
    for (let i = 0; i < 20; i++) {
      timers.advance(200);
      nodes[1].emit({ type: "batch", batch: batch(i * 10) });
    }
    expect(nodes.length).toBe(2);
    expect(context.gains[0].gain.value).toBe(0);
  });

  it("says stalled when even that does not help, and keeps the silent tie as it is", async () => {
    const { engine, contexts, nodes, timers } = setup();
    engine.setStream(STREAM);
    await tick();
    engine.setActive(true);
    timers.advance(STALL_AFTER_MS);
    timers.advance(STALL_AFTER_MS);
    expect(engine.state.get()).toBe("stalled");
    timers.advance(STALL_AFTER_MS * 4);
    expect(nodes.length).toBe(2);
    expect(contexts[0].gains.length).toBe(1);
    // It recovers if the worklet starts being called after all.
    nodes[1].emit({ type: "batch", batch: batch() });
    expect(engine.state.get()).toBe("running");
  });

  it("does not mistake a pause for a stall", async () => {
    const { engine, nodes, timers } = setup();
    engine.setStream(STREAM);
    await tick();
    engine.setActive(true);
    nodes[0].emit({ type: "batch", batch: batch() });
    engine.setActive(false);
    timers.advance(STALL_AFTER_MS * 3);
    engine.setActive(true);
    timers.advance(STALL_AFTER_MS - 200);
    nodes[0].emit({ type: "batch", batch: batch() });
    timers.advance(400);
    expect(nodes.length).toBe(1);
    expect(engine.anchored).toBe(false);
  });

  it("test hook pitch-stall: the first node is never started, so the fallback takes over", async () => {
    const { engine, contexts, nodes, timers } = setup({ flags: "pitch-stall" });
    engine.setStream(STREAM);
    await tick();
    engine.setActive(true);
    expect(nodes[0].port.posted).toEqual([]);
    timers.advance(STALL_AFTER_MS);
    expect(nodes[1].port.posted).toEqual([{ type: "active", active: true }]);
    expect(contexts[0].wiring).toEqual(["source -> worklet2", "worklet2 -> gain", "gain -> destination"]);
  });
});

// ----------------------------------------------------------------------------- the sender

function senderSetup() {
  const playback = createStore<PlaybackState | null>(null);
  const state = createStore<MicMachineState>(initialMicState());
  const stream = createStore<MediaStream | null>(null);
  const sent: Array<{ type: string; payload: unknown }> = [];
  const engineCalls: string[] = [];
  let hubOpen = true;
  let now = 50_000;
  const sender = new PitchSender({
    hub: {
      send: (type, payload) => {
        if (!hubOpen) return false;
        sent.push({ type, payload });
        return true;
      },
      serverNow: () => now + 1234.5, // the server's clock is 1234.5 ms ahead of this phone's
      playback,
    },
    mic: { state, stream },
    engine: {
      setStream: (value) => engineCalls.push(`stream:${value ? (value as unknown as { id: string }).id : "none"}`),
      setActive: (active) => engineCalls.push(`active:${active}`),
    },
    now: () => now,
  });
  const ready = (overrides: Partial<MicMachineState> = {}): MicMachineState =>
    initialMicState({
      wanted: true,
      hubOpen: true,
      hostConnected: true,
      capture: { kind: "ready", constraints: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1, sampleRate: 48000 }, systemMuted: false },
      ...overrides,
    });
  const playing: PlaybackState = { trackId: "trk_demo00000001", status: "playing", positionSec: 1, atServerMs: 0, rate: 1, lyricsRevision: 0 };
  return { sender, playback, state, stream, sent, engineCalls, ready, playing, setHub: (open: boolean) => (hubOpen = open), advance: (ms: number) => (now += ms) };
}

function fakeStream(id: string, settings: Record<string, unknown>): MediaStream {
  return { id, getAudioTracks: () => [{ getSettings: () => settings }] } as unknown as MediaStream;
}

describe("PitchSender", () => {
  it("hands the engine the capture stream and nothing else", () => {
    const { stream, engineCalls } = senderSetup();
    expect(engineCalls).toEqual(["stream:none"]);
    stream.set(fakeStream("capture-1", {}));
    stream.set(null);
    expect(engineCalls).toEqual(["stream:none", "stream:capture-1", "stream:none"]);
  });

  it("switches the engine on only while frames are wanted", () => {
    const { state, playback, engineCalls, ready, playing } = senderSetup();
    state.set(ready());
    expect(engineCalls).not.toContain("active:true");
    playback.set(playing);
    playback.set({ ...playing, positionSec: 2 }); // the once-a-second update changes nothing
    state.set(ready({ userMuted: true }));
    state.set(ready());
    playback.set({ ...playing, status: "paused" });
    expect(engineCalls.filter((call) => call.startsWith("active"))).toEqual(["active:true", "active:false", "active:true", "active:false"]);
  });

  it("sends a batch as pitch.frames stamped with server time, corrected for buffering", () => {
    const { sender, state, playback, stream, sent, ready, playing } = senderSetup();
    stream.set(fakeStream("capture-1", { latency: 0.012 }));
    state.set(ready());
    playback.set(playing);
    sender.handleBatch(batch(0));
    expect(sent).toEqual([
      {
        type: "pitch.frames",
        payload: {
          // 5000 on this phone's clock, minus 12 ms input latency and 10 ms pipeline, plus the clock offset
          startServerMs: 5000 - 12 - PIPELINE_DELAY_MS + 1234.5,
          hopMs: 20,
          f0: [0, 220, 221, 0, 0, 0, 0, 0, 0, 0],
          rms: [0, 0.2, 0.25, 0.01, 0, 0, 0, 0, 0, 0],
        },
      },
    ]);
    expect(sender.counters).toEqual({ sent: 1, dropped: 0, frames: 10 });
    expect(sender.reading.get()).toMatchObject({ rms: 0.25, f0: 221 });
  });

  it("keeps consecutive batches contiguous: 200 ms apart", () => {
    const { sender, state, playback, stream, sent, ready, playing } = senderSetup();
    stream.set(fakeStream("capture-1", {}));
    state.set(ready());
    playback.set(playing);
    sender.handleBatch(batch(0));
    sender.handleBatch(batch(10));
    sender.handleBatch(batch(20));
    const starts = sent.map((message) => (message.payload as { startServerMs: number }).startServerMs);
    expect(starts[1] - starts[0]).toBeCloseTo(200, 6);
    expect(starts[2] - starts[1]).toBeCloseTo(200, 6);
  });

  it("sends nothing measured before a pause or a mute but delivered after it", () => {
    const { sender, state, playback, stream, sent, ready, playing } = senderSetup();
    stream.set(fakeStream("capture-1", {}));
    state.set(ready());
    playback.set(playing);
    sender.handleBatch(batch(0));
    playback.set({ ...playing, status: "paused" });
    sender.handleBatch(batch(10));
    playback.set(playing);
    state.set(ready({ userMuted: true }));
    sender.handleBatch(batch(20));
    state.set(ready({ holdToTalk: true, talkHeld: false }));
    sender.handleBatch(batch(30));
    expect(sent.length).toBe(1);
    expect(sender.counters.dropped).toBe(3);
    expect(sender.reading.get().at).toBe(0);
  });

  it("drops a batch whose time is not known, and counts a batch the hub did not take", () => {
    const { sender, state, playback, stream, sent, ready, playing, setHub } = senderSetup();
    stream.set(fakeStream("capture-1", {}));
    state.set(ready());
    playback.set(playing);
    sender.handleBatch({ ...batch(0), firstFrameAtMs: Number.NaN });
    setHub(false);
    sender.handleBatch(batch(10));
    expect(sent).toEqual([]);
    expect(sender.counters.dropped).toBe(2);
  });

  it("stops the engine when destroyed", () => {
    const { sender, engineCalls } = senderSetup();
    sender.destroy();
    expect(engineCalls.slice(-2)).toEqual(["active:false", "stream:none"]);
  });
});

describe("capture delay and the wire form", () => {
  it("uses the input latency the browser reports, or a typical value when it reports none", () => {
    expect(captureDelayMs({ latency: 0.01 })).toBeCloseTo(10 + PIPELINE_DELAY_MS, 9);
    expect(captureDelayMs({ latency: 0 })).toBe(PIPELINE_DELAY_MS);
    expect(captureDelayMs({})).toBe(DEFAULT_INPUT_LATENCY_MS + PIPELINE_DELAY_MS);
    expect(captureDelayMs(null)).toBe(DEFAULT_INPUT_LATENCY_MS + PIPELINE_DELAY_MS);
  });

  it("does not believe nonsense", () => {
    expect(captureDelayMs({ latency: 9 })).toBe(150 + PIPELINE_DELAY_MS);
    expect(captureDelayMs({ latency: -1 })).toBe(DEFAULT_INPUT_LATENCY_MS + PIPELINE_DELAY_MS);
    expect(captureDelayMs({ latency: Number.NaN })).toBe(DEFAULT_INPUT_LATENCY_MS + PIPELINE_DELAY_MS);
    expect(captureDelayMs({ latency: "0.01" })).toBe(DEFAULT_INPUT_LATENCY_MS + PIPELINE_DELAY_MS);
  });

  it("matches the contract's payload: startServerMs, hopMs, f0 and rms of equal length", () => {
    const frames = toPitchFrames(batch(0), -250.04, 30);
    expect(Object.keys(frames).sort()).toEqual(["f0", "hopMs", "rms", "startServerMs"]);
    expect(frames.startServerMs).toBe(4720);
    expect(frames.f0.length).toBe(frames.rms.length);
    expect(frames.hopMs).toBe(20);
  });
});
