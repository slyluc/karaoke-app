/** D2 and D5 — recovery: new hosts, hangups, ICE restarts, network drops, interrupted captures. */
import { expect, test, type Page } from "@playwright/test";
import { clientId, expectMic, hostReceived, micOn, openHost, openPhone, openPhoneWithNetwork, recorded, type Karaoke } from "./helpers";

interface OfferPayload {
  connId: number;
  sdp: string;
  iceRestart: boolean;
}

type Kwin = { __karaoke: Karaoke };

async function offersFrom(host: Page, phoneId: string) {
  return (await hostReceived<OfferPayload>(host, "rtc.offer", phoneId)).map((entry) => ({
    connId: entry.payload.connId,
    iceRestart: entry.payload.iceRestart,
    at: entry.at,
  }));
}

async function captureCalls(page: Page): Promise<number> {
  return (await recorded(page)).filter((call) => call.what === "getUserMedia").length;
}

async function peerConnections(page: Page): Promise<number> {
  return (await recorded(page)).filter((call) => call.what === "RTCPeerConnection").length;
}

function hostPeak(host: Page, phoneId: string, ms: number): Promise<number> {
  return host.evaluate(([id, window_]) => window.host.peakOver(id as string, window_ as number), [phoneId, ms]);
}

test("a new host page (hostEpoch change) gets a fresh offer with the next connId", async ({ browser, context }) => {
  const firstHost = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Epoch");
  await micOn(page);
  const id = await clientId(page);
  const epochBefore = await page.evaluate(() => (window as unknown as Kwin).__karaoke.mic.state.get().hostEpoch as number);

  // A second host page takes over: the hub replaces the first one and bumps the epoch.
  const secondHost = await openHost(context);
  await expect.poll(() => firstHost.evaluate(() => window.host.fatalCode)).toBe("HOST_REPLACED");

  await expect.poll(async () => (await offersFrom(secondHost, id)).map((offer) => offer.connId)).toEqual([2]);
  await expectMic(page, "live");
  const epochAfter = await page.evaluate(() => (window as unknown as Kwin).__karaoke.mic.state.get().hostEpoch as number);
  expect(epochAfter).toBe(epochBefore + 1);

  // One offer for the change, not two; the same capture throughout.
  await page.waitForTimeout(1000);
  expect((await offersFrom(secondHost, id)).map((offer) => [offer.connId, offer.iceRestart])).toEqual([[2, false]]);
  expect(await captureCalls(page)).toBe(1);
  // The new host hears the phone and was told its status again.
  await expect.poll(() => hostPeak(secondHost, id, 2000), { timeout: 10_000 }).toBeGreaterThan(0.01);
  await expect.poll(async () => (await hostReceived<{ status: string }>(secondHost, "mic.state", id)).at(-1)?.payload.status).toBe("live");
  await phoneContext.close();
});

test("survives the host page reloading", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Reload");
  await micOn(page);
  const id = await clientId(page);

  await host.reload();
  await host.waitForFunction(() => window.host !== undefined);
  await host.evaluate(() => window.host.ready);

  await expect.poll(async () => (await offersFrom(host, id)).length, { timeout: 15_000 }).toBeGreaterThan(0);
  await expectMic(page, "live");
  const offers = await offersFrom(host, id);
  expect(offers[0].connId).toBeGreaterThan(1);
  expect(offers[0].iceRestart).toBe(false);
  expect(await captureCalls(page)).toBe(1);
  await expect(page.getByTestId("banner-no-host")).toBeHidden();
  // The page never reloaded: same document, same capture track still live.
  expect(await page.evaluate(() => (window as unknown as Kwin).__karaoke.mic.captureTrack?.readyState)).toBe("live");
  await phoneContext.close();
});

test("re-offers when the host hangs up", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Hangup");
  await micOn(page);
  const id = await clientId(page);

  await host.evaluate((phoneId) => window.host.hangup(phoneId, "test_hangup"), id);
  await expect.poll(async () => (await offersFrom(host, id)).map((offer) => offer.connId)).toEqual([1, 2]);
  await expectMic(page, "live");
  expect(await captureCalls(page)).toBe(1);
  expect(await peerConnections(page)).toBe(2);
  await phoneContext.close();
});

