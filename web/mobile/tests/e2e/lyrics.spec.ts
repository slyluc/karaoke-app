/**
 * Lyrics and scores on the microphone tab (D7), against the mock hub and the host stand-in.
 *
 * The demo track's lines (fixtures/tracks/trk_demo00000001): l1 4.0-5.95 "Testing one two
 * three" (words 4.0, 4.5, 5.0, 5.5), l2 7.0-9.2 "Every word should light on time", … l4 ends at
 * 15.45, l5 starts at 22.0 (a 6.5 s break), l7 ends at 30.65. trk_demo00000002 has no lyrics
 * and no reference melody (`pitch` is null).
 *
 * The mock hub keeps lyric edits for the whole run: a test that changes them puts them back.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { DEMO_TRACK, DEMO_TRACK_2, DEMO_TRACK_TITLE, HUB_HTTP, RawPhone, clientId, expectMic, hostPlays, openHost, openPhone, tab } from "./helpers";

interface LyricsTrack {
  lyrics: { revision: number; offsetMs: number; lines: Array<{ id: string; text: string; words: Array<{ text: string }> }> };
}

const lyricLine = (page: Page) => page.getByTestId("lyric-line");
const nowWord = (page: Page) => page.getByTestId("lyric-word-now");
const lyrics = (page: Page) => page.getByTestId("lyrics");

async function fetches(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __karaoke: { nowPlaying: { counters: { fetches: number } } } }).__karaoke.nowPlaying.counters.fetches);
}

async function hostSend(host: Page, type: string, payload: Record<string, unknown>): Promise<void> {
  const sent = await host.evaluate(([t, p]) => window.host.send(t as string, p as Record<string, unknown>, null), [type, payload] as const);
  expect(sent).toBe(true);
}

async function getTrack(request: APIRequestContext, trackId: string): Promise<LyricsTrack> {
  const response = await request.get(`${HUB_HTTP}/api/tracks/${trackId}`);
  expect(response.ok()).toBe(true);
  return (await response.json()) as LyricsTrack;
}

async function putLyrics(request: APIRequestContext, trackId: string, body: { baseRevision: number; offsetMs: number; lines: unknown[] }): Promise<LyricsTrack> {
  const response = await request.put(`${HUB_HTTP}/api/tracks/${trackId}/lyrics`, { data: body });
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as LyricsTrack;
}

test("lyrics follow playback: words light up, seeks, pauses, the break and the end", async ({ browser, context }) => {
  const host = await openHost(context);
  // The microphone stays off the whole time: lyrics do not depend on it.
  const { context: phoneContext, page } = await openPhone(browser, "Lena");
  await expect(page.getByTestId("song")).toHaveCount(0);
  await expect(page.locator(".mic")).not.toHaveAttribute("data-song", /.*/);

  await hostPlays(host, DEMO_TRACK, 4.6);
  await expect(page.getByTestId("song")).toHaveAttribute("data-lyrics", "yes");
  await expect(page.getByTestId("song-title")).toHaveText(DEMO_TRACK_TITLE);
  await expect(page.getByTestId("song-status")).toHaveText("Now singing");
  await expect(page.locator(".mic")).toHaveAttribute("data-song", "true");
  await expect(lyricLine(page)).toHaveAttribute("data-line", "l1");
  await expect(lyricLine(page)).toHaveText("Testing one two three");
  await expect(page.getByTestId("lyric-next")).toHaveText("Every word should light on time");
  // The highlight moves on by itself as the song plays.
  // (Generous timeouts: a headless browser on a busy machine can skip frames for a second or two;
  // the display then simply catches up, which is what it should do.)
  await expect(nowWord(page)).toHaveText(/^(one|two|three)$/);
  await expect(page.locator('.lw[data-s="done"]').first()).toHaveText("Testing");
  // …and on to the next line.
  await expect(lyricLine(page)).toHaveAttribute("data-line", "l2", { timeout: 8_000 });

  // The fill inside the current word grows frame by frame.
  await host.evaluate(() => void window.host.publishPlayback({ status: "playing", positionSec: 7.0 }));
  await expect(nowWord(page)).toHaveText("Every");
  const p1 = Number(await nowWord(page).evaluate((element) => (element as HTMLElement).style.getPropertyValue("--p")));
  await page.waitForTimeout(150);
  const p2 = Number(await nowWord(page).evaluate((element) => (element as HTMLElement).style.getPropertyValue("--p")));
  expect(p2).toBeGreaterThan(p1);

  // Seek.
  await host.evaluate(() => void window.host.publishPlayback({ positionSec: 13.6 }));
  await expect(lyricLine(page)).toHaveAttribute("data-line", "l4");
  await expect(lyricLine(page)).toHaveText("Singing softly side by side");
  // …and back, while paused.
  await host.evaluate(() => void window.host.publishPlayback({ status: "paused", positionSec: 8.1 }));
  await expect(lyricLine(page)).toHaveAttribute("data-line", "l2");
  await expect(nowWord(page)).toHaveText("light");

  // Pause: everything holds still.
  await host.evaluate(() => void window.host.publishPlayback({ status: "paused", positionSec: 8.6 }));
  await expect(page.getByTestId("song-status")).toHaveText("Paused");
  await expect(nowWord(page)).toHaveText("on");
  await expect(page.locator('.lw[data-s="done"]')).toHaveCount(4);
  const held = await nowWord(page).evaluate((element) => (element as HTMLElement).style.getPropertyValue("--p"));
  await page.waitForTimeout(1_200);
  await expect(nowWord(page)).toHaveText("on");
  expect(await nowWord(page).evaluate((element) => (element as HTMLElement).style.getPropertyValue("--p"))).toBe(held);

  // A short gap between lines: the next line is shown ready, nothing highlighted.
  await host.evaluate(() => void window.host.publishPlayback({ status: "paused", positionSec: 9.6 }));
  await expect(lyrics(page)).toHaveAttribute("data-phase", "waiting");
  await expect(lyricLine(page)).toHaveAttribute("data-line", "l3");
  await expect(lyricLine(page)).toHaveAttribute("data-upcoming", "true");
  await expect(nowWord(page)).toHaveCount(0);

  // The instrumental break (15.45 to 22.0): a countdown to the next line.
  await host.evaluate(() => void window.host.publishPlayback({ status: "playing", positionSec: 16.0 }));
  await expect(lyrics(page)).toHaveAttribute("data-phase", "break");
  await expect(page.getByTestId("lyric-countdown")).toContainText(/your next line in [56] s/);
  await expect(lyricLine(page)).toHaveAttribute("data-line", "l5");
  await expect(page.getByTestId("lyric-countdown")).toContainText("your next line in 4 s", { timeout: 4_000 });
  // It keeps counting down to the line, it does not stop at 4.
  await expect(page.getByTestId("lyric-countdown")).toContainText("your next line in 3 s", { timeout: 2_500 });

  // After the last line.
  await host.evaluate(() => void window.host.publishPlayback({ status: "playing", positionSec: 31.0 }));
  await expect(lyrics(page)).toHaveAttribute("data-phase", "done");
  await expect(lyricLine(page)).toHaveAttribute("data-line", "");

  // Ended, then stopped: the panel goes away and the disc grows back.
  await host.evaluate(() => void window.host.publishPlayback({ status: "ended", positionSec: 32.0 }));
  await expect(page.getByTestId("song-status")).toHaveText("Finished");
  await host.evaluate(() => void window.host.publishPlayback({ status: "idle", trackId: null, positionSec: 0 }));
  await expect(page.getByTestId("song")).toHaveCount(0);
  await expect(page.locator(".mic")).not.toHaveAttribute("data-song", /.*/);
  await phoneContext.close();
});

