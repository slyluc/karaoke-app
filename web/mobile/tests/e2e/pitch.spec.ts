/**
 * Pitch detection end to end: the phone measures its own capture and sends `pitch.frames`
 * to the host through the hub. Chrome's fake microphone plays a 20 ms beep of 400 Hz twice
 * a second, which is enough to check values, timing and when frames flow at all.
 * (`pitch-accuracy.spec.ts` feeds it sung notes from a file instead.)
 */
import { expect, test, type Page } from "@playwright/test";
import { DEMO_TRACK, centred, clientId, expectMic, expectNoHorizontalScroll, hostPlays, hostReceived, micOn, openHost, openPhone, pitchFrames, recorded, type Karaoke } from "./helpers";

const BEEP_HZ = 400;

async function frameCount(host: Page, id: string): Promise<number> {
  return (await pitchFrames(host, id)).length;
}

/** Wait until no new frames have arrived for `quietMs`, then return how many there are. */
async function settledCount(host: Page, id: string, quietMs = 700): Promise<number> {
  let last = -1;
  for (;;) {
    const now = await frameCount(host, id);
    if (now === last) return now;
    last = now;
    await host.waitForTimeout(quietMs);
  }
}

async function engine(page: Page): Promise<{ state: string; context: string | null; sent: number; contexts: number }> {
  return page.evaluate(() => {
    const karaoke = (window as unknown as { __karaoke: Karaoke }).__karaoke;
    return { state: karaoke.pitch.state.get(), context: karaoke.pitch.context?.state ?? null, sent: karaoke.pitchSender.counters.sent, contexts: karaoke.pitch.counters.contexts };
  });
}

test("pitch.frames reach the host with plausible values and timestamps", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Nora");
  const id = await clientId(page);
  await hostPlays(host, DEMO_TRACK, 2);
  await micOn(page);

  await expect.poll(() => frameCount(host, id), { timeout: 15_000 }).toBeGreaterThanOrEqual(22);
  const messages = (await pitchFrames(host, id)).slice(2); // the first two can be delayed by the page starting up

  // Shape: the contract's payload, ten contiguous 20 ms frames per message.
  for (const message of messages) {
    expect(Object.keys(message.payload).sort()).toEqual(["f0", "hopMs", "rms", "startServerMs"]);
    expect(message.payload.hopMs).toBe(20);
    expect(message.payload.f0.length).toBe(10);
    expect(message.payload.rms.length).toBe(10);
    for (const value of message.payload.rms) expect(value).toBeGreaterThanOrEqual(0);
  }

  // About five messages a second, each starting where the last one ended.
  const starts = messages.map((message) => message.payload.startServerMs);
  const gaps = starts.slice(1).map((start, index) => start - starts[index]);
  for (const gap of gaps) expect(Math.abs(gap - 200)).toBeLessThan(15);
  const perSecond = ((messages.length - 1) * 1000) / (messages[messages.length - 1].at - messages[0].at);
  expect(perSecond).toBeGreaterThan(4);
  expect(perSecond).toBeLessThan(6);

  // Timestamps are server time, a little in the past: 200 ms of frames, plus buffering and the trip.
  const ages = messages.map((message) => message.ts - message.payload.startServerMs);
  for (const age of ages) {
    expect(age).toBeGreaterThan(200);
    expect(age).toBeLessThan(450);
  }

  // Values: silence between the beeps, and the beep itself at 400 Hz.
  const frames = messages.flatMap((message) => message.payload.f0.map((f0, index) => ({ f0, rms: message.payload.rms[index], at: message.payload.startServerMs + index * 20 })));
  const voiced = frames.filter((frame) => frame.f0 > 0);
  expect(voiced.length).toBeGreaterThanOrEqual(6);
  for (const frame of voiced) {
    expect(Math.abs(1200 * Math.log2(frame.f0 / BEEP_HZ))).toBeLessThan(25);
    expect(frame.rms).toBeGreaterThan(0.01);
  }
  const silent = frames.filter((frame) => frame.rms === 0);
  expect(silent.length).toBeGreaterThan(frames.length / 2);
  for (const frame of silent) expect(frame.f0).toBe(0);

  // The beeps are 500 ms apart: so are the times the phone gives them.
  const beeps: number[] = [];
  for (const frame of voiced) if (beeps.length === 0 || frame.at - beeps[beeps.length - 1] > 250) beeps.push(frame.at);
  const beepGaps = beeps.slice(1).map((at, index) => at - beeps[index]);
  expect(beepGaps.length).toBeGreaterThanOrEqual(3);
  for (const gap of beepGaps) expect(Math.abs(gap - 500)).toBeLessThanOrEqual(25);

  const sample = messages.find((message) => message.payload.f0.some((value) => value > 0));
  console.log(`[measurement] pitch.frames per second at the host: ${perSecond.toFixed(2)}; age of the first frame on arrival: ${Math.min(...ages).toFixed(0)}–${Math.max(...ages).toFixed(0)} ms`);
  console.log(`[measurement] a message with the fake microphone's 400 Hz beep in it: f0 ${JSON.stringify(sample?.payload.f0)} rms ${JSON.stringify(sample?.payload.rms)}`);
  console.log(`[measurement] times between beeps as stamped by the phone (true value 500 ms): ${beepGaps.map((gap) => gap.toFixed(0)).join(", ")}`);

  // Still exactly one capture: detection listens to the stream the microphone already had.
  expect((await recorded(page)).filter((call) => call.what === "getUserMedia").length).toBe(1);
  await phoneContext.close();
});

