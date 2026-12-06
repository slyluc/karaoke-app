/**
 * Every state a singer can land in, reached through its test hook (`?debug=<flag>`, development
 * builds only), checked for its message, checked for no sideways scrolling at 360 px, and
 * screenshotted to `test-results/screens/`.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  APP_URL,
  DEMO_TRACK,
  DEMO_TRACK_2,
  clientId,
  expectMic,
  expectNoHorizontalScroll,
  hostPlays,
  micOn,
  openHost,
  openPhone,
  openPhoneWithNetwork,
  tab,
  type Karaoke,
} from "./helpers";

const SCREENS = path.join(import.meta.dirname, "..", "..", "test-results", "screens");

async function shot(page: Page, name: string): Promise<void> {
  mkdirSync(SCREENS, { recursive: true });
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: path.join(SCREENS, `${name}.png`), fullPage: true, animations: "disabled" });
}

test.describe("before joining", () => {
  test("no token", async ({ page }) => {
    await page.goto(`${APP_URL}&debug=no-token`);
    await expect(page.getByTestId("screen")).toHaveAttribute("data-screen", "no-token");
    await expect(page.getByRole("heading")).toHaveText("Scan the code on the karaoke screen");
    await shot(page, "01-no-token");
  });

  test("name form", async ({ page }) => {
    await page.goto(APP_URL);
    await expect(page.getByTestId("screen")).toHaveAttribute("data-screen", "join");
    await page.getByTestId("name-input").fill("Sam");
    await shot(page, "02-join");
  });

  test("link no longer accepted", async ({ browser }) => {
    const { context, page } = await openPhone(browser, null, "&debug=expired");
    await page.getByTestId("name-input").fill("Sam");
    await page.getByTestId("join-button").click();
    await expect(page.getByTestId("screen")).toHaveAttribute("data-screen", "expired");
    await shot(page, "03-expired");
    await context.close();
  });

  test("cannot reach the karaoke computer", async ({ browser }) => {
    const { context, page } = await openPhone(browser, null, "&debug=unreachable");
    await page.getByTestId("name-input").fill("Sam");
    await page.getByTestId("join-button").click();
    await expect(page.getByTestId("screen")).toHaveAttribute("data-screen", "connecting");
    await shot(page, "04-connecting");
    await expect(page.getByTestId("screen")).toHaveAttribute("data-screen", "unreachable", { timeout: 15_000 });
    await shot(page, "05-unreachable");
    await context.close();
  });

  test("replaced by another tab", async ({ browser }) => {
    const { context, page } = await openPhone(browser, null, "&debug=replaced");
    await page.getByTestId("name-input").fill("Sam");
    await page.getByTestId("join-button").click();
    await expect(page.getByTestId("screen")).toHaveAttribute("data-screen", "replaced");
    await expect(page.getByTestId("take-over")).toBeVisible();
    await shot(page, "06-replaced");
    await context.close();
  });
});

test.describe("connection banners", () => {
  test("karaoke screen not open", async ({ browser }) => {
    const { context, page } = await openPhone(browser, "Sam");
    await expect(page.getByTestId("banner-no-host")).toBeVisible();
    await shot(page, "10-no-host-mic");
    await tab(page, "remote");
    await expect(page.getByTestId("panic")).toBeDisabled();
    await shot(page, "11-no-host-remote");
    await context.close();
  });

  test("reconnecting, then still trying", async ({ browser }) => {
    const { context, page, network } = await openPhoneWithNetwork(browser, "Sam");
    // From now on every new socket fails, as when the Wi-Fi is gone.
    network.wifi = false;
    await page.evaluate(() => (window as unknown as { __karaoke: Karaoke }).__karaoke.session.debugDropSocket());
    await expect(page.getByTestId("banner-reconnecting")).toContainText("Connection lost");
    await shot(page, "12-reconnecting");
    await expect(page.getByTestId("banner-reconnecting")).toContainText("Still trying", { timeout: 20_000 });
    await shot(page, "13-reconnecting-still-trying");
    // The Wi-Fi returns: back in without anyone touching the phone.
    network.wifi = true;
    await expect(page.getByTestId("banner-reconnecting")).toBeHidden({ timeout: 20_000 });
    await context.close();
  });
});

test.describe("the microphone cannot be offered", () => {
  test("page is not a secure context", async ({ browser }) => {
    const { context, page } = await openPhone(browser, "Sam", "&debug=insecure");
    const card = page.getByTestId("mic-blocked");
    await expect(card).toHaveAttribute("data-blocker", "insecure");
    await expect(card).toContainText("The microphone needs the secure link");
    await expect(card.getByTestId("setup-link")).toHaveAttribute("href", "http://127.0.0.1:8080/setup");
    await expect(page.getByTestId("mic-enable")).toHaveCount(0);
    // The remote still works on such a page.
    await expect(page.getByTestId("nav-remote")).toBeEnabled();
    await shot(page, "20-insecure");
    await context.close();
  });

  test("in-app browser on an iPhone: go to Safari", async ({ browser }) => {
    const { context, page } = await openPhone(browser, "Sam", "&debug=inapp-ios");
    const card = page.getByTestId("mic-blocked");
    await expect(card).toHaveAttribute("data-blocker", "in-app");
    await expect(card).toContainText("Open this page in Safari");
    await expect(card).toContainText("Instagram’s built-in browser cannot use the microphone");
    await expect(card.getByTestId("copy-link")).toBeVisible();
    await shot(page, "21-inapp-ios");
    await context.close();
  });

  test("in-app browser on Android: go to Chrome", async ({ browser }) => {
    const { context, page } = await openPhone(browser, "Sam", "&debug=inapp-android");
    const card = page.getByTestId("mic-blocked");
    await expect(card).toContainText("Open this page in Chrome");
    await expect(card).toContainText("Facebook’s built-in browser cannot use the microphone");
    await expect(card.getByTestId("open-in-chrome")).toHaveAttribute("href", /^intent:\/\/127\.0\.0\.1:5174\/m\/\?t=dev.*package=com\.android\.chrome;end$/);
    await shot(page, "22-inapp-android");
    await context.close();
  });

  test("browser without microphone support", async ({ browser }) => {
    const { context, page } = await openPhone(browser, "Sam", "&debug=unsupported");
    await expect(page.getByTestId("mic-blocked")).toHaveAttribute("data-blocker", "unsupported");
    await shot(page, "23-unsupported");
    await context.close();
  });

  test("warnings that do not block: Chrome on iPhone, in-app browser with a microphone", async ({ browser }) => {
    const first = await openPhone(browser, "Sam", "&debug=ios-chrome");
    await expect(first.page.getByTestId("mic-advice")).toHaveAttribute("data-advice", "prefer-safari");
    await expect(first.page.getByTestId("mic-advice")).toContainText("works best in Safari");
    await expect(first.page.getByTestId("mic-enable")).toBeVisible();
    await shot(first.page, "24-ios-chrome-advice");
    await first.context.close();

    const second = await openPhone(browser, "Sam", "&debug=inapp-soft");
    await expect(second.page.getByTestId("mic-advice")).toHaveAttribute("data-advice", "in-app-may-fail");
    await expect(second.page.getByTestId("mic-advice")).toContainText("Instagram’s built-in browser");
    await shot(second.page, "25-inapp-advice");
    await second.context.close();
  });
});

test.describe("the microphone fails to start", () => {
  const cases: Array<{ flag: string; error: string; title: string; file: string; steps?: RegExp }> = [
    { flag: "mic-denied,ios-safari", error: "denied", title: "The microphone is blocked", file: "30-denied-ios-safari", steps: /Website Settings/ },
    { flag: "mic-denied,android-chrome", error: "denied", title: "The microphone is blocked", file: "31-denied-android-chrome", steps: /Permissions/ },
    { flag: "mic-denied,ios-chrome", error: "denied", title: "The microphone is blocked", file: "32-denied-ios-chrome", steps: /Settings app/ },
    { flag: "mic-missing", error: "missing", title: "No microphone found", file: "33-missing" },
    { flag: "mic-busy", error: "busy", title: "The microphone is busy", file: "34-busy" },
    { flag: "mic-error", error: "failed", title: "The microphone could not start", file: "35-failed" },
  ];

  for (const item of cases) {
    test(`${item.flag}`, async ({ browser }) => {
      const { context, page } = await openPhone(browser, "Sam", `&debug=${item.flag}`);
      await page.getByTestId("mic-enable").click();
      const card = page.getByTestId("mic-error");
      await expect(card).toHaveAttribute("data-error", item.error);
      await expect(card).toContainText(item.title);
      if (item.steps) await expect(page.getByTestId("permission-steps")).toContainText(item.steps);
      else await expect(page.getByTestId("permission-steps")).toHaveCount(0);
      await expect(page.getByTestId("mic-retry")).toBeVisible();
      await expectMic(page, "error");
      // Nothing was published and nothing is being captured.
      const state = await page.evaluate(() => {
        const karaoke = (window as unknown as { __karaoke: Karaoke }).__karaoke;
        return { sent: karaoke.session.sentLog.map((entry) => entry.type), track: karaoke.mic.captureTrack };
      });
      expect(state.sent.filter((type) => type === "mic.state" || type === "rtc.offer")).toEqual([]);
      expect(state.track).toBeNull();
      await shot(page, item.file);
      await context.close();
    });
  }

  test("a refused permission inside an in-app browser also says to switch browser", async ({ browser }) => {
    const { context, page } = await openPhone(browser, "Sam", "&debug=mic-denied,inapp-soft");
    await page.getByTestId("mic-enable").click();
    await expect(page.getByTestId("mic-error")).toContainText("open this page in Chrome");
    await expect(page.getByTestId("copy-link")).toBeVisible();
    await shot(page, "36-denied-inapp");
    await context.close();
  });

  test("permission prompt left unanswered, then cancelled", async ({ browser }) => {
    const { context, page } = await openPhone(browser, "Sam", "&debug=mic-prompt");
    await page.getByTestId("mic-enable").click();
    await expectMic(page, "requesting");
    await expect(page.getByTestId("mic-headline")).toHaveText("ALLOW");
    await expect(page.getByTestId("mic-caption")).toContainText("Allow the microphone when your phone asks");
    await shot(page, "37-permission-prompt");
    await page.getByTestId("mic-cancel").click();
    await expectMic(page, "off");
    await context.close();
  });

  test("room full (simulated)", async ({ browser, context }) => {
    await openHost(context);
    const phone = await openPhone(browser, "Sam", "&debug=room-full");
    await phone.page.getByTestId("mic-enable").click();
    await expectMic(phone.page, "room-full");
    await expect(phone.page.getByTestId("mic-room-full")).toContainText("All microphones are taken");
    await shot(phone.page, "38-room-full");
    await phone.context.close();
  });
});

test.describe("while the microphone is on", () => {
  test("off, live, muted, hold to sing", async ({ browser, context }) => {
    await openHost(context);
    const { context: phoneContext, page } = await openPhone(browser, "Sam");
    await expectMic(page, "off");
    await shot(page, "40-mic-off");
    await micOn(page);
    await expect.poll(async () => Number(await page.getByTestId("level-meter").getAttribute("data-lit")), { timeout: 10_000 }).toBeGreaterThan(0);
    await shot(page, "41-mic-live");
    await page.getByTestId("mic-mute").click();
    await expectMic(page, "muted");
    await shot(page, "42-mic-muted");
    await page.getByTestId("hold-switch").click();
    await expect(page.getByTestId("mic-hold")).toBeVisible();
    await shot(page, "43-mic-hold-to-sing");
    await phoneContext.close();
  });

  test("waiting for the karaoke screen", async ({ browser }) => {
    const { context, page } = await openPhone(browser, "Sam");
    await page.getByTestId("mic-enable").click();
    await expectMic(page, "waiting-host");
    await expect(page.getByTestId("mic-headline")).toHaveText("WAIT");
    await shot(page, "44-mic-waiting-for-screen");
    await context.close();
  });

  test("the phone ends the capture: tap to resume", async ({ browser, context }) => {
    await openHost(context);
    const phone = await openPhone(browser, "Sam", "&debug=track-ended");
    await phone.page.getByTestId("mic-enable").click();
    await expectMic(phone.page, "needs-resume");
    await expect(phone.page.getByTestId("mic-resume")).toHaveText("Tap to resume");
    await shot(phone.page, "45-tap-to-resume");
    await phone.page.getByTestId("mic-resume").click();
    await expectMic(phone.page, "live");
    await phone.context.close();
  });

  test("the phone pauses the capture", async ({ browser, context }) => {
    await openHost(context);
    const phone = await openPhone(browser, "Sam", "&debug=track-muted");
    await phone.page.getByTestId("mic-enable").click();
    await expectMic(phone.page, "interrupted");
    await expect(phone.page.getByTestId("mic-caption")).toContainText("paused the microphone");
    await expect(phone.page.getByTestId("mic-interrupted")).toContainText("comes back by itself");
    await shot(phone.page, "46-paused-by-phone");
    await phone.context.close();
  });

  test("the host stops reporting levels", async ({ browser, context }) => {
    await openHost(context);
    const phone = await openPhone(browser, "Sam", "&debug=level-stale");
    await micOn(phone.page);
    await expect(phone.page.getByTestId("level-stale")).toBeVisible({ timeout: 10_000 });
    await shot(phone.page, "47-level-stale");
    await phone.context.close();
  });

  test("no wake lock on this phone", async ({ browser, context }) => {
    await openHost(context);
    const phone = await openPhone(browser, "Sam", "&debug=no-wakelock");
    await micOn(phone.page);
    await expect(phone.page.getByTestId("wakelock-note")).toBeVisible();
    await shot(phone.page, "48-no-wakelock");
    await phone.context.close();
  });

  test("silenced from the karaoke screen", async ({ browser, context }) => {
    const host = await openHost(context);
    const phone = await openPhone(browser, "Sam", "&debug=host-muted");
    await micOn(phone.page);
    await expect(phone.page.getByTestId("host-muted")).toContainText("Silenced from the karaoke screen");
    await shot(phone.page, "49-silenced-by-screen");
    // The button asks the host to un-silence this phone.
    const id = await clientId(phone.page);
    await phone.page.getByTestId("host-unmute").click();
    await expect
      .poll(() => host.evaluate((phoneId) => window.host.received("mixer.command", phoneId).map((entry) => entry.payload), id))
      .toContainEqual({ path: `mics.${id}.muted`, value: false });
    await phone.context.close();
  });
});

/** How many `pitch.frames` messages the phone has sent so far. */
async function framesSent(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __karaoke: Karaoke }).__karaoke.session.sentLog.filter((entry) => entry.type === "pitch.frames").length);
}