test("a song without lyrics or reference melody: a plain note and nothing about scores", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Lena");
  const id = await clientId(page);
  await hostPlays(host, DEMO_TRACK, 4.6);
  await expect(lyricLine(page)).toHaveAttribute("data-line", "l1");

  // Track change.
  await hostPlays(host, DEMO_TRACK_2, 1);
  await expect(page.getByTestId("song")).toHaveAttribute("data-lyrics", "none");
  await expect(page.getByTestId("song-note")).toContainText("This song has no lyrics to show");
  await expect(page.getByTestId("lyrics")).toHaveCount(0);

  // Even if score messages arrived for it, a song with no reference shows nothing about scores.
  await hostSend(host, "score.update", { trackId: DEMO_TRACK_2, clientId: id, lineId: "l1", linePct: 0.8, points: 800, total: 800, streak: 1 });
  await hostSend(host, "score.final", { trackId: DEMO_TRACK_2, results: [{ clientId: id, name: "Lena", total: 800, accuracyPct: 0.8, rank: 1 }] });
  await page.waitForTimeout(800);
  await expect(page.getByTestId("score-strip")).toHaveCount(0);
  await expect(page.getByTestId("results")).toHaveCount(0);

  // Back to a song with lyrics.
  await host.evaluate((trackId) => void window.host.publishPlayback({ trackId, status: "paused", positionSec: 8.1 }), DEMO_TRACK);
  await expect(nowWord(page)).toHaveText("light");
  await phoneContext.close();
});

