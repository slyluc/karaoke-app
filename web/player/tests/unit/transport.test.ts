import { describe, expect, it } from "vitest";
import { livePosition, type PlaybackState } from "@contracts";
import {
  clampPosition,
  hasEnded,
  heardPosition,
  pauseAt,
  publishPoint,
  renderedPosition,
  restAt,
  startAt,
  START_LEAD_SEC,
} from "../../src/audio/transport";

const DURATION = 32;

describe("transport", () => {
  it("rests where it was put, clamped to the song", () => {
    expect(restAt(5, DURATION).anchorPos).toBe(5);
    expect(restAt(-3, DURATION).anchorPos).toBe(0);
    expect(restAt(99, DURATION).anchorPos).toBe(DURATION);
    expect(clampPosition(Number.NaN, DURATION)).toBe(0);
  });

  it("does not move while paused", () => {
    const t = restAt(7.5, DURATION);
    expect(renderedPosition(t, 100)).toBe(7.5);
    expect(renderedPosition(t, 200)).toBe(7.5);
    expect(heardPosition(t, 200, 0.04)).toBe(7.5);
  });

  it("schedules the start slightly ahead and holds the start position until then", () => {
    const t = startAt(10, 50, DURATION);
    expect(t.anchorCtx).toBeCloseTo(50 + START_LEAD_SEC, 10);
    expect(renderedPosition(t, 50)).toBe(10);
    expect(renderedPosition(t, 50 + START_LEAD_SEC / 2)).toBe(10);
    expect(renderedPosition(t, 50 + START_LEAD_SEC + 1.25)).toBeCloseTo(11.25, 10);
  });

  it("advances one second per second of audio clock and stops at the end", () => {
    const t = startAt(30, 0, DURATION, 0);
    expect(renderedPosition(t, 1)).toBeCloseTo(31, 10);
    expect(renderedPosition(t, 5)).toBe(DURATION);
    expect(hasEnded(t, 1.9)).toBe(false);
    expect(hasEnded(t, 2)).toBe(true);
    expect(hasEnded(restAt(DURATION, DURATION), 99)).toBe(false);
  });

  it("reports what is heard: the rendered position minus the output latency", () => {
    const t = startAt(4, 10, DURATION, 0);
    expect(renderedPosition(t, 12)).toBeCloseTo(6, 10);
    expect(heardPosition(t, 12, 0.05)).toBeCloseTo(5.95, 10);
    // Until the first sample has travelled through the output, the start position is what is "heard".
    expect(heardPosition(t, 10.02, 0.05)).toBe(4);
    // A broken latency value never moves the position forward.
    expect(heardPosition(t, 12, -1)).toBeCloseTo(6, 10);
  });

  it("pauses on the sample being rendered, so resuming loses nothing", () => {
    const playing = startAt(4, 10, DURATION, 0);
    const paused = pauseAt(playing, 13.5);
    expect(paused.playing).toBe(false);
    expect(paused.anchorPos).toBeCloseTo(7.5, 10);
    const resumed = startAt(paused.anchorPos, 20, DURATION, 0);
    expect(renderedPosition(resumed, 20)).toBeCloseTo(7.5, 10);
  });
});

describe("published position", () => {
  const state = (point: { positionSec: number; atServerMs: number }, status: PlaybackState["status"]): PlaybackState => ({
    trackId: "trk_demo00000001",
    status,
    positionSec: point.positionSec,
    atServerMs: point.atServerMs,
    rate: 1,
    lyricsRevision: 0,
  });

  it("publishes the resting position with an integer server time", () => {
    const point = publishPoint(restAt(12.34, DURATION), 99, 0.05, 1765000000000.6);
    expect(point).toEqual({ positionSec: 12.34, atServerMs: 1765000000001 });
    expect(Number.isInteger(point.atServerMs)).toBe(true);
  });

  it("lets a listener extrapolate exactly the heard position", () => {
    const latency = 0.04;
    const t = startAt(10, 100, DURATION, 0.06);
    const serverAtCtx = (ctx: number) => 1765000000000 + (ctx - 100) * 1000;

    // Published half a second into playback, read by a phone 300 ms later.
    const point = publishPoint(t, 100.56, latency, serverAtCtx(100.56));
    const later = 100.86;
    const derived = livePosition(state(point, "playing"), serverAtCtx(later));
    expect(derived).toBeCloseTo(heardPosition(t, later, latency), 3);
  });

  it("stays consistent right after a start, before the sound reaches the speakers", () => {
    const latency = 0.04;
    const t = startAt(10, 100, DURATION, 0.06);
    const serverAtCtx = (ctx: number) => 1765000000000 + (ctx - 100) * 1000;
    const point = publishPoint(t, 100, latency, serverAtCtx(100));
    expect(point.positionSec).toBeGreaterThanOrEqual(0);
    // 100 ms later the sound has just become audible at the start position.
    const derived = livePosition(state(point, "playing"), serverAtCtx(100.1));
    expect(derived).toBeCloseTo(10, 3);
    // Half a second later both agree as well.
    expect(livePosition(state(point, "playing"), serverAtCtx(100.6))).toBeCloseTo(heardPosition(t, 100.6, latency), 3);
  });

  it("never publishes a negative position when starting from the top", () => {
    const latency = 0.04;
    const t = startAt(0, 100, DURATION, 0.06);
    const serverNow = 1765000000000;
    const point = publishPoint(t, 100, latency, serverNow);
    expect(point.positionSec).toBe(0);
    // The timestamp is moved to the instant the first sample is heard (100 ms ahead).
    expect(point.atServerMs).toBe(serverNow + 100);
    expect(livePosition(state(point, "playing"), serverNow + 50)).toBe(0);
    expect(livePosition(state(point, "playing"), serverNow + 600)).toBeCloseTo(0.5, 3);
    expect(livePosition(state(point, "playing"), serverNow + 600)).toBeCloseTo(heardPosition(t, 100.6, latency), 3);
  });

  it("caps the published position at the end of the song", () => {
    const t = startAt(31, 0, DURATION, 0);
    expect(publishPoint(t, 5, 0, 1000).positionSec).toBe(DURATION);
  });
});