test.describe("pitch and the score-only fallback", () => {
  test("score-only: the room cannot hear this phone, but it still scores", async ({ browser, context }) => {
    const host = await openHost(context);
    const { context: phoneContext, page } = await openPhone(browser, "Sam", "&debug=score-only");
    await hostPlays(host, DEMO_TRACK_2, 1);
    await page.getByTestId("mic-enable").click();
    // The answers are ignored: after the 12 s the first offer gets, it says score-only.
    await expectMic(page, "score-only", 25_000);
    await expect(page.getByTestId("mic-headline")).toHaveText("SCORES");
    await expect(page.getByTestId("score-only")).toContainText("The room cannot hear this phone");
    await expect(page.getByTestId("score-only")).toContainText("still measured on this phone and scored");
    await expect(page.getByTestId("score-only-retry")).toBeVisible();
    await expect.poll(async () => Number(await page.getByTestId("own-level-meter").getAttribute("data-lit")), { timeout: 10_000 }).toBeGreaterThan(0);
    await shot(page, "60-score-only");

    await page.getByTestId("mic-mute").click();
    await expectMic(page, "score-only-muted");
    await expect(page.getByTestId("mic-headline")).toHaveText("MUTED");
    await expect(page.getByTestId("mic-caption")).toContainText("nothing is heard or scored");
    await shot(page, "61-score-only-muted");
    await phoneContext.close();
  });

  test("score-only in a browser that cannot measure pitch says there are no scores either", async ({ browser, context }) => {
    const host = await openHost(context);
    const { context: phoneContext, page } = await openPhone(browser, "Sam", "&debug=score-only,no-pitch");
    await hostPlays(host, DEMO_TRACK_2, 1);
    await page.getByTestId("mic-enable").click();
    await expectMic(page, "score-only", 25_000);
    const card = page.getByTestId("score-only");
    await expect(card).toHaveAttribute("data-scoring", "no");
    await expect(card).toContainText("cannot measure your singing either");
    await expect(page.getByTestId("own-level-card")).toContainText("This browser cannot measure your singing");
    expect(await framesSent(page)).toBe(0);
    await shot(page, "62-score-only-no-pitch");
    await phoneContext.close();
  });

  test("a browser that wants a tap before it lets the page listen", async ({ browser, context }) => {
    const host = await openHost(context);
    const { context: phoneContext, page } = await openPhone(browser, "Sam", "&debug=pitch-blocked");
    await micOn(page);
    await hostPlays(host, DEMO_TRACK_2, 1);
    const card = page.getByTestId("pitch-blocked");
    await expect(card).toContainText("One more tap to keep score");
    expect(await framesSent(page)).toBe(0);
    await shot(page, "63-tap-to-start-scoring");
    await page.getByTestId("pitch-unlock").click();
    await expect(card).toHaveCount(0);
    await expect.poll(() => framesSent(page), { timeout: 10_000 }).toBeGreaterThan(2);
    await phoneContext.close();
  });

  test("a browser that needs the silent tie to the output looks no different", async ({ browser, context }) => {
    const host = await openHost(context);
    const { context: phoneContext, page } = await openPhone(browser, "Sam", "&debug=pitch-stall");
    await micOn(page);
    await hostPlays(host, DEMO_TRACK_2, 1);
    await expect.poll(() => framesSent(page), { timeout: 15_000 }).toBeGreaterThan(2);
    await expectMic(page, "live");
    await expect(page.getByTestId("pitch-blocked")).toHaveCount(0);
    await expect(page.getByTestId("score-only")).toHaveCount(0);
    await shot(page, "64-live-song-playing");
    await phoneContext.close();
  });
});