test("lyrics are fetched again when the host announces a newer revision, and lyrics.offsetMs is applied", async ({ browser, context, request }) => {
  const host = await openHost(context);
  // This phone never sees `tracks.changed`, so only `playback.state.lyricsRevision` can tell it.
  const { context: phoneContext, page } = await openPhone(browser, "Lena", "", async (phonePage) => {
    await phonePage.routeWebSocket(/\/ws\?/, (socket) => {
      const server = socket.connectToServer();
      socket.onMessage((message) => server.send(message));
      server.onMessage((message) => {
        if (typeof message === "string" && message.includes('"type":"tracks.changed"')) return;
        socket.send(message);
      });
    });
  });
  await hostPlays(host, DEMO_TRACK, 4.6);
  await expect(lyricLine(page)).toHaveText("Testing one two three");
  await host.evaluate(() => void window.host.publishPlayback({ status: "paused", positionSec: 4.6 }));

  const original = await getTrack(request, DEMO_TRACK);
  try {
    const lines = JSON.parse(JSON.stringify(original.lyrics.lines)) as LyricsTrack["lyrics"]["lines"];
    lines[0].text = "Checking one two three";
    lines[0].words[0].text = "Checking";
    const changed = await putLyrics(request, DEMO_TRACK, { baseRevision: original.lyrics.revision, offsetMs: 1000, lines });
    expect(changed.lyrics.revision).toBe(original.lyrics.revision + 1);

    const before = await fetches(page);
    await page.waitForTimeout(1_000);
    await expect(lyricLine(page)).toHaveText("Testing one two three");

    // The host announces the new revision (and moves to 5.6 s: 4.6 s on the lyric clock once the
    // 1000 ms offset is applied).
    await host.evaluate((revision) => void window.host.publishPlayback({ status: "paused", positionSec: 5.6, lyricsRevision: revision }), changed.lyrics.revision);
    await expect(lyricLine(page)).toHaveText("Checking one two three");
    await expect(nowWord(page)).toHaveText("one");
    expect(await fetches(page)).toBe(before + 1);

    // The same revision announced again (every playback message carries it): no refetch.
    await host.evaluate(() => void window.host.publishPlayback({ status: "paused", positionSec: 6.1 }));
    await expect(nowWord(page)).toHaveText("two");
    await page.waitForTimeout(500);
    expect(await fetches(page)).toBe(before + 1);
  } finally {
    const current = await getTrack(request, DEMO_TRACK);
    await putLyrics(request, DEMO_TRACK, { baseRevision: current.lyrics.revision, offsetMs: original.lyrics.offsetMs, lines: original.lyrics.lines });
  }
  await phoneContext.close();
});