test("restarts ICE on the same connId when the connection is lost, and recovers", async ({ browser, context }) => {
  test.setTimeout(90_000);
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Restart");
  await micOn(page);
  const id = await clientId(page);

  // The host loses its end without a word (as a crashed tab would).
  const lostAt = await host.evaluate((phoneId) => {
    window.host.killPc(phoneId);
    return performance.now();
  }, id);

  // The phone notices (ICE disconnected for 3 s, or failed) and re-offers with iceRestart on connId 1.
  await expect
    .poll(async () => (await offersFrom(host, id)).filter((offer) => offer.iceRestart).length, { timeout: 45_000, intervals: [250] })
    .toBeGreaterThan(0);
  const restart = (await offersFrom(host, id)).find((offer) => offer.iceRestart);
  expect(restart?.connId).toBe(1);
  console.log(`[measurement] ICE restart offer arrived ${Math.round((restart?.at ?? 0) - lostAt)} ms after the host lost the connection`);

  // While this goes on the page says what is happening, and it ends up live again without a reload.
  await expectMic(page, "live", 45_000);
  await expect.poll(() => hostPeak(host, id, 2000), { timeout: 10_000 }).toBeGreaterThan(0.01);
  expect(await captureCalls(page)).toBe(1);
  const offers = await offersFrom(host, id);
  console.log(`[measurement] offers seen by the host: ${JSON.stringify(offers.map((offer) => [offer.connId, offer.iceRestart]))}`);
  await phoneContext.close();
});

test("after three failed ICE restarts (1 s / 2 s / 4 s) it hangs up and starts over with connId + 1", async ({ browser, context }) => {
  test.setTimeout(120_000);
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Ladder");
  await micOn(page);
  const id = await clientId(page);

  // The host loses its end and ignores every ICE-restart offer.
  await host.evaluate((phoneId) => {
    window.host.options.answerRestarts = false;
    window.host.killPc(phoneId);
  }, id);

  // Reconnecting is shown while it tries.
  await expectMic(page, "reconnecting", 45_000);
  await expect(page.getByTestId("mic-caption")).toContainText("reconnecting");

  // Eventually a fresh offer with connId 2 arrives; the host answers that one.
  await expect.poll(async () => (await offersFrom(host, id)).some((offer) => offer.connId === 2), { timeout: 60_000, intervals: [250] }).toBe(true);
  const offers = await offersFrom(host, id);
  expect(offers.map((offer) => [offer.connId, offer.iceRestart])).toEqual([
    [1, false],
    [1, true],
    [1, true],
    [1, true],
    [2, false],
  ]);
  const gaps = offers.slice(2).map((offer, index) => Math.round(offer.at - offers[index + 1].at));
  console.log(`[measurement] gaps between restart offers and the fresh offer: ${gaps.join(" ms, ")} ms (contract: 1000, 2000, then 4000 + settle)`);
  // Never sooner than the contract says; the upper bounds leave room for a busy machine.
  expect(gaps[0]).toBeGreaterThan(800);
  expect(gaps[0]).toBeLessThan(1800);
  expect(gaps[1]).toBeGreaterThan(1800);
  expect(gaps[1]).toBeLessThan(2800);
  expect(gaps[2]).toBeGreaterThan(3800);
  expect(gaps[2]).toBeLessThan(5500);

  // The hangup for the abandoned connection came before the fresh offer.
  const hangups = await hostReceived<{ connId: number; reason: string }>(host, "rtc.hangup", id);
  expect(hangups.map((entry) => entry.payload)).toEqual([{ connId: 1, reason: "ice_failed" }]);
  expect(hangups[0].at).toBeLessThan(offers[4].at);

  await expectMic(page, "live", 30_000);
  expect(await captureCalls(page)).toBe(1);
  expect(await peerConnections(page)).toBe(2);
  await phoneContext.close();
});

test("after a network drop it reconnects to the hub and re-offers, without a reload", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Wifi");
  await micOn(page);
  const id = await clientId(page);

  await page.evaluate(() => (window as unknown as Kwin).__karaoke.session.debugDropSocket());
  // The hub tells the host the phone left; the phone comes back as the same client and offers again.
  await expect.poll(async () => (await hostReceived<{ reason: string }>(host, "rtc.hangup", id)).map((entry) => entry.payload.reason)).toContain("peer_left");
  await expect.poll(async () => (await offersFrom(host, id)).map((offer) => offer.connId), { timeout: 15_000 }).toEqual([1, 2]);
  await expectMic(page, "live");
  expect(await clientId(page)).toBe(id);
  expect(await captureCalls(page)).toBe(1);
  await expect(page.getByTestId("banner-reconnecting")).toBeHidden();
  // The hub was told the status again on the new connection.
  await expect(page.getByTestId("singer").filter({ hasText: "Wifi" })).toHaveAttribute("data-mic", "live");
  await phoneContext.close();
});

