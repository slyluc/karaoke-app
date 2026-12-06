import { describe, expect, it } from "vitest";
import { Api, ApiFailure } from "../../src/lib/api";
import { clamp, formatClock, formatPercent, initials, snap } from "../../src/lib/format";
import { LEVEL_STALE_MS, isLevelStale, litSegments, meterPosition, toDb } from "../../src/lib/level";
import { createStore, shallowEqual } from "../../src/lib/store";
import { WakeLockKeeper, type WakeLockApi } from "../../src/lib/wakeLock";
import { checkYoutubeLink } from "../../src/lib/youtube";

describe("format", () => {
  it("formats song positions", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(9.9)).toBe("0:09");
    expect(formatClock(75)).toBe("1:15");
    expect(formatClock(3725)).toBe("1:02:05");
    expect(formatClock(-4)).toBe("0:00");
    expect(formatClock(Number.NaN)).toBe("0:00");
  });
  it("formats gains as percentages", () => {
    expect(formatPercent(0)).toBe("0%");
    expect(formatPercent(0.666)).toBe("67%");
    expect(formatPercent(2)).toBe("200%");
  });
  it("snaps slider values to the step without floating-point dust", () => {
    expect(snap(0.123456, 0, 1, 0.01)).toBe(0.12);
    expect(snap(0.1 + 0.2, 0, 1, 0.01)).toBe(0.3);
    expect(snap(5, 0, 1, 0.01)).toBe(1);
    expect(snap(-5, 0, 1, 0.01)).toBe(0);
    expect(snap(12.34, 0, 32, 0.1)).toBe(12.3);
    expect(clamp(3, 0, 2)).toBe(2);
  });
  it("makes avatar initials", () => {
    expect(initials("Sam")).toBe("SA");
    expect(initials("mia  lund")).toBe("ML");
    expect(initials("")).toBe("?");
    expect(initials("Ø")).toBe("Ø");
  });
});

describe("level meter", () => {
  it("maps linear levels onto a decibel scale", () => {
    expect(toDb(1)).toBe(0);
    expect(toDb(0.1)).toBeCloseTo(-20, 5);
    expect(meterPosition(0)).toBe(0);
    expect(meterPosition(1)).toBe(1);
    expect(meterPosition(2)).toBe(1);
    expect(meterPosition(0.001)).toBe(0); // -60 dB, under the floor
    expect(meterPosition(0.1)).toBeCloseTo(1 - 20 / 54, 5);
    expect(litSegments(0.1, 22)).toBe(14);
  });
  it("is stale after a few seconds without a reading, counted from when the microphone went live", () => {
    const liveSince = 10_000;
    expect(isLevelStale(0, liveSince, liveSince + 1000)).toBe(false);
    expect(isLevelStale(0, liveSince, liveSince + LEVEL_STALE_MS + 1)).toBe(true);
    expect(isLevelStale(liveSince + 5000, liveSince, liveSince + 6000)).toBe(false);
    expect(isLevelStale(liveSince + 5000, liveSince, liveSince + 5000 + LEVEL_STALE_MS + 1)).toBe(true);
  });
});

describe("checkYoutubeLink", () => {
  it("accepts the usual shapes of a YouTube song link", () => {
    for (const link of [
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      "https://youtu.be/dQw4w9WgXcQ?si=abc",
      "https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=10s",
      "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
      "https://www.youtube.com/shorts/abc123",
      "  youtube.com/watch?v=dQw4w9WgXcQ  ",
      "http://www.youtube.com/watch?v=dQw4w9WgXcQ",
    ]) {
      const check = checkYoutubeLink(link);
      expect(check.ok, link).toBe(true);
      if (check.ok) expect(check.url.startsWith("https://")).toBe(true);
    }
  });
  it("explains what is wrong with anything else", () => {
    const cases: Array<[string, RegExp]> = [
      ["", /Paste a YouTube link/],
      ["hello there", /Only YouTube links|does not look like/],
      ["https://vimeo.com/12345", /Only YouTube links/],
      ["https://www.youtube.com/playlist?list=PL123", /playlist/],
      ["https://www.youtube.com/", /does not point to a song/],
      ["https://www.youtube.com/watch", /does not point to a song/],
      ["javascript:alert(1)", /does not look like|Only YouTube/],
    ];
    for (const [link, reason] of cases) {
      const check = checkYoutubeLink(link);
      expect(check.ok, link).toBe(false);
      if (!check.ok) expect(check.reason).toMatch(reason);
    }
  });
});

describe("store", () => {
  it("notifies on change and not on an identical value", () => {
    const store = createStore({ a: 1 });
    let calls = 0;
    const off = store.subscribe(() => calls++);
    store.patch({ a: 2 });
    store.set(store.get());
    expect(calls).toBe(1);
    off();
    store.patch({ a: 3 });
    expect(calls).toBe(1);
    expect(store.get()).toEqual({ a: 3 });
  });
  it("compares slices shallowly", () => {
    expect(shallowEqual({ a: 1, b: "x" }, { a: 1, b: "x" })).toBe(true);
    expect(shallowEqual({ a: 1 }, { a: 2 })).toBe(false);
    expect(shallowEqual([1, 2], [1, 2])).toBe(true);
    expect(shallowEqual([1, 2], { 0: 1, 1: 2 })).toBe(false);
    expect(shallowEqual(null, {})).toBe(false);
  });
});

