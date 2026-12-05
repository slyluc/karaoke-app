/** D4 — remote control: transport, mixer, queue, adding a song, panic. */
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import {
  DEMO_TRACK,
  DEMO_TRACK_2,
  DEMO_TRACK_TITLE,
  RawPhone,
  centred,
  clientId,
  expectMic,
  expectNoHorizontalScroll,
  hostReceived,
  micOn,
  openHost,
  openPhone,
  tab,
} from "./helpers";

interface Rig {
  host: Page;
  page: Page;
  phoneContext: BrowserContext;
  id: string;
}

async function rig(browser: Browser, context: BrowserContext, name: string): Promise<Rig> {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, name);
  return { host, page, phoneContext, id: await clientId(page) };
}

function commands(host: Page, type: string, phoneId: string) {
  return host.evaluate(([t, id]) => window.host.received(t, id).map((entry) => entry.payload as Record<string, unknown>), [type, phoneId]);
}

test("shows the playback and mixer state the host published, and follows changes", async ({ browser, context }) => {
  const { host, page, phoneContext } = await rig(browser, context, "Remote");
  await host.evaluate((trackId) => {
    window.host.publishPlayback({ trackId, status: "paused", positionSec: 12.2 });
    window.host.publishMixer({ stems: { instrumental: 0.8, lead: 0.1, backing: 0.6 }, micMonitor: true });
  }, DEMO_TRACK);

  await tab(page, "remote");
  await expect(page.getByTestId("now-title")).toHaveText(DEMO_TRACK_TITLE);
  await expect(page.getByTestId("playback-status")).toHaveText("Paused");
  await expect(page.getByTestId("seek-position")).toHaveText("0:12");
  await expect(page.getByTestId("seek-duration")).toHaveText("0:32");
  await expect(page.getByTestId("mix-stems-instrumental-value")).toHaveText("80%");
  await expect(page.getByTestId("mix-stems-lead-value")).toHaveText("10%");
  await expect(page.getByTestId("mix-stems-backing-value")).toHaveText("60%");
  await expect(page.getByTestId("mix-stems-instrumental")).toHaveAttribute("aria-valuenow", "0.8");
  await expect(page.getByTestId("switch-monitor")).toHaveAttribute("aria-checked", "true");
  await expectNoHorizontalScroll(page);

  // The host changes things itself: the phone follows.
  await host.evaluate(() => {
    window.host.publishMixer({ stems: { instrumental: 0.3, lead: 1, backing: 0 }, micMonitor: false });
  });
  await expect(page.getByTestId("mix-stems-instrumental-value")).toHaveText("30%");
  await expect(page.getByTestId("mix-stems-lead-value")).toHaveText("100%");
  await expect(page.getByTestId("mix-stems-backing-value")).toHaveText("0%");
  await expect(page.getByTestId("switch-monitor")).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("mixer")).toContainText("Microphones are silent in the speakers");

  // While playing, the position follows the server clock (livePosition), not just the last message.
  await host.evaluate(() => {
    window.host.publishPlayback({ status: "playing", positionSec: 5 });
  });
  await expect(page.getByTestId("playback-status")).toHaveText("Playing");
  await expect(page.getByTestId("seek-position")).toHaveText(/^0:0[56]$/);
  await expect(page.getByTestId("seek-position")).toHaveText("0:08", { timeout: 6000 });
  await phoneContext.close();
});

test("play, pause, restart and next arrive at the host, and the screen follows what the host does", async ({ browser, context }) => {
  const { host, page, phoneContext, id } = await rig(browser, context, "Transport");
  await host.evaluate((trackId) => {
    window.host.publishPlayback({ trackId, status: "paused", positionSec: 3 });
  }, DEMO_TRACK);
  await tab(page, "remote");

  const main = page.getByTestId("btn-playpause");
  await expect(main).toHaveAttribute("data-action", "play");
  await main.click();
  await expect(page.getByTestId("playback-status")).toHaveText("Playing");
  await expect(main).toHaveAttribute("data-action", "pause");
  await expect(main).toHaveAccessibleName("Pause");

  await main.click();
  await expect(page.getByTestId("playback-status")).toHaveText("Paused");

  await page.getByTestId("btn-restart").click();
  await expect(page.getByTestId("playback-status")).toHaveText("Playing");
  await expect(page.getByTestId("seek-position")).toHaveText(/0:0[0-2]/);

  // Nothing queued: "next" ends the song (the host decides what next means).
  await page.getByTestId("btn-next").click();
  await expect(page.getByTestId("playback-status")).toHaveText("Nothing playing");
  await expect(page.getByTestId("now-title")).toHaveText("No song yet");

  expect(await commands(host, "playback.command", id)).toEqual([
    { action: "play", positionSec: null },
    { action: "pause", positionSec: null },
    { action: "restart", positionSec: null },
    { action: "next", positionSec: null },
  ]);
  await phoneContext.close();
});

