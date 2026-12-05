/** D2 and D3 — capture, the WebRTC offer, and the live microphone screen. */
import { expect, test, type Page } from "@playwright/test";
import { RawPhone, centred, clientId, expectMic, expectNoHorizontalScroll, hostReceived, micOn, openHost, openPhone, recorded, type Karaoke } from "./helpers";

interface OfferPayload {
  connId: number;
  sdp: string;
  iceRestart: boolean;
}

interface MicStatePayload {
  status: string;
  muted: boolean;
  constraints: { echoCancellation: boolean; noiseSuppression: boolean; autoGainControl: boolean } | null;
}

/** What the capture track itself reports, read inside the page. */
function trackInfo(page: Page) {
  return page.evaluate(() => {
    const track = (window as unknown as { __karaoke: Karaoke }).__karaoke.mic.captureTrack;
    if (!track) return null;
    const settings = track.getSettings();
    return {
      echoCancellation: settings.echoCancellation ?? null,
      noiseSuppression: settings.noiseSuppression ?? null,
      autoGainControl: settings.autoGainControl ?? null,
      channelCount: settings.channelCount ?? null,
      contentHint: track.contentHint,
      enabled: track.enabled,
      readyState: track.readyState,
    };
  });
}

function hostPeak(host: Page, phoneId: string, ms: number): Promise<number> {
  return host.evaluate(([id, window_]) => window.host.peakOver(id as string, window_ as number), [phoneId, ms]);
}

test("turning it on: one getUserMedia before the peer connection, an offer with connId 1, then live", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Sam");

  await expectMic(page, "off");
  await expect(page.getByTestId("mic-headline")).toHaveText("OFF");
  // Nothing is captured before the tap.
  expect((await recorded(page)).filter((call) => call.what === "getUserMedia" || call.what === "RTCPeerConnection")).toEqual([]);

  await page.getByTestId("mic-enable").click();
  await expectMic(page, "live");
  await expect(page.getByTestId("mic-headline")).toHaveText("LIVE");
  await expectNoHorizontalScroll(page);

  // Order and number of the capture calls, as the browser saw them.
  const calls = (await recorded(page)).filter((call) => call.what === "getUserMedia" || call.what === "RTCPeerConnection");
  expect(calls.map((call) => call.what)).toEqual(["getUserMedia", "RTCPeerConnection"]);
  expect(calls[0].detail).toEqual({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 }, video: false });
  expect(calls[1].detail).toEqual({ iceServers: [] });

  // The offer the host received.
  const id = await clientId(page);
  const offers = await hostReceived<OfferPayload>(host, "rtc.offer", id);
  expect(offers).toHaveLength(1);
  expect(offers[0].payload.connId).toBe(1);
  expect(offers[0].payload.iceRestart).toBe(false);
  const sdp = offers[0].payload.sdp;
  expect(sdp.match(/^m=/gm)).toHaveLength(1); // one media section…
  expect(sdp).toMatch(/^m=audio /m); // …audio…
  expect(sdp).toMatch(/^a=sendonly\r?$/m); // …phone to host only
  expect(sdp).toMatch(/opus\/48000/);

  // Trickled candidates carry real addresses (capture came first), never mDNS names, and end with null.
  await expect.poll(async () => (await hostReceived<{ candidate: unknown }>(host, "rtc.ice", id)).some((entry) => entry.payload.candidate === null)).toBe(true);
  const ice = await hostReceived<{ connId: number; candidate: { candidate: string } | null }>(host, "rtc.ice", id);
  const candidates = ice.flatMap((entry) => (entry.payload.candidate ? [entry.payload.candidate.candidate] : []));
  expect(candidates.length).toBeGreaterThan(0);
  expect(candidates.filter((candidate) => candidate.includes(".local"))).toEqual([]);
  expect(candidates.some((candidate) => /typ host/.test(candidate) && /\d+\.\d+\.\d+\.\d+|[0-9a-f]*:[0-9a-f:]+/i.test(candidate))).toBe(true);
  expect(ice.every((entry) => entry.payload.connId === 1)).toBe(true);

  // mic.state went connecting -> live, with what the track really reports.
  await expect.poll(async () => (await hostReceived<MicStatePayload>(host, "mic.state", id)).map((entry) => entry.payload.status)).toEqual(["connecting", "live"]);
  const states = await hostReceived<MicStatePayload>(host, "mic.state", id);
  const info = await trackInfo(page);
  expect(info?.contentHint).toBe("music");
  expect(info?.readyState).toBe("live");
  expect(states[1].payload).toEqual({
    status: "live",
    muted: false,
    constraints: { echoCancellation: info?.echoCancellation, noiseSuppression: info?.noiseSuppression, autoGainControl: info?.autoGainControl },
  });

  // The host is connected and has an audio track from this phone.
  const peers = await host.evaluate(() => window.host.peers());
  expect(peers).toHaveLength(1);
  expect(peers[0]).toMatchObject({ phoneId: id, connId: 1, signaling: "stable", hasAudio: true });
  expect(["connected", "completed"]).toContain(peers[0].ice);

  // Everyone can see it in the room.
  await expect(page.getByTestId("singer").filter({ hasText: "Sam" })).toHaveAttribute("data-mic", "live");
  await phoneContext.close();
});