test("scores from the host: running total, line result and streak, then the results card", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Lena");
  const id = await clientId(page);
  await hostPlays(host, DEMO_TRACK, 6);
  await expect(page.getByTestId("lyrics")).toBeVisible();
  await expect(page.getByTestId("score-strip")).toHaveCount(0);

  await hostSend(host, "score.update", { trackId: DEMO_TRACK, clientId: id, lineId: "l1", linePct: 0.93, points: 930, total: 930, streak: 1 });
  await expect(page.getByTestId("score-total")).toHaveText("930");
  await expect(page.getByTestId("score-line")).toContainText("Perfect!");
  await expect(page.getByTestId("score-line")).toContainText("+930 · 93% on pitch");
  await expect(page.getByTestId("score-streak")).toHaveCount(0);

  await hostSend(host, "score.update", { trackId: DEMO_TRACK, clientId: id, lineId: "l2", linePct: 0.6, points: 600, total: 1530, streak: 2 });
  await expect(page.getByTestId("score-total")).toHaveText("1,530");
  await expect(page.getByTestId("score-line")).toContainText("Nice");
  await expect(page.getByTestId("score-streak")).toHaveText("2 in a row");

  // Another singer's line changes nothing here.
  await hostSend(host, "score.update", { trackId: DEMO_TRACK, clientId: "cli_zz000001", lineId: "l2", linePct: 1, points: 1000, total: 2000, streak: 2 });
  await page.waitForTimeout(500);
  await expect(page.getByTestId("score-total")).toHaveText("1,530");

  // A low line gets encouragement, not a telling-off.
  await hostSend(host, "score.update", { trackId: DEMO_TRACK, clientId: id, lineId: "l3", linePct: 0.1, points: 100, total: 1630, streak: 0 });
  await expect(page.getByTestId("score-line")).toContainText("Next one!");
  await expect(page.getByTestId("score-streak")).toHaveCount(0);

  // The song ends; the singer is on another tab: a toast points to the results.
  await host.evaluate(() => void window.host.publishPlayback({ status: "ended", positionSec: 32 }));
  await tab(page, "remote");
  const final = {
    trackId: DEMO_TRACK,
    results: [
      { clientId: id, name: "Lena", total: 1630, accuracyPct: 0.54, rank: 2 },
      { clientId: "cli_zz000001", name: "Omar", total: 2000, accuracyPct: 0.67, rank: 1 },
    ],
  };
  await hostSend(host, "score.final", final);
  await expect(page.getByTestId("toast")).toContainText("you came 2nd");
  await tab(page, "mic");
  const results = page.getByTestId("results");
  await expect(results).toBeVisible();
  await expect(page.getByTestId("results-mine")).toHaveText("You came 2nd with 1,630 points");
  await expect(results).toContainText(DEMO_TRACK_TITLE);
  await expect(page.getByTestId("result-row")).toHaveCount(2);
  await expect(page.getByTestId("result-row").first()).toContainText("Omar");
  await expect(page.getByTestId("result-row").nth(1)).toContainText("Lena (you)");
  await expect(page.getByTestId("result-row").nth(1)).toHaveAttribute("data-me", "true");
  await expect(page.getByTestId("result-row").nth(1)).toContainText("54%");
  await expect(page.getByTestId("score-strip")).toHaveCount(0);
  // The song is over: the results take the place of the lyrics.
  await expect(page.getByTestId("song")).toHaveCount(0);

  // The results stay when the host goes idle, until closed.
  await host.evaluate(() => void window.host.publishPlayback({ status: "idle", trackId: null, positionSec: 0 }));
  await page.waitForTimeout(500);
  await expect(results).toBeVisible();
  await page.getByTestId("results-close").click();
  await expect(results).toHaveCount(0);

  // A results card from the last song goes when the next one starts.
  await hostPlays(host, DEMO_TRACK, 1);
  await hostSend(host, "score.final", final);
  await expect(results).toBeVisible();
  await hostPlays(host, DEMO_TRACK, 0);
  await expect(results).toHaveCount(0);
  await phoneContext.close();
});