test("with a queue and nothing playing, the big button starts the first song", async ({ browser, context }) => {
  const { host, page, phoneContext, id } = await rig(browser, context, "Starter");
  await tab(page, "remote");
  await expect(page.getByTestId("btn-playpause")).toBeDisabled();
  await expect(page.getByTestId("now-playing")).toContainText("Add a song from the Songs tab");

  await host.evaluate((trackId) => window.host.queueAdd(trackId), DEMO_TRACK);
  await expect(page.getByTestId("btn-playpause")).toBeEnabled();
  await expect(page.getByTestId("btn-playpause")).toHaveAttribute("data-action", "next");
  await page.getByTestId("btn-playpause").click();
  await expect(page.getByTestId("now-title")).toHaveText(DEMO_TRACK_TITLE);
  await expect(page.getByTestId("playback-status")).toHaveText("Playing");
  expect(await commands(host, "playback.command", id)).toEqual([{ action: "next", positionSec: null }]);
  // The host took it out of the queue.
  await expect.poll(() => host.evaluate(() => window.host.queue().length)).toBe(0);
  await phoneContext.close();
});

test("the seek bar sends a seek on release", async ({ browser, context }) => {
  const { host, page, phoneContext, id } = await rig(browser, context, "Seeker");
  await host.evaluate((trackId) => {
    window.host.publishPlayback({ trackId, status: "paused", positionSec: 0 });
  }, DEMO_TRACK);
  await tab(page, "remote");
  await expect(page.getByTestId("seek-duration")).toHaveText("0:32");

  const seek = page.getByTestId("seek");
  const box = await centred(seek);
  // A tap in the middle of the bar.
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect.poll(async () => (await commands(host, "playback.command", id)).length).toBe(1);
  const [tap] = await commands(host, "playback.command", id);
  expect(tap.action).toBe("seek");
  expect(tap.positionSec as number).toBeGreaterThan(15);
  expect(tap.positionSec as number).toBeLessThan(17);
  await expect(page.getByTestId("seek-position")).toHaveText("0:16");

  // A drag sends one seek, when the finger lifts — not a stream of them.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  for (let step = 1; step <= 10; step++) {
    await page.mouse.move(box.x + box.width / 2 + (step * box.width) / 40, box.y + box.height / 2);
  }
  expect(await commands(host, "playback.command", id)).toHaveLength(1);
  await page.mouse.up();
  await expect.poll(async () => (await commands(host, "playback.command", id)).length).toBe(2);
  const drag = (await commands(host, "playback.command", id))[1];
  expect(drag.action).toBe("seek");
  expect(drag.positionSec as number).toBeGreaterThan(22);
  expect(drag.positionSec as number).toBeLessThan(27);

  // The keyboard works too (and screen readers get the same slider).
  await seek.focus();
  await page.keyboard.press("Home");
  await expect.poll(async () => (await commands(host, "playback.command", id)).at(-1)).toEqual({ action: "seek", positionSec: 0 });
  await phoneContext.close();
});