test("the answer gets 10 ms Opus frames even when the host forgets, and about 100 packets a second flow", async ({ browser, context }) => {
  const host = await openHost(context, "?reset=1&lowdelay=0");
  const { context: phoneContext, page } = await openPhone(browser, "Opus");
  await micOn(page);
  const id = await clientId(page);

  const applied = await page.evaluate(() => (window as unknown as { __karaoke: Karaoke }).__karaoke.mic.peerConnection?.remoteDescription?.sdp ?? "");
  expect(applied).toMatch(/^a=ptime:10\r?$/m);
  const fmtp = applied.split(/\r?\n/).find((line) => /^a=fmtp:\d+ .*useinbandfec/.test(line)) ?? "";
  expect(fmtp).toContain("usedtx=0");
  expect(fmtp).toContain("stereo=0");

  const rate = await host.evaluate((phoneId) => window.host.packetRate(phoneId, 3000), id);
  console.log(`[measurement] packets per second at the host (host did not add ptime; the phone did): ${rate?.toFixed(1)}`);
  expect(rate).not.toBeNull();
  expect(rate as number).toBeGreaterThan(85);
  expect(rate as number).toBeLessThan(115);
  await phoneContext.close();
});

test("a host that adds the low-delay settings itself gets the same result", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Opus Two");
  await micOn(page);
  const id = await clientId(page);
  const applied = await page.evaluate(() => (window as unknown as { __karaoke: Karaoke }).__karaoke.mic.peerConnection?.remoteDescription?.sdp ?? "");
  expect(applied.match(/^a=ptime:10\r?$/gm)).toHaveLength(1);
  const rate = await host.evaluate((phoneId) => window.host.packetRate(phoneId, 2000), id);
  console.log(`[measurement] packets per second at the host (host added ptime itself): ${rate?.toFixed(1)}`);
  expect(rate as number).toBeGreaterThan(85);
  expect(rate as number).toBeLessThan(115);
  await phoneContext.close();
});

