/**
 * Runs the pitch worklet on the microphone stream that is already captured.
 *
 * THIS IS THE ONLY FILE THAT TOUCHES WEB AUDIO, and it must never make a sound: a phone that
 * plays anything next to its own microphone echoes. The graph is
 *
 *     capture stream ──▶ MediaStreamAudioSourceNode ──▶ AudioWorkletNode (no outputs)
 *
 * and that is all. The worklet node is created with `numberOfOutputs: 0`: there is nothing
 * to connect onwards, so nothing can reach the speakers. Browsers call a worklet node that
 * has no outputs anyway (the Web Audio rendering rules require it).
 *
 * One exception, for a browser that breaks that rule (none is known; it cannot be checked
 * without an iPhone): if the context runs but the worklet is never called, the node is
 * rebuilt with one output that goes through a gain of exactly 0 to the destination. The
 * processor never writes to its output, so that path carries silence twice over. See
 * `anchor()`; the tests check that nothing else is ever connected to the destination.
 *
 * Battery: the context exists only while the microphone is on, and is suspended whenever
 * no frames are wanted (no song playing, muted). A suspended context does no work.
 */
import type { DebugOptions } from "../lib/debug";
import { createStore, type Store } from "../lib/store";
import type { PitchBatch } from "./framer";
import { PROCESSOR_NAME, type FromWorklet, type ToWorklet } from "./protocol";

export type PitchEngineState =
  /** No microphone: nothing exists. */
  | "off"
  /** Ready and suspended: no frames are wanted right now. */
  | "idle"
  /** Frames are wanted; waiting for the first ones. */
  | "starting"
  /** Frames are arriving. */
  | "running"
  /** The browser will not start audio processing without a tap. */
  | "blocked"
  /** Audio processing runs but the worklet is not being called, even after the fallback. */
  | "stalled"
  /** This browser has no AudioWorklet. */
  | "unsupported"
  /** The worklet could not be loaded or started. */
  | "failed";

export interface PitchEngineDeps {
  /** Makes the audio context; null when the browser cannot run a worklet. */
  createContext: (() => AudioContext) | null;
  createNode: (context: AudioContext, name: string, options: AudioWorkletNodeOptions) => AudioWorkletNode;
  /** URL of the worklet module (`worklet.ts`, bundled). */
  moduleUrl: string;
  onBatch: (batch: PitchBatch) => void;
  debug?: DebugOptions;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

/** A context that is wanted but not running after this long needs a tap. */
export const BLOCKED_AFTER_MS = 1500;
/** A running context whose worklet has sent nothing for this long is not being called. */
export const STALL_AFTER_MS = 2500;

interface Graph {
  context: AudioContext;
  stream: MediaStream;
  source: MediaStreamAudioSourceNode | null;
  node: AudioWorkletNode | null;
  /** The silent tie to the destination, when the fallback was needed. */
  silence: GainNode | null;
  /** What the worklet was last told. */
  told: boolean;
}

/** What this browser offers. Kept here so no other file needs to name the audio classes. */
export function browserAudio(): Pick<PitchEngineDeps, "createContext" | "createNode"> {
  const supported = typeof AudioContext === "function" && typeof AudioWorkletNode === "function";
  return {
    createContext: supported ? () => new AudioContext() : null,
    createNode: (context, name, options) => new AudioWorkletNode(context, name, options),
  };
}

export class PitchEngine {
  readonly state: Store<PitchEngineState> = createStore<PitchEngineState>("off");
  /** For tests and the diagnostics readout. */
  readonly counters = { contexts: 0, nodes: 0, anchors: 0, batches: 0 };

  private readonly deps: PitchEngineDeps;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  private stream: MediaStream | null = null;
  private graph: Graph | null = null;
  private active = false;
  private lastBatchAt = 0;
  private activeSince = 0;
  private watchdog: { kind: "blocked" | "stall"; handle: unknown } | null = null;
  /** A tap has been spent on starting audio processing (test hook `pitch-blocked` waits for it). */
  private tapped = false;