test("dragging a mixer slider sends at a sensible rate and ends exactly where the finger stopped", async ({ browser, context }) => {
  const { host, page, phoneContext, id } = await rig(browser, context, "Mixer");
  await tab(page, "remote");
  const slider = page.getByTestId("mix-stems-backing");
  const box = await centred(slider);
  const y = box.y + box.height / 2;

  // About 0.9 s of dragging from the right end to roughly a quarter: 60 pointer moves.
  await page.mouse.move(box.x + box.width - 14, y);
  await page.mouse.down();
  const started = Date.now();
  for (let step = 1; step <= 60; step++) {
    await page.mouse.move(box.x + box.width - 14 - (step * box.width * 0.7) / 60, y);
    await page.waitForTimeout(15);
  }
  const dragMs = Date.now() - started;
  await page.mouse.up();

  const shown = await page.getByTestId("mix-stems-backing-value").textContent();
  const finalValue = Number(shown?.replace("%", "")) / 100;
  await expect.poll(async () => (await commands(host, "mixer.command", id)).at(-1)?.value).toBe(finalValue);

  const sent = await hostReceived<{ path: string; value: number }>(host, "mixer.command", id);
  expect(sent.every((entry) => entry.payload.path === "stems.backing")).toBe(true);
  // 60 moves, but at most one message per 80 ms (plus the first and the final one).
  const ceiling = Math.ceil(dragMs / 80) + 2;
  console.log(`[measurement] slider drag of ${dragMs} ms with 60 pointer moves sent ${sent.length} mixer.command messages (ceiling ${ceiling})`);
  expect(sent.length).toBeGreaterThanOrEqual(4);
  expect(sent.length).toBeLessThanOrEqual(ceiling);
  // Values went steadily down: nothing arrived out of order.
  const values = sent.map((entry) => entry.payload.value);
  expect([...values].sort((a, b) => b - a)).toEqual(values);

  // The host applied it and published it; the phone keeps showing the host's value.
  expect(await host.evaluate(() => window.host.mixer().stems.backing)).toBe(finalValue);
  await page.waitForTimeout(1300);
  await expect(page.getByTestId("mix-stems-backing-value")).toHaveText(shown ?? "");
  await phoneContext.close();
});

test("the host is the authority: when it publishes something else, the slider follows the host", async ({ browser, context }) => {
  const { host, page, phoneContext, id } = await rig(browser, context, "Follower");
  await tab(page, "remote");
  const lead = page.getByTestId("mix-stems-lead");
  await lead.focus();
  await page.keyboard.press("End");
  await expect.poll(async () => (await commands(host, "mixer.command", id)).at(-1)).toEqual({ path: "stems.lead", value: 1 });
  await expect(page.getByTestId("mix-stems-lead-value")).toHaveText("100%");

  // The host decides on 40% instead (say, another singer moved it).
  await host.evaluate(() => {
    window.host.publishMixer({ stems: { ...window.host.mixer().stems, lead: 0.4 } });
  });
  await expect(page.getByTestId("mix-stems-lead-value")).toHaveText("40%", { timeout: 5000 });
  await phoneContext.close();
});

test("the hear-our-voices switch and this phone's own microphone level", async ({ browser, context }) => {
  const { host, page, phoneContext, id } = await rig(browser, context, "Voices");
  await tab(page, "remote");

  const monitor = page.getByTestId("switch-monitor");
  await expect(monitor).toHaveAttribute("aria-checked", "true");
  await monitor.click();
  await expect.poll(() => commands(host, "mixer.command", id)).toEqual([{ path: "micMonitor", value: false }]);
  await expect(monitor).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("mixer")).toContainText("Microphones are silent in the speakers");
  expect(await host.evaluate(() => window.host.mixer().micMonitor)).toBe(false);

  const mine = page.getByTestId("mix-mygain");
  await mine.focus();
  await page.keyboard.press("End");
  await expect.poll(async () => (await commands(host, "mixer.command", id)).at(-1)).toEqual({ path: `mics.${id}.gain`, value: 2 });
  await expect(page.getByTestId("mix-mygain-value")).toHaveText("200%");
  await page.keyboard.press("Home");
  await expect.poll(async () => (await commands(host, "mixer.command", id)).at(-1)).toEqual({ path: `mics.${id}.gain`, value: 0 });
  // The hub accepted every path (a wrong one would have come back as a validation error toast).
  await expect(page.getByTestId("toast")).toHaveCount(0);
  await phoneContext.close();
});

