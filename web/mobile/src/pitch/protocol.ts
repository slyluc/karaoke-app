/** Messages between the page and the pitch worklet. */
import type { PitchBatch } from "./framer";

export const PROCESSOR_NAME = "karaoke-pitch";

export type ToWorklet =
  /** Start or stop measuring. While inactive the processor does no work at all. */
  | { type: "active"; active: boolean }
  /** The node is being thrown away: let the processor end. */
  | { type: "stop" };

export type FromWorklet = { type: "ready"; sampleRate: number } | { type: "batch"; batch: PitchBatch };
