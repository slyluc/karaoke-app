import { describeOpus } from "../../src/rtc/sdp";
import { expect, openPlayer, test } from "./support/fixtures";
import { hostPeak, openPhone, waitForMicConnected } from "./support/phone";

test.describe("phone microphones", () => {
  test("a phone offers, the host answers with low-delay Opus, audio is metered and mic.level goes back", async ({ page, context }) => {
    await openPlayer(page);
    const phone = await openPhone(context, "Ada");

    // The host answered, and the answer carries the settings of contracts section 5.
    await expect.poll(() => phone.evaluate(() => window.__phone!.answers)).toBeGreaterThan(0);
    const answer = (await phone.evaluate(() => window.__phone!.answerSdp))!;
    expect(answer).toContain("a=ptime:10");
    expect(describeOpus(answer)).toMatchObject({ ptime: 10, usedtx: "0", stereo: "0" });
    expect(await phone.evaluate(() => window.__phone!.connId)).toBe(1);

    // Both ends reach "connected".
    const id = await waitForMicConnected(page, phone);
    expect(await page.evaluate((clientId) => window.__karaoke!.controller.mics.debug()[clientId].connId, id)).toBe(1);
    expect(await phone.evaluate(() => window.__phone!.hostCandidates)).toBeGreaterThan(0);

    // Chrome's fake microphone (a beep every so often) is heard by the host: a level above silence.
    await expect.poll(() => hostPeak(page, "mic", 600, id), { timeout: 15_000 }).toBeGreaterThan(0.005);

    // From here on a steady sung-note stand-in, so levels can be asserted without waiting for beeps.
    await phone.evaluate(() => window.__phone!.useVoice(440, 0.3));
    await expect.poll(() => page.evaluate((clientId) => window.__karaoke!.controller.micBus.micLevel(clientId).rms, id)).toBeGreaterThan(0.05);

    // mic.level reaches that phone about five times a second, with the level and the measured delay.
    await phone.evaluate(() => {
      window.__phone!.levels.length = 0;
    });
    await page.waitForTimeout(2000);
    const levels = await phone.evaluate(() => window.__phone!.levels);
    expect(levels.length).toBeGreaterThanOrEqual(8);
    expect(levels.length).toBeLessThanOrEqual(12);
    const last = levels[levels.length - 1];
    expect(last.rms).toBeGreaterThan(0.05);
    expect(last.peak).toBeGreaterThanOrEqual(last.rms);
    expect(last.clipping).toBe(false);
    expect(typeof last.latencyMs).toBe("number");
    expect(last.latencyMs!).toBeGreaterThan(0);
    expect(last.latencyMs!).toBeLessThan(500);

    // The same numbers are on screen: a strip in the mixer with the phone's name, state and delay.
    await page.getByTestId("toggle-mixer").click();
    const strip = page.locator(`[data-testid="mic-strip"][data-client-id="${id}"]`);
    await expect(strip).toContainText("Ada");
    await expect(strip.getByTestId("mic-status")).toContainText("Connected");
    await expect(strip.getByTestId("mic-latency")).toContainText("ms");
    await expect.poll(() => strip.getByTestId(`mic-meter-${id}`).getAttribute("data-value").then(Number)).toBeGreaterThan(0.5);

    // Ten-millisecond packets: about a hundred a second.
    await expect.poll(() => page.evaluate((clientId) => window.__karaoke!.controller.store.get().mics[clientId]?.packetsPerSec ?? 0, id)).toBeGreaterThan(80);
    const view = await page.evaluate((clientId) => window.__karaoke!.controller.store.get().mics[clientId], id);
    expect(view.packetsPerSec!).toBeLessThan(125);
    const audio = await page.evaluate(() => ({
      gate: window.__karaoke!.controller.micBus.debug().gateAvailable,
      rate: window.__karaoke!.controller.engine.ctx.sampleRate,
    }));
    expect(audio.gate).toBe(true);
    console.log(`MEASURE mic packetsPerSec=${view.packetsPerSec} jitterBufferDelayMs=${view.latencyMs} micLevelMessagesIn2s=${levels.length} gate=${audio.gate}`);
  });

  test("the monitor switch silences the voices in the speakers while the meter keeps moving", async ({ page, context }) => {
    await openPlayer(page);
    const phone = await openPhone(context, "Bo");
    const id = await waitForMicConnected(page, phone);
    await phone.evaluate(() => window.__phone!.useVoice(660, 0.3));

    // Monitor on (the default): the voice is on its way to the speakers.
    expect(await page.evaluate(() => window.__karaoke!.controller.store.get().mixer.micMonitor)).toBe(true);
    await expect.poll(() => hostPeak(page, "monitor", 300)).toBeGreaterThan(0.02);
    await expect.poll(() => hostPeak(page, "master", 300)).toBeGreaterThan(0.01);

    // Switch it off on screen.
    await page.getByTestId("toggle-mixer").click();
    await page.getByText("Voices through the speakers").click();
    await expect(page.getByTestId("mic-monitor")).not.toBeChecked();
    await expect.poll(() => hostPeak(page, "monitor", 300)).toBeLessThan(1e-4);
    expect(await hostPeak(page, "master", 400)).toBeLessThan(1e-4);
    const off = await page.evaluate(() => window.__karaoke!.controller.micBus.debug());
    expect(off.monitorGainTarget).toBe(0);

    // The microphone is still heard by the host: the meter and mic.level keep moving.
    expect(await hostPeak(page, "mic", 400, id)).toBeGreaterThan(0.05);
    expect(await hostPeak(page, "bus", 400)).toBeGreaterThan(0.02);
    await phone.evaluate(() => {
      window.__phone!.levels.length = 0;
    });
    await expect.poll(() => phone.evaluate(() => window.__phone!.levels.filter((level) => level.rms > 0.05).length)).toBeGreaterThan(2);
    await expect.poll(() => page.getByTestId(`mic-meter-${id}`).first().getAttribute("data-value").then(Number)).toBeGreaterThan(0.5);
    // The phones are told: mixer.state went out with micMonitor false.
    await expect.poll(() => phone.evaluate(() => window.__phone!.mixerStates.at(-1)?.micMonitor)).toBe(false);

    // And back on.
    await page.getByText("Voices through the speakers").click();
    await expect(page.getByTestId("mic-monitor")).toBeChecked();
    await expect.poll(() => hostPeak(page, "monitor", 300)).toBeGreaterThan(0.02);
  });

  test("each microphone has its own level, echo and mute", async ({ page, context }) => {
    await openPlayer(page);
    const ada = await openPhone(context, "Ada");
    const bo = await openPhone(context, "Bo");
    const adaId = await waitForMicConnected(page, ada);
    const boId = await waitForMicConnected(page, bo);
    await ada.evaluate(() => window.__phone!.useVoice(440, 0.2));
    await bo.evaluate(() => window.__phone!.useVoice(880, 0.2));

    await page.getByTestId("toggle-mixer").click();
    const adaStrip = page.locator(`[data-testid="mic-strip"][data-client-id="${adaId}"]`);
    const boStrip = page.locator(`[data-testid="mic-strip"][data-client-id="${boId}"]`);
    await expect(adaStrip).toContainText("Ada");
    await expect(boStrip).toContainText("Bo");

    // Defaults from the mixer state.
    const start = await page.evaluate(() => window.__karaoke!.controller.micBus.debug());
    expect(start.mics[adaId].gainTarget).toBe(1);
    expect(start.mics[adaId].send).toBeCloseTo(0.2, 3);
    expect(start.mics[adaId].gated).toBe(true);

    // Ada's level and echo move; Bo's stay.
    await adaStrip.getByTestId(`fader-mics.${adaId}.gain`).fill("150");
    await adaStrip.getByTestId(`fader-mics.${adaId}.reverb`).fill("60");
    await expect.poll(async () => (await page.evaluate(() => window.__karaoke!.controller.micBus.debug())).mics[adaId].gain).toBeCloseTo(1.5, 2);
    // (The echo send ramps to its new value like every gain does, so wait for it as well.)
    await expect.poll(async () => (await page.evaluate(() => window.__karaoke!.controller.micBus.debug())).mics[adaId].send).toBeCloseTo(0.6, 2);
    const moved = await page.evaluate(() => window.__karaoke!.controller.micBus.debug());
    expect(moved.mics[boId].gain).toBe(1);
    expect(moved.mics[boId].send).toBeCloseTo(0.2, 3);
    const mixer = await page.evaluate(() => window.__karaoke!.controller.store.get().mixer);
    expect(mixer.mics[adaId]).toEqual({ gain: 1.5, muted: false, reverb: 0.6 });
    expect(mixer.mics[boId]).toEqual({ gain: 1, muted: false, reverb: 0.2 });

    // Muting both takes the voices out of the mix; the inputs are still metered.
    const before = await hostPeak(page, "bus", 300);
    expect(before).toBeGreaterThan(0.02);
    await adaStrip.getByTestId("mic-mute").click();
    await boStrip.getByTestId("mic-mute").click();
    await expect.poll(() => hostPeak(page, "bus", 300), { timeout: 15_000 }).toBeLessThan(0.002); // the echo tail needs a moment
    expect(await hostPeak(page, "mic", 300, adaId)).toBeGreaterThan(0.05);
    expect(await hostPeak(page, "mic", 300, boId)).toBeGreaterThan(0.05);

    // Unmuting one brings just that one back.
    await boStrip.getByTestId("mic-mute").click();
    await expect.poll(() => hostPeak(page, "bus", 300)).toBeGreaterThan(0.02);
    const final = await page.evaluate(() => window.__karaoke!.controller.micBus.debug());
    expect(final.mics[adaId].gainTarget).toBe(0);
    expect(final.mics[boId].gainTarget).toBe(1);
  });

  test("connId rules: stale offers are ignored, an ICE restart reuses the connection, a new attempt replaces it", async ({ page, context }) => {
    await openPlayer(page);
    const phone = await openPhone(context, "Cy");
    const id = await waitForMicConnected(page, phone);
    const hostPeer = () => page.evaluate((clientId) => window.__karaoke!.controller.mics.debug()[clientId] ?? null, id);
    const first = (await hostPeer())!;
    expect(first.connId).toBe(1);

    // The phone starts over: connId 2 replaces the connection.
    await phone.evaluate(() => window.__phone!.reconnectMic());
    await expect.poll(async () => (await hostPeer())?.connId).toBe(2);
    await waitForMicConnected(page, phone);
    const second = (await hostPeer())!;
    expect(second.serial).toBeGreaterThan(first.serial);

    // A late offer and a late candidate for connId 1 are ignored: no answer, nothing changes.
    const answersBefore = await phone.evaluate(() => window.__phone!.answers);
    await phone.evaluate(() => {
      window.__phone!.send("rtc.offer", { connId: 1, sdp: "v=0\r\n", iceRestart: false });
      window.__phone!.send("rtc.ice", { connId: 1, candidate: { candidate: "candidate:1 1 udp 1 192.0.2.1 9 typ host", sdpMid: "0", sdpMLineIndex: 0, usernameFragment: null } });
    });
    await page.waitForTimeout(600);
    expect(await phone.evaluate(() => window.__phone!.answers)).toBe(answersBefore);
    const afterStale = (await hostPeer())!;
    expect(afterStale.serial).toBe(second.serial);
    expect(afterStale.connId).toBe(2);
    expect(afterStale.connection).toBe("connected");

    // An offer with iceRestart on the current connId renegotiates the same connection.
    await phone.evaluate(() => window.__phone!.restartIce());
    await expect.poll(() => phone.evaluate(() => window.__phone!.answers)).toBe(answersBefore + 1);
    const restarted = (await hostPeer())!;
    expect(restarted.serial).toBe(second.serial);
    expect(restarted.connId).toBe(2);
    await waitForMicConnected(page, phone);
    await phone.evaluate(() => window.__phone!.useVoice(500, 0.3));
    await expect.poll(() => hostPeak(page, "mic", 300, id)).toBeGreaterThan(0.05);

    // A hangup from the phone tears the connection down and, once the phone reports its
    // microphone off, removes its strip from the mixer.
    await phone.evaluate(() => window.__phone!.hangup());
    await expect.poll(hostPeer).toBeNull();
    await expect.poll(() => page.evaluate((clientId) => clientId in window.__karaoke!.controller.store.get().mixer.mics, id)).toBe(false);
    expect(await page.evaluate((clientId) => window.__karaoke!.controller.micBus.has(clientId), id)).toBe(false);
  });

  test("a phone that leaves the room is torn down", async ({ page, context }) => {
    await openPlayer(page);
    const phone = await openPhone(context, "Di");
    const id = await waitForMicConnected(page, phone);
    await expect.poll(() => page.evaluate((clientId) => clientId in window.__karaoke!.controller.store.get().mixer.mics, id)).toBe(true);

    await phone.close();
    await expect.poll(() => page.evaluate((clientId) => window.__karaoke!.controller.mics.debug()[clientId] ?? null, id)).toBeNull();
    await expect.poll(() => page.evaluate((clientId) => clientId in window.__karaoke!.controller.store.get().mixer.mics, id)).toBe(false);
    await expect.poll(() => page.evaluate(() => window.__karaoke!.controller.store.get().room?.phones.length)).toBe(0);
  });
});