test("a phone that cannot have a microphone still gets lyrics and results", async ({ browser, context }) => {
  const host = await openHost(context);

  // A browser with no microphone support at all: the blocker card, with the lyrics above it.
  const unsupported = await openPhone(browser, "Lena", "&debug=unsupported");
  const id = await clientId(unsupported.page);
  await expect(unsupported.page.getByTestId("mic-blocked")).toBeVisible();
  await host.evaluate((trackId) => void window.host.publishPlayback({ trackId, status: "paused", positionSec: 8.1 }), DEMO_TRACK);
  await expect(nowWord(unsupported.page)).toHaveText("light");

  // Every slot taken.
  const roomFull = await openPhone(browser, "Omar", "&debug=room-full");
  const otherId = await clientId(roomFull.page);
  await roomFull.page.getByTestId("mic-enable").click();
  await expectMic(roomFull.page, "room-full");
  await expect(roomFull.page.getByTestId("lyrics")).toBeVisible();
  await expect(roomFull.page.getByTestId("lyric-line")).toHaveAttribute("data-line", /^l\d$/);

  await hostSend(host, "score.final", {
    trackId: DEMO_TRACK,
    results: [
      { clientId: otherId, name: "Omar", total: 0, accuracyPct: 0, rank: 2 },
      { clientId: id, name: "Lena", total: 900, accuracyPct: 0.4, rank: 1 },
    ],
  });
  await expect(unsupported.page.getByTestId("results-mine")).toHaveText("You came 1st with 900 points");
  await expect(roomFull.page.getByTestId("results-mine")).toHaveText("You came 2nd with 0 points");
  await unsupported.context.close();
  await roomFull.context.close();
});

test("a singer who is not in the results sees the ranking without a line of their own", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Lena");
  const singer = await RawPhone.join("Omar");
  try {
    await hostPlays(host, DEMO_TRACK, 2);
    await hostSend(host, "score.final", { trackId: DEMO_TRACK, results: [{ clientId: singer.clientId, name: "Omar", total: 1200, accuracyPct: 0.7, rank: 1 }] });
    await expect(page.getByTestId("results-mine")).toHaveText("How it went");
    await expect(page.getByTestId("result-row")).toHaveCount(1);
    await expect(page.locator('[data-testid="result-row"][data-me]')).toHaveCount(0);
  } finally {
    await singer.close();
  }
  await phoneContext.close();
});

test("while a song plays, the lyrics change the page only when a word or line changes", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Lena");
  await hostPlays(host, DEMO_TRACK, 6.9);
  await expect(lyricLine(page)).toHaveAttribute("data-line", "l2");
  // Over 2 s of l2 (six words): count structural changes and style writes in the lyrics.
  const counts = await page.evaluate(async () => {
    const root = document.querySelector('[data-testid="lyrics"]') as HTMLElement;
    const tally = { childList: 0, styleWrites: 0, otherAttributes: 0, frames: 0, longestFrameMs: 0 };
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "childList" || record.type === "characterData") tally.childList += 1;
        else if (record.attributeName === "style") tally.styleWrites += 1;
        else tally.otherAttributes += 1;
      }
    });
    observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
    let last = performance.now();
    const until = last + 2000;
    await new Promise<void>((resolve) => {
      const frame = (now: number) => {
        tally.frames += 1;
        tally.longestFrameMs = Math.max(tally.longestFrameMs, now - last);
        last = now;
        if (now < until) requestAnimationFrame(frame);
        else resolve();
      };
      requestAnimationFrame(frame);
    });
    observer.disconnect();
    return tally;
  });
  console.log(`[measurement] lyrics over 2 s of singing: ${JSON.stringify(counts)}`);
  // One style write per frame for the fill; a handful of re-renders for six words.
  expect(counts.otherAttributes + counts.childList).toBeLessThan(80);
  expect(counts.styleWrites).toBeGreaterThan(10);
  await phoneContext.close();
});
