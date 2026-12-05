/**
 * Turning the host's level readings into a meter. `rms` and `peak` are linear (1.0 is full
 * scale); ears and meters work in decibels.
 */

export const METER_FLOOR_DB = -54;

export function toDb(linear: number): number {
  if (!(linear > 0)) return Number.NEGATIVE_INFINITY;
  return 20 * Math.log10(linear);
}

/** 0..1 position on the meter for a linear level. */
export function meterPosition(linear: number, floorDb: number = METER_FLOOR_DB): number {
  const db = toDb(linear);
  if (db <= floorDb) return 0;
  if (db >= 0) return 1;
  return 1 - db / floorDb;
}

/** How many of `segments` lamps should be lit. */
export function litSegments(linear: number, segments: number): number {
  return Math.round(meterPosition(linear) * segments);
}

/** Milliseconds without a reading after which the meter is considered stale. */
export const LEVEL_STALE_MS = 3500;

export function isLevelStale(lastReadingAt: number, liveSince: number, now: number): boolean {
  const reference = Math.max(lastReadingAt, liveSince);
  return now - reference > LEVEL_STALE_MS;
}