async function hostSend(host: Page, type: string, payload: Record<string, unknown>): Promise<void> {
  expect(await host.evaluate(([t, p]) => window.host.send(t as string, p as Record<string, unknown>, null), [type, payload] as const)).toBe(true);
}

test.describe("lyrics and scores", () => {
  test("lyrics while singing, with the score strip", async ({ browser, context }) => {
    const host = await openHost(context);
    const { context: phoneContext, page } = await openPhone(browser, "Sam");
    const id = await clientId(page);
    await micOn(page);
    await host.evaluate((trackId) => void window.host.publishPlayback({ trackId, status: "paused", positionSec: 8.6 }), DEMO_TRACK);
    await expect(page.getByTestId("lyric-word-now")).toHaveText("on");
    await shot(page, "70-lyrics-singing");
    await hostSend(host, "score.update", { trackId: DEMO_TRACK, clientId: id, lineId: "l2", linePct: 0.82, points: 820, total: 1750, streak: 3 });
    await expect(page.getByTestId("score-streak")).toHaveText("3 in a row");
    await shot(page, "71-score-strip");
    await phoneContext.close();
  });

  test("lyrics during an instrumental break", async ({ browser, context }) => {
    const host = await openHost(context);
    const { context: phoneContext, page } = await openPhone(browser, "Sam");
    await micOn(page);
    await host.evaluate((trackId) => void window.host.publishPlayback({ trackId, status: "paused", positionSec: 16.2 }), DEMO_TRACK);
    await expect(page.getByTestId("lyrics")).toHaveAttribute("data-phase", "break");
    await shot(page, "72-lyrics-break");
    await phoneContext.close();
  });

  test("a song without lyrics", async ({ browser, context }) => {
    const host = await openHost(context);
    const { context: phoneContext, page } = await openPhone(browser, "Sam");
    await micOn(page);
    await hostPlays(host, DEMO_TRACK_2, 1);
    await expect(page.getByTestId("song")).toHaveAttribute("data-lyrics", "none");
    await shot(page, "73-no-lyrics");
    await phoneContext.close();
  });

  test("the results card", async ({ browser, context }) => {
    const host = await openHost(context);
    const { context: phoneContext, page } = await openPhone(browser, "Sam");
    const id = await clientId(page);
    await micOn(page);
    await host.evaluate((trackId) => void window.host.publishPlayback({ trackId, status: "ended", positionSec: 32 }), DEMO_TRACK);
    await hostSend(host, "score.final", {
      trackId: DEMO_TRACK,
      results: [
        { clientId: "cli_zz000001", name: "Maximilian-Alexander", total: 12480, accuracyPct: 0.81, rank: 1 },
        { clientId: id, name: "Sam", total: 9930, accuracyPct: 0.66, rank: 2 },
        { clientId: "cli_zz000002", name: "Jo", total: 4210, accuracyPct: 0.32, rank: 3 },
      ],
    });
    await expect(page.getByTestId("results-mine")).toHaveText("You came 2nd with 9,930 points");
    await shot(page, "74-results");
    await phoneContext.close();
  });

  test("score-only with lyrics", async ({ browser, context }) => {
    const host = await openHost(context);
    const { context: phoneContext, page } = await openPhone(browser, "Sam", "&debug=score-only");
    await host.evaluate((trackId) => void window.host.publishPlayback({ trackId, status: "playing", positionSec: 4 }), DEMO_TRACK);
    await page.getByTestId("mic-enable").click();
    await expectMic(page, "score-only", 25_000);
    await host.evaluate(() => void window.host.publishPlayback({ status: "paused", positionSec: 11.2 }));
    await expect(page.getByTestId("lyric-line")).toHaveAttribute("data-line", "l3");
    await shot(page, "75-score-only-with-lyrics");
    await phoneContext.close();
  });

  test("lyrics above the card of a browser that cannot use a microphone", async ({ browser, context }) => {
    const host = await openHost(context);
    const { context: phoneContext, page } = await openPhone(browser, "Sam", "&debug=unsupported");
    await host.evaluate((trackId) => void window.host.publishPlayback({ trackId, status: "paused", positionSec: 4.7 }), DEMO_TRACK);
    await expect(page.getByTestId("lyric-word-now")).toHaveText("one");
    await expect(page.getByTestId("mic-blocked")).toBeVisible();
    await shot(page, "76-lyrics-no-microphone");
    await phoneContext.close();
  });
});