test("no frames while paused, muted, or with no song; nothing runs while idle", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Idle");
  const id = await clientId(page);

  // Microphone on, nothing playing: the audio context exists but sleeps, and nothing is sent.
  await micOn(page);
  await page.waitForTimeout(1500);
  expect(await frameCount(host, id)).toBe(0);
  expect(await engine(page)).toMatchObject({ state: "idle", context: "suspended", sent: 0, contexts: 1 });

  // A song plays: frames flow.
  await hostPlays(host, DEMO_TRACK, 0);
  await expect.poll(() => frameCount(host, id), { timeout: 10_000 }).toBeGreaterThan(3);
  expect(await engine(page)).toMatchObject({ state: "running", context: "running" });

  // Paused: none, and the context sleeps again.
  await host.evaluate(() => void window.host.publishPlayback({ status: "paused" }));
  const atPause = await settledCount(host, id);
  await page.waitForTimeout(1500);
  expect(await frameCount(host, id)).toBe(atPause);
  expect(await engine(page)).toMatchObject({ state: "idle", context: "suspended" });

  // Playing again, then muted on the phone: none.
  await host.evaluate(() => void window.host.publishPlayback({ status: "playing" }));
  await expect.poll(() => frameCount(host, id), { timeout: 10_000 }).toBeGreaterThan(atPause + 2);
  await page.getByTestId("mic-mute").click();
  await expectMic(page, "muted");
  const atMute = await settledCount(host, id);
  await page.waitForTimeout(1500);
  expect(await frameCount(host, id)).toBe(atMute);
  expect(await engine(page)).toMatchObject({ state: "idle", context: "suspended" });

  // Unmuted: they come back, numbered and timed as a new stretch.
  await page.getByTestId("mic-mute").click();
  await expect.poll(() => frameCount(host, id), { timeout: 10_000 }).toBeGreaterThan(atMute + 2);
  const messages = await pitchFrames(host, id);
  const gapOverMute = messages[atMute].payload.startServerMs - messages[atMute - 1].payload.startServerMs;
  expect(gapOverMute).toBeGreaterThan(1500);

  // Hold to sing: frames only while the button is held.
  await page.getByTestId("hold-switch").click();
  const atHold = await settledCount(host, id);
  await page.waitForTimeout(1200);
  expect(await frameCount(host, id)).toBe(atHold);
  const box = await centred(page.getByTestId("mic-hold"));
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect.poll(() => frameCount(host, id), { timeout: 10_000 }).toBeGreaterThan(atHold + 2);
  await page.mouse.up();
  const atRelease = await settledCount(host, id);
  await page.waitForTimeout(1200);
  expect(await frameCount(host, id)).toBe(atRelease);
  await page.getByTestId("hold-switch").click(); // leaves the microphone muted
  await page.getByTestId("mic-mute").click();
  await expect.poll(() => frameCount(host, id), { timeout: 10_000 }).toBeGreaterThan(atRelease + 2);

  // The song ends: none.
  await host.evaluate(() => void window.host.publishPlayback({ status: "ended" }));
  const atEnd = await settledCount(host, id);
  await page.waitForTimeout(1200);
  expect(await frameCount(host, id)).toBe(atEnd);

  // Microphone off: the context is closed, not just asleep.
  await host.evaluate(() => void window.host.publishPlayback({ status: "playing" }));
  await expect.poll(() => frameCount(host, id), { timeout: 10_000 }).toBeGreaterThan(atEnd + 2);
  await page.getByTestId("mic-disable").click();
  await expectMic(page, "off");
  const atOff = await settledCount(host, id);
  await page.waitForTimeout(1200);
  expect(await frameCount(host, id)).toBe(atOff);
  expect(await engine(page)).toMatchObject({ state: "off", context: null });
  await phoneContext.close();
});