test("queue: add from the library, reorder, remove", async ({ browser, context }) => {
  const { host, page, phoneContext } = await rig(browser, context, "Queuer");
  const other = await RawPhone.join("Zed");
  try {
    await tab(page, "songs");
    await expect(page.getByTestId("queue-empty")).toBeVisible();
    const track = (trackId: string) => page.locator(`[data-testid="track"][data-track="${trackId}"]`);
    await expect(track(DEMO_TRACK)).toContainText(DEMO_TRACK_TITLE);
    await expect(track(DEMO_TRACK)).toContainText("0:32");
    await expect(track(DEMO_TRACK_2)).toContainText("no lyrics");

    await track(DEMO_TRACK).getByTestId("track-add").click();
    const items = page.getByTestId("queue-item");
    await expect(items).toHaveCount(1);
    await expect(items.first()).toContainText(DEMO_TRACK_TITLE);
    await expect(items.first()).toContainText("added by you");
    await expect(track(DEMO_TRACK)).toContainText("in the queue");

    // Someone else adds a song: it shows who.
    other.send("queue.command", { action: "add", trackId: DEMO_TRACK_2, queueId: null, toIndex: null });
    await expect(items).toHaveCount(2);
    await expect(items.nth(1)).toContainText("added by Zed");
    const order = () => items.evaluateAll((elements) => elements.map((element) => element.getAttribute("data-track")));
    expect(await order()).toEqual([DEMO_TRACK, DEMO_TRACK_2]);
    await expect(page.getByTestId("nav-songs")).toContainText("2");
    await expectNoHorizontalScroll(page);

    // Reorder: first one down, then back up.
    await expect(items.first().getByTestId("queue-up")).toBeDisabled();
    await items.first().getByTestId("queue-down").click();
    await expect.poll(order).toEqual([DEMO_TRACK_2, DEMO_TRACK]);
    await items.nth(1).getByTestId("queue-up").click();
    await expect.poll(order).toEqual([DEMO_TRACK, DEMO_TRACK_2]);
    await expect.poll(() => host.evaluate(() => window.host.queue().map((item) => item.trackId))).toEqual([DEMO_TRACK, DEMO_TRACK_2]);

    // Remove.
    await items.first().getByTestId("queue-remove").click();
    await expect.poll(order).toEqual([DEMO_TRACK_2]);
    await items.first().getByTestId("queue-remove").click();
    await expect(page.getByTestId("queue-empty")).toBeVisible();
    await phoneContext.close();
  } finally {
    await other.close();
  }
});

