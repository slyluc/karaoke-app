/** `m:ss` for a number of seconds (never negative, never NaN). */
export function formatTime(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const whole = Math.floor(safe);
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/** `m:ss.t` for a position inside a song, to a tenth of a second (the lyric editor's time column). */
export function formatTimeFine(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const tenths = Math.floor(safe * 10 + 1e-6);
  const m = Math.floor(tenths / 600);
  const s = Math.floor((tenths % 600) / 10);
  return `${m}:${s.toString().padStart(2, "0")}.${tenths % 10}`;
}

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** Linear gain to decibels, floored so silence stays finite. */
export function toDb(gain: number, floorDb = -100): number {
  return gain > 0 ? Math.max(floorDb, 20 * Math.log10(gain)) : floorDb;
}

export function fromDb(db: number): number {
  return 10 ** (db / 20);
}

/** "2.4 kHz" / "440 Hz". */
export function formatHz(hz: number): string {
  return hz >= 1000 ? `${(hz / 1000).toFixed(hz >= 10000 ? 0 : 1)} kHz` : `${Math.round(hz)} Hz`;
}

/** Up to two initials for a cover tile. */
export function initials(title: string): string {
  const words = title.replace(/[^\p{L}\p{N}\s]/gu, " ").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "♪";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

/** A stable hue (0..359) from any string, for generated cover tiles. */
export function hueFor(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619) >>> 0;
  // Spread neighbouring ids (which differ in one character) far apart on the colour wheel.
  return Math.floor(((hash * 0.61803398875) % 1) * 360);
}
