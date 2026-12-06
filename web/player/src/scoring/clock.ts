/**
 * From a phone's capture time to a song position, and the scoring settings. Pure.
 *
 * Every stretch of uninterrupted playing is one `Segment`: it starts when the song starts
 * playing (or is moved while playing) and ends at pause, seek, stop or the end. A frame is
 * mapped with the segment its capture time falls in, so frames still on their way when the
 * song is paused or moved are placed where they were sung, and frames captured while the song
 * was not playing are dropped.
 */
import { DEFAULT_SETTINGS, type ScoringSettings } from "./score";

export interface Segment {
  /** Server time at which this stretch of playing began. */
  fromServerMs: number;
  /** Server time at which it ended; null while it lasts. */
  toServerMs: number | null;
  /** A point of the heard-position line: `positionSec` is heard at `atServerMs` (as in `playback.state`). */
  positionSec: number;
  atServerMs: number;
  /** The position the song was started from; frames that map before it are the lead-in. Defaults to `positionSec`. */
  startPositionSec?: number;
}

/** The song position a frame captured at `captureServerMs` belongs to, or null when it is to be dropped. */
export function mapFrame(segments: readonly Segment[], captureServerMs: number, latencyMs: number): number | null {
  for (let i = segments.length - 1; i >= 0; i--) {
    const segment = segments[i];
    if (captureServerMs < segment.fromServerMs) continue;
    if (segment.toServerMs !== null && captureServerMs >= segment.toServerMs) return null;
    const heard = segment.positionSec + (captureServerMs - segment.atServerMs) / 1000;
    if (heard < (segment.startPositionSec ?? segment.positionSec) - 1e-9) return null;
    return heard - latencyMs / 1000;
  }
  return null;
}

const SETTINGS_KEY = "karaoke.player.scoring";
export const TOLERANCE_RANGE = { min: 0.25, max: 3 } as const;
export const LATENCY_RANGE = { min: -500, max: 500 } as const;

interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): KeyValueStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** The settings as last saved on this screen; anything missing or out of range takes its default. */
export function loadSettings(storage: KeyValueStorage | null = defaultStorage()): ScoringSettings {
  let raw: unknown = null;
  try {
    raw = JSON.parse(storage?.getItem(SETTINGS_KEY) ?? "null");
  } catch {
    raw = null;
  }
  const saved = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof ScoringSettings, unknown>>;
  const number = (value: unknown, range: { min: number; max: number }, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) && value >= range.min && value <= range.max ? value : fallback;
  return {
    enabled: typeof saved.enabled === "boolean" ? saved.enabled : DEFAULT_SETTINGS.enabled,
    toleranceSemitones: number(saved.toleranceSemitones, TOLERANCE_RANGE, DEFAULT_SETTINGS.toleranceSemitones),
    latencyMs: number(saved.latencyMs, LATENCY_RANGE, DEFAULT_SETTINGS.latencyMs),
  };
}

export function saveSettings(settings: ScoringSettings, storage: KeyValueStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* private mode or full storage: the setting lasts until the page reloads */
  }
}
