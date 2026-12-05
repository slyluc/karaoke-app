import { describe, expect, it } from "vitest";
import { KeyedRateLimiter, RateLimiter, type TimerApi } from "../../src/lib/throttle";

/** A hand-cranked clock. */
function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const api: TimerApi = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      pending.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (handle) => {
      pending.delete(handle as number);
    },
  };
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = [...pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      pending.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = end;
  };
  return { api, advance, pendingCount: () => pending.size };
}

describe("RateLimiter", () => {
  it("sends the first value at once", () => {
    const { api } = fakeTimers();
    const sent: number[] = [];
    const limiter = new RateLimiter<number>((v) => sent.push(v), 80, api);
    limiter.push(0.5);
    expect(sent).toEqual([0.5]);
  });

  it("sends at most one value per interval while dragging, always the newest", () => {
    const { api, advance } = fakeTimers();
    const sent: Array<[number, number]> = [];
    const limiter = new RateLimiter<number>((v) => sent.push([api.now(), v]), 80, api);
    // A finger moving for one second, one event every 8 ms (125 events).
    for (let i = 0; i <= 125; i++) {
      limiter.push(i);
      advance(8);
    }
    advance(200);
    expect(sent.length).toBeGreaterThanOrEqual(12);
    expect(sent.length).toBeLessThanOrEqual(14);
    for (let i = 1; i < sent.length; i++) expect(sent[i][0] - sent[i - 1][0]).toBeGreaterThanOrEqual(80);
    // The host ends up exactly where the finger stopped.
    expect(sent[sent.length - 1][1]).toBe(125);
  });

  it("delivers the waiting value immediately on flush", () => {
    const { api, advance, pendingCount } = fakeTimers();
    const sent: number[] = [];
    const limiter = new RateLimiter<number>((v) => sent.push(v), 80, api);
    limiter.push(1);
    advance(10);
    limiter.push(2);
    limiter.push(3);
    expect(sent).toEqual([1]);
    limiter.flush();
    expect(sent).toEqual([1, 3]);
    expect(pendingCount()).toBe(0);
    advance(500);
    expect(sent).toEqual([1, 3]);
    limiter.flush(); // nothing waiting: nothing sent
    expect(sent).toEqual([1, 3]);
  });

  it("can drop the waiting value", () => {
    const { api, advance } = fakeTimers();
    const sent: number[] = [];
    const limiter = new RateLimiter<number>((v) => sent.push(v), 80, api);
    limiter.push(1);
    limiter.push(2);
    limiter.cancel();
    advance(500);
    expect(sent).toEqual([1]);
  });

  it("keeps the interval after a flush", () => {
    const { api, advance } = fakeTimers();
    const sent: Array<[number, number]> = [];
    const limiter = new RateLimiter<number>((v) => sent.push([api.now(), v]), 80, api);
    limiter.push(1);
    advance(40);
    limiter.push(2);
    limiter.flush(); // t = 40
    limiter.push(3); // must wait until t = 120
    advance(200);
    expect(sent).toEqual([
      [0, 1],
      [40, 2],
      [120, 3],
    ]);
  });
});

describe("KeyedRateLimiter", () => {
  it("limits each mixer path on its own", () => {
    const { api, advance } = fakeTimers();
    const sent: Array<[string, number]> = [];
    const limiter = new KeyedRateLimiter<number>((key, v) => sent.push([key, v]), 80, api);
    limiter.push("stems.lead", 0.1);
    limiter.push("stems.backing", 0.9);
    limiter.push("stems.lead", 0.2);
    expect(sent).toEqual([
      ["stems.lead", 0.1],
      ["stems.backing", 0.9],
    ]);
    limiter.flush("stems.lead");
    expect(sent[2]).toEqual(["stems.lead", 0.2]);
    limiter.push("stems.backing", 0.8);
    advance(100);
    expect(sent[3]).toEqual(["stems.backing", 0.8]);
  });
});