function response(status: number, body: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("Api", () => {
  it("sends the token header on every call and uses same-origin relative URLs", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const api = new Api("tok123", async (url, init) => {
      calls.push({ url, init });
      return response(200, { tracks: [] });
    });
    await api.listTracks();
    expect(calls[0].url).toBe("/api/tracks");
    expect((calls[0].init?.headers as Record<string, string>)["X-Karaoke-Token"]).toBe("tok123");
  });

  it("posts a job request as JSON", async () => {
    let seen: RequestInit | undefined;
    const api = new Api("t", async (_url, init) => {
      seen = init;
      return response(202, { job: null, existingTrackId: "trk_demo00000001" });
    });
    const result = await api.createJob({
      source: { kind: "youtube", url: "https://youtu.be/x" },
      lyricsText: null,
      language: null,
      title: null,
      artist: null,
      options: { splitBacking: true, pitch: true, useLrclib: false },
      syncedLines: null,
    });
    expect(result.existingTrackId).toBe("trk_demo00000001");
    expect(seen?.method).toBe("POST");
    expect(JSON.parse(String(seen?.body)).source).toEqual({ kind: "youtube", url: "https://youtu.be/x" });
    expect((seen?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
  });

  it("turns a contract error body into an ApiFailure with the server's message", async () => {
    const api = new Api("t", async () => response(404, { error: { code: "NOT_FOUND", message: "no track trk_x", stage: null, retryable: false, details: {} } }));
    await expect(api.listTracks()).rejects.toMatchObject({ name: "ApiFailure", status: 404, code: "NOT_FOUND", message: "no track trk_x" });
  });

  it("gives a plain message when the server cannot be reached or answers nonsense", async () => {
    const down = new Api("t", async () => {
      throw new TypeError("Failed to fetch");
    });
    const failure = (await down.listTracks().catch((error) => error)) as ApiFailure;
    expect(failure).toBeInstanceOf(ApiFailure);
    expect(failure.code).toBe("NETWORK");
    expect(failure.message).toMatch(/same Wi-Fi/);

    const odd = new Api("t", async () => new Response("<html>bad gateway</html>", { status: 502 }));
    await expect(odd.listTracks()).rejects.toMatchObject({ status: 502, retryable: true });
  });

  it("probes reachability and token validity", async () => {
    expect(await new Api("t", async () => response(200, { status: "ok" })).probe()).toBe("ok");
    expect(await new Api("t", async () => response(401, { error: { code: "UNAUTHORIZED", message: "no", stage: null, retryable: false, details: {} } })).probe()).toBe("unauthorized");
    expect(
      await new Api("t", async () => {
        throw new TypeError("offline");
      }).probe(),
    ).toBe("unreachable");
    expect(await new Api("t", async () => new Response("", { status: 502 })).probe()).toBe("unreachable");
  });
});

describe("WakeLockKeeper", () => {
  function fakeApi() {
    const sentinels: Array<{ released: boolean; release(): Promise<void>; fire(): void }> = [];
    let requests = 0;
    const api: WakeLockApi = {
      request: async () => {
        requests += 1;
        let listener: (() => void) | null = null;
        const sentinel = {
          released: false,
          release: async () => {
            sentinel.released = true;
            listener?.();
          },
          addEventListener: (_type: "release", fn: () => void) => {
            listener = fn;
          },
          fire: () => {
            sentinel.released = true;
            listener?.();
          },
        };
        sentinels.push(sentinel);
        return sentinel;
      },
    };
    return { api, sentinels, requests: () => requests };
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("holds the lock while wanted and releases it afterwards", async () => {
    const { api, sentinels, requests } = fakeApi();
    const seen: string[] = [];
    const keeper = new WakeLockKeeper({ api, isVisible: () => true, onChange: (status) => seen.push(status) });
    keeper.set(true);
    await tick();
    expect(keeper.status).toBe("held");
    keeper.set(true); // no second request while held
    await tick();
    expect(requests()).toBe(1);
    keeper.set(false);
    expect(sentinels[0].released).toBe(true);
    expect(keeper.status).toBe("idle");
    expect(seen).toEqual(["held", "idle"]);
  });

  it("asks again when the page comes back after the browser dropped the lock", async () => {
    const { api, sentinels, requests } = fakeApi();
    let visible = true;
    const keeper = new WakeLockKeeper({ api, isVisible: () => visible });
    keeper.set(true);
    await tick();
    visible = false;
    sentinels[0].fire(); // the browser releases the lock when the page is hidden
    expect(keeper.status).toBe("idle");
    keeper.refresh(); // still hidden: nothing to do
    await tick();
    expect(requests()).toBe(1);
    visible = true;
    keeper.refresh();
    await tick();
    expect(requests()).toBe(2);
    expect(keeper.status).toBe("held");
  });

  it("says so when the phone has no wake lock or refuses it", async () => {
    const none = new WakeLockKeeper({ api: null, isVisible: () => true });
    none.set(true);
    expect(none.status).toBe("unsupported");

    const refusing = new WakeLockKeeper({ api: { request: () => Promise.reject(new Error("battery saver")) }, isVisible: () => true });
    refusing.set(true);
    await tick();
    expect(refusing.status).toBe("failed");
  });

  it("lets go of a lock that arrives after it stopped being wanted", async () => {
    const { api, sentinels } = fakeApi();
    const keeper = new WakeLockKeeper({ api, isVisible: () => true });
    keeper.set(true);
    keeper.set(false);
    await tick();
    expect(sentinels[0].released).toBe(true);
    expect(keeper.status).toBe("idle");
  });
});