test("tap to resume after the phone ends the capture: same page, same connection", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Resume");
  await micOn(page);
  const id = await clientId(page);
  await expect.poll(() => hostPeak(host, id, 2000), { timeout: 10_000 }).toBeGreaterThan(0.01);

  // The system takes the microphone away (a call, another app).
  await page.evaluate(() => (window as unknown as Kwin).__karaoke.mic.debugSimulate("track-ended"));
  await expectMic(page, "needs-resume");
  await expect(page.getByTestId("mic-headline")).toHaveText("PAUSED");
  await expect(page.getByTestId("mic-caption")).toContainText("stopped the microphone");
  await expect(page.getByTestId("mic-lost")).toContainText("after a phone call");
  const resume = page.getByTestId("mic-resume");
  await expect(resume).toHaveText("Tap to resume");
  await expect.poll(async () => (await hostReceived<{ status: string; muted: boolean }>(host, "mic.state", id)).at(-1)?.payload).toMatchObject({ status: "connecting", muted: true });

  await resume.click();
  await expectMic(page, "live");
  // A second capture (the first was dead), swapped into the existing connection: no new offer.
  expect(await captureCalls(page)).toBe(2);
  expect(await peerConnections(page)).toBe(1);
  expect((await offersFrom(host, id)).map((offer) => offer.connId)).toEqual([1]);
  await page.waitForTimeout(500);
  await expect.poll(() => hostPeak(host, id, 1500), { timeout: 10_000 }).toBeGreaterThan(0.01);
  await phoneContext.close();
});

test("a capture paused by the phone shows as paused and comes back by itself", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Call");
  await micOn(page);
  const id = await clientId(page);

  await page.evaluate(() => (window as unknown as Kwin).__karaoke.mic.debugSimulate("track-muted"));
  await expectMic(page, "interrupted");
  await expect(page.getByTestId("mic-caption")).toContainText("paused the microphone");
  await expect(page.getByTestId("mic-interrupted")).toContainText("comes back by itself");
  await expect.poll(async () => (await hostReceived<{ status: string; muted: boolean }>(host, "mic.state", id)).at(-1)?.payload).toMatchObject({ status: "live", muted: true });

  await page.evaluate(() => (window as unknown as Kwin).__karaoke.mic.debugSimulate("track-unmuted"));
  await expectMic(page, "live");
  await expect.poll(async () => (await hostReceived<{ status: string; muted: boolean }>(host, "mic.state", id)).at(-1)?.payload).toMatchObject({ status: "live", muted: false });
  await phoneContext.close();
});

test("coming back from the background: notices a capture that died unseen, and re-requests the wake lock", async ({ browser, context }) => {
  await openHost(context);
  const phone = await openPhone(browser, null);
  const page = phone.page;
  // A wake lock the test can see, and a page visibility it can change.
  await page.addInitScript(() => {
    const w = window as unknown as { __wake: { requests: number; releases: number; drop(): void }; __visibility: string };
    const sentinels: Array<{ released: boolean; listener: (() => void) | null }> = [];
    w.__wake = {
      requests: 0,
      releases: 0,
      drop() {
        for (const sentinel of sentinels) {
          if (sentinel.released) continue;
          sentinel.released = true;
          sentinel.listener?.();
        }
      },
    };
    Object.defineProperty(navigator, "wakeLock", {
      configurable: true,
      value: {
        request: async () => {
          w.__wake.requests += 1;
          const sentinel = {
            released: false,
            listener: null as (() => void) | null,
            release: async () => {
              sentinel.released = true;
              w.__wake.releases += 1;
              sentinel.listener?.();
            },
            addEventListener: (_type: string, listener: () => void) => {
              sentinel.listener = listener;
            },
          };
          sentinels.push(sentinel);
          return sentinel;
        },
      },
    });
    w.__visibility = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => w.__visibility });
  });
  await page.reload();
  await page.getByTestId("name-input").fill("Lock");
  await page.getByTestId("join-button").click();

  const wake = () => page.evaluate(() => (window as unknown as { __wake: { requests: number; releases: number } }).__wake);
  expect((await wake()).requests).toBe(0); // not before the microphone is on
  await micOn(page);
  expect((await wake()).requests).toBe(1);
  expect(await page.evaluate(() => (window as unknown as Kwin).__karaoke.wakeLock.get())).toBe("held");

  // The phone is locked or the page goes to the background: the browser drops the lock and,
  // on some phones, ends the capture without telling the page.
  await page.evaluate(() => {
    const w = window as unknown as { __wake: { drop(): void }; __visibility: string; __karaoke: Karaoke };
    w.__visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    w.__wake.drop();
    w.__karaoke.mic.captureTrack?.stop(); // `stop()` fires no event, just like a silent system stop
  });
  expect((await wake()).requests).toBe(1);
  await expectMic(page, "live"); // nothing noticed yet

  // Back in the foreground.
  await page.evaluate(() => {
    const w = window as unknown as { __visibility: string };
    w.__visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(async () => (await wake()).requests).toBe(2);
  await expectMic(page, "needs-resume");
  await page.getByTestId("mic-resume").click();
  await expectMic(page, "live");

  // Turning the microphone off lets the screen sleep again.
  await page.getByTestId("mic-disable").click();
  await expectMic(page, "off");
  await expect.poll(async () => (await wake()).releases).toBeGreaterThan(0);
  await phone.context.close();
});