test("the meter shows what the host hears, with the delay, and says so when the host goes quiet", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Meter");
  await micOn(page);

  await expect(page.getByTestId("level-card")).toBeVisible();
  // Chrome's fake microphone beeps; the meter lights up when the host hears it.
  await expect.poll(async () => Number(await page.getByTestId("level-meter").getAttribute("data-lit")), { timeout: 10_000 }).toBeGreaterThan(0);
  await expect(page.getByTestId("mic-delay")).toHaveText(/^Delay \d+ ms$/);
  console.log(`[measurement] delay figure shown on the phone (host jitter buffer, loopback): ${await page.getByTestId("mic-delay").textContent()}`);
  await expect(page.getByTestId("level-stale")).toBeHidden();

  // The host stops reporting: the page says so instead of showing a dead meter as if all were well.
  await host.evaluate(() => {
    window.host.options.levels = false;
  });
  await expect(page.getByTestId("level-stale")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("level-stale")).toContainText("not reporting your microphone");
  await expect(page.getByTestId("mic-delay")).toHaveText("Delay —");
  await expectNoHorizontalScroll(page);

  await host.evaluate(() => {
    window.host.options.levels = true;
  });
  await expect(page.getByTestId("level-stale")).toBeHidden();
  await phoneContext.close();
});

test("mute silences the track, is published, and is obvious on screen", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Mute");
  await micOn(page);
  const id = await clientId(page);

  await expect.poll(() => hostPeak(host, id, 2000), { timeout: 10_000 }).toBeGreaterThan(0.01);

  const mute = page.getByTestId("mic-mute");
  await expect(mute).toHaveAttribute("aria-pressed", "false");
  await mute.click();
  await expectMic(page, "muted");
  await expect(page.getByTestId("mic-headline")).toHaveText("MUTED");
  await expect(mute).toHaveAttribute("aria-pressed", "true");
  await expect(mute).toContainText("Muted");
  expect((await trackInfo(page))?.enabled).toBe(false);
  await expect.poll(async () => (await hostReceived<MicStatePayload>(host, "mic.state", id)).at(-1)?.payload).toMatchObject({ status: "live", muted: true });
  await expect(page.getByTestId("singer").filter({ hasText: "Mute" })).toHaveAttribute("data-muted", "true");

  // The host really hears silence now.
  await page.waitForTimeout(800); // let what was already on its way play out
  await page.waitForTimeout(2200);
  expect(await hostPeak(host, id, 2000)).toBeLessThan(0.005);

  await mute.click();
  await expectMic(page, "live");
  expect((await trackInfo(page))?.enabled).toBe(true);
  await expect.poll(async () => (await hostReceived<MicStatePayload>(host, "mic.state", id)).at(-1)?.payload).toMatchObject({ status: "live", muted: false });
  await expect.poll(() => hostPeak(host, id, 1500), { timeout: 10_000 }).toBeGreaterThan(0.01);
  await phoneContext.close();
});

test("hold to sing: silent until the button is held", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Hold");
  await micOn(page);
  const id = await clientId(page);

  await page.getByTestId("hold-switch").click();
  await expectMic(page, "muted");
  await expect(page.getByTestId("mic-headline")).toHaveText("HOLD");
  expect((await trackInfo(page))?.enabled).toBe(false);

  const hold = page.getByTestId("mic-hold");
  const box = await centred(hold);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expectMic(page, "live");
  expect((await trackInfo(page))?.enabled).toBe(true);
  await expect(hold).toContainText("You are on");
  await page.mouse.up();
  await expectMic(page, "muted");
  expect((await trackInfo(page))?.enabled).toBe(false);

  // What the host was told (polled: the messages travel through the hub and may trail the screen).
  await expect
    .poll(async () => (await hostReceived<MicStatePayload>(host, "mic.state", id)).map((entry) => entry.payload.muted).slice(-3))
    .toEqual([true, false, true]);

  // The choice is remembered on the device.
  expect(await page.evaluate(() => window.localStorage.getItem("karaoke.mobile.prefs"))).toBe('{"holdToTalk":true}');

  // Leaving hold-to-sing never opens the microphone by surprise.
  await page.getByTestId("hold-switch").click();
  await expect(page.getByTestId("mic-mute")).toHaveAttribute("aria-pressed", "true");
  await expectMic(page, "muted");
  await phoneContext.close();
});