test("a host that never answers leads to score-only, with frames still flowing; audio comes back when it can", async ({ browser, context }) => {
  test.setTimeout(120_000);
  const host = await openHost(context, "?reset=1&answer=0");
  const { context: phoneContext, page } = await openPhone(browser, "Solo");
  const id = await clientId(page);
  await hostPlays(host, DEMO_TRACK, 0);

  const started = Date.now();
  await page.getByTestId("mic-enable").click();
  await expectMic(page, "connecting");
  // Scores do not wait for the audio connection: frames flow while it is still trying.
  await expect.poll(() => frameCount(host, id), { timeout: 10_000 }).toBeGreaterThan(3);

  // The first offer times out (12 s): score-only, said plainly.
  await expectMic(page, "score-only", 20_000);
  const elapsed = Date.now() - started;
  console.log(`[measurement] score-only ${elapsed} ms after turning the microphone on with a host that never answers`);
  await expect(page.getByTestId("mic-headline")).toHaveText("SCORES");
  await expect(page.getByTestId("mic-caption")).toContainText("The room cannot hear this phone, but you still score");
  const card = page.getByTestId("score-only");
  await expect(card).toHaveAttribute("data-scoring", "yes");
  await expect(card).toContainText("The room cannot hear this phone");
  await expect(card).toContainText("still measured on this phone and scored");
  await expect(page.getByTestId("mic-mute")).toBeVisible();
  await expectNoHorizontalScroll(page);

  // The hub and the host know: mic.state score_only, and the room lists this phone that way.
  await expect
    .poll(async () => (await hostReceived<{ status: string }>(host, "mic.state", id)).map((message) => message.payload.status))
    .toEqual(["connecting", "score_only"]);
  await expect
    .poll(async () => {
      const rooms = await hostReceived<{ phones: Array<{ clientId: string; mic: string }> }>(host, "room.state");
      return rooms[rooms.length - 1]?.payload.phones.find((phone) => phone.clientId === id)?.mic;
    })
    .toBe("score_only");
  await expect(page.locator(`[data-testid="singer"][data-mic="score_only"]`)).toContainText("Scores only");

  // Frames keep flowing, and the phone shows what it measures itself.
  const before = await frameCount(host, id);
  await expect.poll(() => frameCount(host, id), { timeout: 10_000 }).toBeGreaterThan(before + 5);
  await expect.poll(async () => Number(await page.getByTestId("own-level-meter").getAttribute("data-lit")), { timeout: 10_000 }).toBeGreaterThan(0);

  // Muting stops the scoring too, and says so.
  await page.getByTestId("mic-mute").click();
  await expectMic(page, "score-only-muted");
  await expect(page.getByTestId("mic-caption")).toContainText("nothing is heard or scored");
  const atMute = await settledCount(host, id);
  await page.waitForTimeout(1200);
  expect(await frameCount(host, id)).toBe(atMute);
  await page.getByTestId("mic-mute").click();
  await expectMic(page, "score-only");

  // It keeps offering in the background, each time with the next connId.
  await expect
    .poll(async () => (await hostReceived<{ connId: number }>(host, "rtc.offer", id)).map((message) => message.payload.connId).length, { timeout: 20_000 })
    .toBeGreaterThanOrEqual(2);

  // The host starts answering: the next attempt gets through and the phone is live again.
  await host.evaluate(() => {
    window.host.options.answer = true;
  });
  await page.getByTestId("score-only-retry").click();
  await expectMic(page, "live", 45_000);
  await expect(page.getByTestId("score-only")).toHaveCount(0);
  await expect
    .poll(async () => (await hostReceived<{ status: string }>(host, "mic.state", id)).map((message) => message.payload.status).pop())
    .toBe("live");
  const offers = (await hostReceived<{ connId: number }>(host, "rtc.offer", id)).map((message) => message.payload.connId);
  expect(offers).toEqual([...offers].sort((a, b) => a - b));
  expect(new Set(offers).size).toBe(offers.length);
  // Still one capture, and frames never stopped for the switch.
  expect((await recorded(page)).filter((call) => call.what === "getUserMedia").length).toBe(1);
  const afterLive = await frameCount(host, id);
  await expect.poll(() => frameCount(host, id), { timeout: 10_000 }).toBeGreaterThan(afterLive + 3);
  await phoneContext.close();
});