test.describe("the other tabs", () => {
  test("remote and songs with something playing", async ({ browser, context }) => {
    const host = await openHost(context);
    const { context: phoneContext, page } = await openPhone(browser, "Sam");
    await host.evaluate((trackId) => {
      window.host.queueAdd(trackId);
      window.host.publishPlayback({ trackId, status: "paused", positionSec: 12.2 });
    }, DEMO_TRACK);
    await micOn(page);
    await tab(page, "remote");
    await expect(page.getByTestId("now-title")).toHaveText("Demo song (synthetic)");
    await shot(page, "50-remote");
    await tab(page, "songs");
    await expect(page.getByTestId("queue-item")).toHaveCount(1);
    await shot(page, "51-songs");
    await tab(page, "mic");
    await page.getByTestId("me").click();
    await expect(page.getByTestId("rename-sheet")).toBeVisible();
    await shot(page, "52-rename");
    await phoneContext.close();
  });
});

test("every flag in the hook table is exercised by this file", async () => {
  const { DEBUG_FLAGS } = await import("../../src/lib/debug");
  const here = (await import("node:fs")).readFileSync(path.join(import.meta.dirname, "states.spec.ts"), "utf8");
  // A flag counts as used when it appears in a `debug=` query here, alone or in a comma list.
  const missing = Object.keys(DEBUG_FLAGS).filter((flag) => !new RegExp(`["=,]${flag}["\`,&]`).test(here));
  expect(Object.keys(DEBUG_FLAGS).length).toBeGreaterThan(20);
  expect(missing).toEqual([]);
});