  constructor(deps: PitchEngineDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.setTimer = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimeout ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** The silent tie to the destination is in place (see the note at the top). */
  get anchored(): boolean {
    return this.graph?.silence != null;
  }

  /** For inspection in tests only. */
  get context(): AudioContext | null {
    return this.graph?.context ?? null;
  }

  // ------------------------------------------------------------------ what the app calls

  /** The capture stream came, changed or went. Never captures anything itself. */
  setStream(stream: MediaStream | null): void {
    if (stream === this.stream) return;
    this.stream = stream;
    this.teardown();
    if (stream) this.build(stream);
    else this.state.set("off");
  }

  /** Are frames wanted right now? */
  setActive(active: boolean): void {
    if (active === this.active) return;
    this.active = active;
    if (active) this.activeSince = this.now();
    this.sync();
  }

  /** Call from a tap: lets a browser that insists on one start audio processing. */
  unlock(): void {
    this.tapped = true;
    const graph = this.graph;
    if (!graph || !this.active) return;
    if (graph.context.state === "running" && this.state.get() !== "blocked") return;
    if (this.state.get() === "blocked") this.state.set("starting");
    this.clearWatchdog();
    this.sync();
  }

  /** The page is visible again: the system may have stopped the context meanwhile. */
  refresh(): void {
    this.sync();
  }

  destroy(): void {
    this.stream = null;
    this.teardown();
    this.state.set("off");
  }

  // ------------------------------------------------------------------ building and tearing down

  private build(stream: MediaStream): void {
    const create = this.deps.createContext;
    if (!create) {
      this.state.set("unsupported");
      return;
    }
    let context: AudioContext;
    try {
      context = create();
      this.counters.contexts += 1;
    } catch (error) {
      console.warn("pitch: no audio context", error);
      this.state.set("failed");
      return;
    }
    if (!context.audioWorklet || typeof context.audioWorklet.addModule !== "function") {
      void context.close().catch(() => {});
      this.state.set("unsupported");
      return;
    }

    const graph: Graph = { context, stream, source: null, node: null, silence: null, told: false };
    this.graph = graph;
    context.addEventListener("statechange", () => {
      if (this.graph === graph) this.sync();
    });
    // Test hook: behave like a browser that leaves a new context suspended until a tap.
    if (this.needsTap()) void context.suspend().catch(() => {});

    context.audioWorklet.addModule(this.deps.moduleUrl).then(
      () => {
        if (this.graph !== graph) return;
        try {
          graph.source = context.createMediaStreamSource(stream);
          this.attachNode(graph, false);
        } catch (error) {
          this.fail(error);
          return;
        }
        this.sync();
      },
      (error) => {
        if (this.graph === graph) this.fail(error);
      },
    );
    this.sync();
  }

  /** The listening node. `anchored` adds the silent tie to the destination (fallback only). */
  private attachNode(graph: Graph, anchored: boolean): void {
    const source = graph.source;
    if (!source) return;
    this.detachNode(graph);

    const options: AudioWorkletNodeOptions = {
      numberOfInputs: 1,
      numberOfOutputs: anchored ? 1 : 0,
      channelCount: 1,
      channelCountMode: "explicit",
      channelInterpretation: "speakers",
    };
    if (anchored) options.outputChannelCount = [1];
    const node = this.deps.createNode(graph.context, PROCESSOR_NAME, options);
    this.counters.nodes += 1;
    node.port.onmessage = (event: MessageEvent<FromWorklet>) => {
      if (this.graph === graph && graph.node === node) this.onMessage(event.data);
    };
    source.connect(node);
    graph.node = node;
    graph.told = false;
    if (anchored) this.anchor(graph, node);
  }

  /**
   * Fallback for a browser that does not call a worklet node unless it leads to the
   * destination: tie it there through a gain of 0. The processor never writes to its
   * output, so the gain node is fed silence and passes on silence.
   */
  private anchor(graph: Graph, node: AudioWorkletNode): void {
    const silence = graph.context.createGain();
    silence.gain.value = 0;
    node.connect(silence);
    silence.connect(graph.context.destination);
    graph.silence = silence;
    this.counters.anchors += 1;
  }

  private detachNode(graph: Graph): void {
    const node = graph.node;
    graph.node = null;
    if (node) {
      node.port.onmessage = null;
      this.post(node, { type: "stop" });
      try {
        graph.source?.disconnect(node);
      } catch {
        /* was not connected */
      }
      try {
        node.disconnect();
      } catch {
        /* a node without outputs has nothing to disconnect */
      }
    }
    const silence = graph.silence;
    graph.silence = null;
    if (silence) {
      try {
        silence.disconnect();
      } catch {
        /* already disconnected */
      }
    }
  }

  private teardown(): void {
    this.clearWatchdog();
    const graph = this.graph;
    this.graph = null;
    if (!graph) return;
    this.detachNode(graph);
    try {
      graph.source?.disconnect();
    } catch {
      /* already disconnected */
    }
    void graph.context.close().catch(() => {});
  }

  private fail(error: unknown): void {
    console.warn("pitch: the worklet could not start", error);
    this.teardown();
    this.state.set("failed");
  }

  // ------------------------------------------------------------------ keeping it in step

  private needsTap(): boolean {
    return this.deps.debug?.has("pitch-blocked") === true && !this.tapped;
  }

  /** Bring the context and the worklet in line with whether frames are wanted. */
  private sync(): void {
    const graph = this.graph;
    if (!graph) return;
    const context = graph.context;

    if (!this.active) {
      this.clearWatchdog();
      this.tell(graph, false);
      if (context.state === "running") void context.suspend().catch(() => {});
      this.state.set("idle");
      return;
    }

    if (this.needsTap()) {
      // Test hook: stay suspended until `unlock()` is called from a tap.
      if (context.state === "running") void context.suspend().catch(() => {});
      if (this.state.get() !== "blocked") this.state.set("starting");
      this.armWatchdog("blocked", BLOCKED_AFTER_MS);
      return;
    }

    if (context.state !== "running") {
      void context.resume().catch(() => {});
      // Normally the context starts a moment later and announces it with `statechange`.
      if (this.graph !== graph) return;
      if ((context.state as AudioContextState) !== "running") {
        if (this.state.get() !== "blocked") this.state.set("starting");
        this.armWatchdog("blocked", BLOCKED_AFTER_MS);
        return;
      }
    }

    if (!graph.node) {
      this.state.set("starting"); // the worklet module is still loading
      return;
    }
    // Test hook `pitch-stall`: the first node is never told to start, as if the browser never called it.
    if (!(this.deps.debug?.has("pitch-stall") && !graph.silence)) this.tell(graph, true);
    if (this.state.get() !== "running" && this.state.get() !== "stalled") this.state.set("starting");
    this.armWatchdog("stall", STALL_AFTER_MS);
  }

  private tell(graph: Graph, active: boolean): void {
    if (!graph.node || graph.told === active) return;
    graph.told = active;
    if (active) this.activeSince = this.now();
    this.post(graph.node, { type: "active", active });
  }

  private post(node: AudioWorkletNode, message: ToWorklet): void {
    try {
      node.port.postMessage(message);
    } catch {
      /* the node is gone */
    }
  }

  private onMessage(message: FromWorklet): void {
    if (message.type !== "batch") return;
    if (!this.active) return; // measured before a pause, delivered after it
    this.lastBatchAt = this.now();
    this.counters.batches += 1;
    if (this.state.get() !== "running") this.state.set("running");
    this.deps.onBatch(message.batch);
  }

  private armWatchdog(kind: "blocked" | "stall", ms: number): void {
    if (this.watchdog?.kind === kind) return;
    this.clearWatchdog();
    const handle = this.setTimer(() => {
      this.watchdog = null;
      this.onWatchdog(kind);
    }, ms);
    this.watchdog = { kind, handle };
  }

  private clearWatchdog(): void {
    if (this.watchdog) this.clearTimer(this.watchdog.handle);
    this.watchdog = null;
  }

  private onWatchdog(kind: "blocked" | "stall"): void {
    const graph = this.graph;
    if (!graph || !this.active) return;
    const running = graph.context.state === "running";
    if (kind === "blocked") {
      if (!running || this.needsTap()) this.state.set("blocked");
      else this.sync();
      return;
    }
    if (!running) {
      this.sync();
      return;
    }
    const quietFor = this.now() - Math.max(this.lastBatchAt, this.activeSince);
    if (quietFor >= STALL_AFTER_MS - 50) {
      if (!graph.silence) {
        try {
          this.attachNode(graph, true);
        } catch (error) {
          this.fail(error);
          return;
        }
      } else {
        this.state.set("stalled");
      }
    }
    this.sync();
  }
}