test("add a song by pasting a YouTube link, with progress, and queue it when it is ready", async ({ browser, context }) => {
  const { page, phoneContext } = await rig(browser, context, "Adder");
  await tab(page, "songs");
  await expect(page.locator(`[data-testid="track"][data-track="${DEMO_TRACK}"]`)).toBeVisible();
  const tracksBefore = await page.getByTestId("track").count();

  // Obvious mistakes are caught before anything is sent.
  await page.getByTestId("link-submit").click();
  await expect(page.getByTestId("link-problem")).toContainText("Paste a YouTube link first");
  await page.getByTestId("link-input").fill("https://vimeo.com/123456");
  await page.getByTestId("link-submit").click();
  await expect(page.getByTestId("link-problem")).toContainText("Only YouTube links work here");
  await expect(page.getByTestId("job")).toHaveCount(0);

  await page.getByTestId("link-input").fill("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  await page.getByTestId("link-submit").click();
  const job = page.getByTestId("job");
  await expect(job).toHaveCount(1);
  await expect(page.getByTestId("link-input")).toHaveValue("");
  await expect(page.getByTestId("link-problem")).toHaveCount(0);

  // Progress in plain words, stage by stage.
  await expect(job).toHaveAttribute("data-status", "running");
  await expect(job.getByTestId("job-stage")).toContainText(/Downloading the song · \d+%/);
  await expect(job.getByRole("progressbar")).toBeVisible();
  await expect(job.getByTestId("job-stage")).toContainText("Timing the lyrics", { timeout: 20_000 });
  await expectNoHorizontalScroll(page);

  await expect(job).toHaveAttribute("data-status", "completed", { timeout: 30_000 });
  await expect(job.getByTestId("job-stage")).toHaveText("Ready to sing");
  // The library refreshed by itself (tracks.changed).
  await expect(page.getByTestId("track")).toHaveCount(tracksBefore + 1);
  await expect(job).toContainText("Demo song (fake pipeline)");

  await job.getByTestId("track-add").click();
  await expect(page.getByTestId("queue-item")).toHaveCount(1);
  await expect(page.getByTestId("queue-item")).toContainText("Demo song (fake pipeline)");

  await job.getByTestId("job-dismiss").click();
  await expect(page.getByTestId("job")).toHaveCount(0);
  await phoneContext.close();
});

test("a song that cannot be processed says why; a retryable failure can be tried again", async ({ browser, context }) => {
  const { page, phoneContext } = await rig(browser, context, "Failer");
  await tab(page, "songs");

  await page.getByTestId("link-input").fill("https://www.youtube.com/watch?v=fail-download");
  await page.getByTestId("link-submit").click();
  const first = page.getByTestId("job").first();
  await expect(first).toHaveAttribute("data-status", "failed", { timeout: 20_000 });
  await expect(first.getByTestId("job-stage")).toHaveText("That video is not available");
  await expect(first.getByTestId("job-error")).toHaveText("This video is not available.");
  await expect(first.getByTestId("job-retry")).toHaveCount(0); // not retryable
  await first.getByTestId("job-dismiss").click();
  await expect(page.getByTestId("job")).toHaveCount(0);

  await page.getByTestId("link-input").fill("https://www.youtube.com/watch?v=fail-oom");
  await page.getByTestId("link-submit").click();
  const second = page.getByTestId("job").first();
  await expect(second).toHaveAttribute("data-status", "failed", { timeout: 30_000 });
  await expect(second.getByTestId("job-stage")).toHaveText("The karaoke computer could not process it");
  const failedId = await second.getAttribute("data-job");
  await second.getByTestId("job-retry").click();
  // A new job takes its place and runs.
  await expect.poll(async () => page.getByTestId("job").first().getAttribute("data-job")).not.toBe(failedId);
  await expect(page.getByTestId("job")).toHaveCount(1);
  await expect(page.getByTestId("job").first()).toHaveAttribute("data-status", /queued|running/);
  await expect(page.getByTestId("job").first()).toHaveAttribute("data-status", "failed", { timeout: 30_000 });
  await phoneContext.close();
});

test("panic silences every microphone; a silenced phone says so and can undo it", async ({ browser, context }) => {
  const { host, page, phoneContext, id } = await rig(browser, context, "Panic");
  await micOn(page);

  // Reachable from the microphone tab as well as the remote.
  await expect(page.getByTestId("panic")).toBeVisible();
  await tab(page, "remote");
  await page.getByTestId("panic").click();
  await expect.poll(() => commands(host, "mic.panic", id)).toEqual([{}]);
  await expect(page.getByTestId("toast")).toContainText("All microphones silenced");
  expect(await host.evaluate((phoneId) => window.host.mixer().mics[phoneId]?.muted, id)).toBe(true);

  // The mini bar keeps the microphone state in view on the other tabs.
  await expect(page.getByTestId("minimic")).toContainText("LIVE");

  await tab(page, "mic");
  const notice = page.getByTestId("host-muted");
  await expect(notice).toContainText("Silenced from the karaoke screen");
  await notice.getByTestId("host-unmute").click();
  await expect.poll(async () => (await commands(host, "mixer.command", id)).at(-1)).toEqual({ path: `mics.${id}.muted`, value: false });
  await expect(notice).toBeHidden();
  await phoneContext.close();
});

test("the mini microphone bar mutes from any tab", async ({ browser, context }) => {
  const { host, page, phoneContext, id } = await rig(browser, context, "Mini");
  await micOn(page);
  await tab(page, "songs");
  const bar = page.getByTestId("minimic");
  await expect(bar).toHaveAttribute("data-mic", "live");
  await page.getByTestId("minimic-mute").click();
  await expect(bar).toHaveAttribute("data-mic", "muted");
  await expect(bar).toContainText("MUTED");
  await expect.poll(async () => (await hostReceived<{ muted: boolean }>(host, "mic.state", id)).at(-1)?.payload.muted).toBe(true);
  await expectNoHorizontalScroll(page);
  // Tapping the state goes back to the microphone.
  await bar.getByRole("button").first().click();
  await expectMic(page, "muted");
  await phoneContext.close();
});

test("without the karaoke screen the remote is switched off, not silently broken", async ({ browser }) => {
  const { context, page } = await openPhone(browser, "Lonely");
  await expect(page.getByTestId("banner-no-host")).toBeVisible();
  await tab(page, "remote");
  await expect(page.getByTestId("panic")).toBeDisabled();
  await expect(page.getByTestId("btn-playpause")).toBeDisabled();
  await expect(page.getByTestId("btn-restart")).toBeDisabled();
  await expect(page.getByTestId("seek")).toHaveAttribute("aria-disabled", "true");
  const instrumental = page.getByTestId("mix-stems-instrumental");
  if ((await instrumental.count()) > 0) await expect(instrumental).toHaveAttribute("aria-disabled", "true");
  // The queue belongs to the server, so songs can still be lined up.
  await tab(page, "songs");
  await expect(page.locator(`[data-testid="track"][data-track="${DEMO_TRACK}"]`).getByTestId("track-add")).toBeEnabled();
  await context.close();
});