test("says to keep the screen on when the phone has no wake lock", async ({ browser, context }) => {
  await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "NoLock", "&debug=no-wakelock");
  await micOn(page);
  await expect(page.getByTestId("wakelock-note")).toContainText("Keep this screen on");
  await phoneContext.close();
});

test("the Wi-Fi goes away for a while with the microphone on, then returns: live again without a reload", async ({ browser, context }) => {
  test.setTimeout(120_000);
  const host = await openHost(context);
  const { context: phoneContext, page, network } = await openPhoneWithNetwork(browser, "Outage");
  await micOn(page);
  const id = await clientId(page);
  await page.evaluate(() => {
    (window as unknown as { __sameDocument: boolean }).__sameDocument = true;
  });

  // Wi-Fi off: the socket drops and nothing new gets through.
  network.wifi = false;
  await page.evaluate(() => (window as unknown as Kwin).__karaoke.session.debugDropSocket());
  await expect(page.getByTestId("banner-reconnecting")).toBeVisible();
  // The hub told the host this phone left, so the audio connection dies too; with no way to
  // signal, the page says it is reconnecting to the computer rather than pretending to be live.
  await expectMic(page, "offline", 30_000);
  await expect(page.getByTestId("mic-headline")).toHaveText("WAIT");
  await expect(page.getByTestId("mic-caption")).toContainText("Reconnecting to the karaoke computer");
  expect((await offersFrom(host, id)).map((offer) => offer.connId)).toEqual([1]);

  // Wi-Fi back: nobody touches the phone.
  const backAt = Date.now();
  network.wifi = true;
  await expectMic(page, "live", 40_000);
  console.log(`[measurement] live again ${Date.now() - backAt} ms after the network returned (includes the reconnect back-off, up to 8 s)`);
  await expect(page.getByTestId("banner-reconnecting")).toBeHidden();
  expect((await offersFrom(host, id)).map((offer) => [offer.connId, offer.iceRestart])).toEqual([
    [1, false],
    [2, false],
  ]);
  expect(await clientId(page)).toBe(id);
  expect(await captureCalls(page)).toBe(1);
  expect(await page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument)).toBe(true);
  await expect.poll(() => hostPeak(host, id, 2000), { timeout: 10_000 }).toBeGreaterThan(0.01);
  await phoneContext.close();
});

test("back from the background with a socket that looks open but is dead: detected and replaced", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page, network } = await openPhoneWithNetwork(browser, "Zombie");
  await micOn(page);
  const id = await clientId(page);

  // The phone slept: its socket still looks open, but nothing passes any more.
  network.freeze();
  await page.waitForTimeout(500);
  await expect(page.getByTestId("banner-reconnecting")).toBeHidden(); // the page cannot know yet
  const sentBefore = await page.evaluate(() => (window as unknown as Kwin).__karaoke.session.sentLog.length);

  // The page comes back to the foreground: it asks the hub for a sign of life.
  const wokeAt = Date.now();
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect
    .poll(() => page.evaluate((from) => (window as unknown as Kwin).__karaoke.session.sentLog.slice(from).map((entry) => entry.type), sentBefore))
    .toContain("time.ping");
  // No answer within 2.5 s: a new connection, the same singer, a fresh offer.
  await expect.poll(async () => (await offersFrom(host, id)).map((offer) => offer.connId), { timeout: 20_000 }).toEqual([1, 2]);
  console.log(`[measurement] fresh offer ${Date.now() - wokeAt} ms after the page became visible with a dead socket`);
  await expectMic(page, "live");
  expect(await clientId(page)).toBe(id);
  expect(await captureCalls(page)).toBe(1);
  await phoneContext.close();
});

test("asks the browser for the real screen wake lock while the microphone is on", async ({ browser, context }) => {
  await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Awake");
  expect(await page.evaluate(() => (window as unknown as Kwin).__karaoke.wakeLock.get())).toBe("idle");
  await micOn(page);
  // Granted or refused is up to the browser (headless Chrome may refuse); either way the page asked and knows.
  await expect.poll(() => page.evaluate(() => (window as unknown as Kwin).__karaoke.wakeLock.get())).toMatch(/^(held|failed)$/);
  const status = await page.evaluate(() => (window as unknown as Kwin).__karaoke.wakeLock.get());
  console.log(`[measurement] navigator.wakeLock.request("screen") in headless Chrome: ${status}`);
  if (status === "failed") await expect(page.getByTestId("wakelock-note")).toBeVisible();
  else await expect(page.getByTestId("wakelock-note")).toHaveCount(0);
  await page.getByTestId("mic-disable").click();
  await expect.poll(() => page.evaluate(() => (window as unknown as Kwin).__karaoke.wakeLock.get())).toBe("idle");
  await phoneContext.close();
});