test("shows the sound clean-up values the phone really reports", async ({ browser, context }) => {
  await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Real");
  await micOn(page);
  const info = await trackInfo(page);
  const expected = (value: boolean | null | undefined) => (value === null || value === undefined ? "unknown" : value ? "on" : "off");
  await expect(page.getByTestId("constraint-echoCancellation")).toHaveAttribute("data-value", expected(info?.echoCancellation));
  await expect(page.getByTestId("constraint-noiseSuppression")).toHaveAttribute("data-value", expected(info?.noiseSuppression));
  await expect(page.getByTestId("constraint-autoGainControl")).toHaveAttribute("data-value", expected(info?.autoGainControl));
  console.log(`[measurement] track.getSettings() in this browser: ${JSON.stringify(info)}`);
  await phoneContext.close();
});

test("turning it off releases the microphone; turning it on again uses the next connId", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Off");
  await micOn(page);
  const id = await clientId(page);

  await page.getByTestId("mic-disable").click();
  await expectMic(page, "off");
  expect(await trackInfo(page)).toBeNull();
  await expect.poll(async () => (await hostReceived<MicStatePayload>(host, "mic.state", id)).at(-1)?.payload.status).toBe("off");
  const hangups = await hostReceived<{ connId: number; reason: string }>(host, "rtc.hangup", id);
  expect(hangups.map((entry) => entry.payload)).toEqual([{ connId: 1, reason: "mic_off" }]);
  expect(await host.evaluate(() => window.host.peers())).toEqual([]);
  await expect(page.getByTestId("singer").filter({ hasText: "Off" })).toHaveAttribute("data-mic", "off");

  await micOn(page);
  const offers = await hostReceived<OfferPayload>(host, "rtc.offer", id);
  expect(offers.map((entry) => entry.payload.connId)).toEqual([1, 2]);
  // A second capture, but only after the first one was stopped; still one peer connection per capture.
  const calls = (await recorded(page)).filter((call) => call.what === "getUserMedia" || call.what === "RTCPeerConnection").map((call) => call.what);
  expect(calls).toEqual(["getUserMedia", "RTCPeerConnection", "getUserMedia", "RTCPeerConnection"]);
  await phoneContext.close();
});

test("a microphone turned on before the karaoke screen is open connects when it opens", async ({ browser, context }) => {
  const { context: phoneContext, page } = await openPhone(browser, "Early");
  await expect(page.getByTestId("banner-no-host")).toBeVisible();
  await page.getByTestId("mic-enable").click();
  await expectMic(page, "waiting-host");
  await expect(page.getByTestId("mic-caption")).toContainText("Waiting for the karaoke screen");

  const host = await openHost(context);
  await expectMic(page, "live");
  const id = await clientId(page);
  const offers = await hostReceived<OfferPayload>(host, "rtc.offer", id);
  expect(offers.map((entry) => entry.payload.connId)).toEqual([1]);
  expect((await recorded(page)).filter((call) => call.what === "getUserMedia")).toHaveLength(1);
  await phoneContext.close();
});

test("lists the other singers with their colour and microphone status", async ({ browser, context }) => {
  await openHost(context);
  const other = await RawPhone.join("Zed");
  try {
    const { context: phoneContext, page } = await openPhone(browser, "Me");
    const zed = page.getByTestId("singer").filter({ hasText: "Zed" });
    await expect(zed).toHaveAttribute("data-mic", "off");
    await expect(zed).toContainText("Mic off");
    other.claimMic();
    await expect(zed).toHaveAttribute("data-mic", "connecting");
    await expect(zed).toContainText("Connecting");
    await expect(page.getByTestId("singers")).toContainText("1 of 4 microphones in use");
    await expect(page.getByTestId("singer").filter({ hasText: "Me" })).toContainText("(you)");
    const colour = await zed.evaluate((element) => getComputedStyle(element).getPropertyValue("--c").trim());
    expect(colour).toMatch(/^#[0-9a-f]{6}$/i);
    await phoneContext.close();
  } finally {
    await other.close();
  }
});
