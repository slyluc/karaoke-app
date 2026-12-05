/**
 * The mixer as plain data: the `MixerState` of the contracts, how `mixer.command` paths
 * change it, and the rules for clamping. No Web Audio in here; the engine applies the result.
 * On-screen sliders and phone remotes both go through `applyMixerCommand`.
 */
import type { MicChannel, MixerState } from "@contracts";

export type StemName = "instrumental" | "lead" | "backing";
export const STEM_NAMES: readonly StemName[] = ["instrumental", "lead", "backing"];

/** Default mix of the brief: music and backing voices up, the original lead voice out. */
export function defaultMixer(): MixerState {
  return {
    stems: { instrumental: 1, lead: 0, backing: 1 },
    master: 0.9,
    micMonitor: true,
    // Conservative on purpose: phones near loudspeakers howl. People turn it up, not down.
    micMaster: 0.6,
    mics: {},
  };
}

export function defaultMic(): MicChannel {
  return { gain: 1, muted: false, reverb: 0.2 };
}

export type MicField = "gain" | "muted" | "reverb";

export type MixerPath =
  | { kind: "stem"; stem: StemName }
  | { kind: "master" }
  | { kind: "micMonitor" }
  | { kind: "micMaster" }
  | { kind: "mic"; clientId: string; field: MicField };

const MIC_PATH = /^mics\.(cli_[0-9a-z]{8})\.(gain|muted|reverb)$/;

/** Parse a `mixer.command` path. Returns null for anything the contract does not list. */
export function parseMixerPath(path: string): MixerPath | null {
  switch (path) {
    case "stems.instrumental":
      return { kind: "stem", stem: "instrumental" };
    case "stems.lead":
      return { kind: "stem", stem: "lead" };
    case "stems.backing":
      return { kind: "stem", stem: "backing" };
    case "master":
      return { kind: "master" };
    case "micMonitor":
      return { kind: "micMonitor" };
    case "micMaster":
      return { kind: "micMaster" };
  }
  const mic = MIC_PATH.exec(path);
  if (mic) return { kind: "mic", clientId: mic[1], field: mic[2] as MicField };
  return null;
}

export function micPath(clientId: string, field: MicField): string {
  return `mics.${clientId}.${field}`;
}

/** Upper limit of a numeric path: microphone gain may boost up to 2, everything else tops out at 1. */
function maxFor(path: MixerPath): number {
  return path.kind === "mic" && path.field === "gain" ? 2 : 1;
}

function toGain(value: number | boolean, max: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  // Three decimals are far below anything audible and keep the published state tidy.
  return Math.round(Math.min(max, Math.max(0, value)) * 1000) / 1000;
}

function toFlag(value: number | boolean): boolean | null {
  if (typeof value === "boolean") return value;
  if (value === 1) return true;
  if (value === 0) return false;
  return null;
}

export interface MixerChange {
  state: MixerState;
  changed: boolean;
  /** Why nothing happened, when nothing happened for a reason worth logging. */
  rejected?: "unknown_path" | "bad_value" | "unknown_mic";
}

/** Apply one command. Never throws; out-of-range numbers are clamped, nonsense is rejected. */
export function applyMixerCommand(state: MixerState, path: string, value: number | boolean): MixerChange {
  const parsed = parseMixerPath(path);
  if (!parsed) return { state, changed: false, rejected: "unknown_path" };

  if (parsed.kind === "micMonitor") {
    const flag = toFlag(value);
    if (flag === null) return { state, changed: false, rejected: "bad_value" };
    return flag === state.micMonitor ? { state, changed: false } : { state: { ...state, micMonitor: flag }, changed: true };
  }

  if (parsed.kind === "mic") {
    const channel = state.mics[parsed.clientId];
    if (!channel) return { state, changed: false, rejected: "unknown_mic" };
    let next: MicChannel;
    if (parsed.field === "muted") {
      const flag = toFlag(value);
      if (flag === null) return { state, changed: false, rejected: "bad_value" };
      if (flag === channel.muted) return { state, changed: false };
      next = { ...channel, muted: flag };
    } else {
      const gain = toGain(value, maxFor(parsed));
      if (gain === null) return { state, changed: false, rejected: "bad_value" };
      if (gain === channel[parsed.field]) return { state, changed: false };
      next = { ...channel, [parsed.field]: gain };
    }
    return { state: { ...state, mics: { ...state.mics, [parsed.clientId]: next } }, changed: true };
  }

  const gain = toGain(value, 1);
  if (gain === null) return { state, changed: false, rejected: "bad_value" };
  if (parsed.kind === "stem") {
    if (state.stems[parsed.stem] === gain) return { state, changed: false };
    return { state: { ...state, stems: { ...state.stems, [parsed.stem]: gain } }, changed: true };
  }
  if (state[parsed.kind] === gain) return { state, changed: false };
  return { state: { ...state, [parsed.kind]: gain }, changed: true };
}

/** Give a phone a channel strip (keeping its earlier settings when it comes back). */
export function addMic(state: MixerState, clientId: string, remembered?: MicChannel): MixerState {
  if (state.mics[clientId]) return state;
  return { ...state, mics: { ...state.mics, [clientId]: remembered ? sanitizeMic(remembered) : defaultMic() } };
}

export function removeMic(state: MixerState, clientId: string): MixerState {
  if (!state.mics[clientId]) return state;
  const mics = { ...state.mics };
  delete mics[clientId];
  return { ...state, mics };
}

/** Panic: every microphone muted at once. */
export function muteAllMics(state: MixerState, muted = true): MixerState {
  const ids = Object.keys(state.mics);
  if (ids.every((id) => state.mics[id].muted === muted)) return state;
  const mics: MixerState["mics"] = {};
  for (const id of ids) mics[id] = { ...state.mics[id], muted };
  return { ...state, mics };
}

function num(value: unknown, fallback: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(0, value)) : fallback;
}

export function sanitizeMic(raw: unknown): MicChannel {
  const base = defaultMic();
  if (!raw || typeof raw !== "object") return base;
  const r = raw as Record<string, unknown>;
  return { gain: num(r.gain, base.gain, 2), muted: typeof r.muted === "boolean" ? r.muted : base.muted, reverb: num(r.reverb, base.reverb, 1) };
}

/**
 * Rebuild a mixer from something untrusted (the state the hub replays after a reload).
 * Microphone strips are returned separately: they only come back when the phones do.
 */
export function restoreMixer(raw: unknown): { mixer: MixerState; rememberedMics: Record<string, MicChannel> } {
  const base = defaultMixer();
  if (!raw || typeof raw !== "object") return { mixer: base, rememberedMics: {} };
  const r = raw as Record<string, unknown>;
  const stems = (r.stems && typeof r.stems === "object" ? r.stems : {}) as Record<string, unknown>;
  const rememberedMics: Record<string, MicChannel> = {};
  if (r.mics && typeof r.mics === "object") {
    for (const [id, channel] of Object.entries(r.mics as Record<string, unknown>)) {
      if (/^cli_[0-9a-z]{8}$/.test(id)) rememberedMics[id] = sanitizeMic(channel);
    }
  }
  return {
    mixer: {
      stems: {
        instrumental: num(stems.instrumental, base.stems.instrumental, 1),
        lead: num(stems.lead, base.stems.lead, 1),
        backing: num(stems.backing, base.stems.backing, 1),
      },
      master: num(r.master, base.master, 1),
      micMonitor: typeof r.micMonitor === "boolean" ? r.micMonitor : base.micMonitor,
      micMaster: num(r.micMaster, base.micMaster, 1),
      mics: {},
    },
    rememberedMics,
  };
}