test("an audio connection that drops and cannot be restored becomes score-only", async ({ browser, context }) => {
  test.setTimeout(120_000);
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Drop");
  const id = await clientId(page);
  await hostPlays(host, DEMO_TRACK, 0);
  await micOn(page);
  await expect.poll(() => frameCount(host, id), { timeout: 10_000 }).toBeGreaterThan(3);

  // The host loses its end and stops answering anything: the restart ladder runs out.
  await host.evaluate((phoneId) => {
    window.host.options.answer = false;
    window.host.killPc(phoneId);
  }, id);
  await expectMic(page, "reconnecting", 30_000);
  await expectMic(page, "score-only", 45_000);
  const statuses = (await hostReceived<{ status: string }>(host, "mic.state", id)).map((message) => message.payload.status);
  expect(statuses).toEqual(["connecting", "live", "connecting", "score_only"]);
  const hangups = (await hostReceived<{ connId: number; reason: string }>(host, "rtc.hangup", id)).map((message) => message.payload);
  expect(hangups).toContainEqual({ connId: 1, reason: "ice_failed" });
  // Frames went on through all of it.
  const during = await frameCount(host, id);
  await expect.poll(() => frameCount(host, id), { timeout: 10_000 }).toBeGreaterThan(during + 3);
  await phoneContext.close();
});

test("microphone settings are reported as the browser gives them, null when it gives none", async ({ browser, context }) => {
  const host = await openHost(context);
  // A browser that reports only echo cancellation (as Safari is expected to).
  const { context: phoneContext, page } = await openPhone(browser, "Honest", "", async (target) => {
    await target.addInitScript(() => {
      const original = MediaStreamTrack.prototype.getSettings;
      MediaStreamTrack.prototype.getSettings = function (this: MediaStreamTrack) {
        const { noiseSuppression: _n, autoGainControl: _a, ...rest } = original.call(this) as MediaTrackSettings & Record<string, unknown>;
        return rest;
      };
    });
  });
  const id = await clientId(page);
  await micOn(page);
  const states = await hostReceived<{ status: string; constraints: Record<string, boolean | null> | null }>(host, "mic.state", id);
  expect(states[states.length - 1].payload).toEqual({
    status: "live",
    muted: false,
    constraints: { echoCancellation: false, noiseSuppression: null, autoGainControl: null },
  });
  await expect(page.getByTestId("constraint-echoCancellation")).toContainText("off");
  await expect(page.getByTestId("constraint-noiseSuppression")).toContainText("not reported");
  await expect(page.getByTestId("constraint-autoGainControl")).toContainText("not reported");
  await phoneContext.close();
});
