import type { Page } from "@playwright/test";
import { expect, openPlayer, test } from "./support/fixtures";
import { hostPeak, openPhone, waitForMicConnected } from "./support/phone";

const guard = (page: Page) => page.evaluate(() => window.__karaoke!.controller.store.get().guard);
const mixer = (page: Page) => page.evaluate(() => window.__karaoke!.controller.store.get().mixer);

test.describe("feedback guard", () => {
  test("a whistle coming from a microphone is caught and filtered out, a sung note is left alone", async ({ page, context }) => {
    await openPlayer(page);
    const phone = await openPhone(context, "Eve");
    const id = await waitForMicConnected(page, phone);

    // A sustained sung note (fundamental plus strong harmonics) is not feedback.
    await phone.evaluate(() => window.__phone!.useVoice(330, 0.3));
    await expect.poll(() => hostPeak(page, "bus", 300)).toBeGreaterThan(0.05);
    await page.waitForTimeout(1500);
    expect((await guard(page)).notches).toEqual([]);
    expect((await guard(page)).howls).toBe(0);

    // A steady pure tone is what a howl looks like.
    await phone.evaluate(() => window.__phone!.useTone(1830, 0.3));
    await expect.poll(async () => (await guard(page)).notches.length, { timeout: 8000 }).toBe(1);
    const first = await guard(page);
    expect(Math.abs(first.notches[0] - 1830)).toBeLessThan(20);
    expect(first.duckDb).toBe(0);

    // The notch takes the whistle out of the mix while the phone keeps sending it.
    await expect.poll(() => hostPeak(page, "bus", 300)).toBeLessThan(0.02);
    const input = await hostPeak(page, "mic", 300, id);
    const afterNotch = await hostPeak(page, "bus", 400);
    expect(input).toBeGreaterThan(0.15);
    const attenuationDb = 20 * Math.log10(afterNotch / input);
    expect(attenuationDb).toBeLessThan(-20);

    // It says so on screen, and in the mixer.
    const toast = page.getByTestId("toast").filter({ hasText: "Feedback whistle caught" });
    await expect(toast).toBeVisible();
    await expect(toast).toContainText("1.8 kHz");
    await page.getByTestId("toggle-mixer").click();
    await expect(page.getByTestId("guard-summary")).toContainText("Filtering one whistle (1.8 kHz)");

    // A second whistle on another frequency gets its own filter.
    await phone.evaluate(() => window.__phone!.useTone(2950, 0.3));
    await expect.poll(async () => (await guard(page)).notches.length, { timeout: 8000 }).toBe(2);
    const second = await guard(page);
    expect(Math.abs(second.notches[1] - 2950)).toBeLessThan(25);
    await expect(page.getByTestId("guard-summary")).toContainText("Filtering 2 whistles");

    // Reset removes the filters; the voice is back at full strength.
    await phone.evaluate(() => window.__phone!.useVoice(330, 0.3));
    await page.getByTestId("guard-reset").click();
    expect((await guard(page)).notches).toEqual([]);
    expect(await page.evaluate(() => window.__karaoke!.controller.micBus.debug().notches.every((f) => f === null))).toBe(true);
    await expect.poll(() => hostPeak(page, "bus", 300)).toBeGreaterThan(0.05);
    await expect(page.getByTestId("guard-summary")).toContainText("Listening");
    console.log(`MEASURE guard notchHz=${first.notches[0]} attenuationDb=${attenuationDb.toFixed(1)}`);
  });

  test("when the filters run out the voices are turned down, with a notice that can undo it", async ({ page, context }) => {
    await openPlayer(page);
    const phone = await openPhone(context, "Flo");
    await waitForMicConnected(page, phone);

    const whistles = [600, 900, 1300, 1900, 2700, 3800];
    for (const [index, hz] of whistles.entries()) {
      await phone.evaluate((f) => window.__phone!.useTone(f, 0.3), hz);
      await expect.poll(async () => (await guard(page)).notches.length, { timeout: 8000 }).toBe(index + 1);
    }
    expect((await guard(page)).duckDb).toBe(0);

    // A seventh whistle: no free filter left, so the monitor is turned down by 6 dB.
    await phone.evaluate(() => window.__phone!.useTone(5200, 0.3));
    await expect.poll(async () => (await guard(page)).duckDb, { timeout: 8000 }).toBe(-6);
    const ducked = await page.evaluate(() => window.__karaoke!.controller.micBus.debug());
    expect(ducked.duckGainTarget).toBeCloseTo(0.501, 2);
    expect(ducked.notches.filter((f) => f !== null)).toHaveLength(6);
    expect(ducked.notches.some((f) => f !== null && Math.abs(f - 5200) < 30)).toBe(true);

    const toast = page.getByTestId("toast").filter({ hasText: "keeps coming back" });
    await expect(toast).toBeVisible();

    // Undo puts everything back.
    await phone.evaluate(() => window.__phone!.useVoice(330, 0.2));
    await toast.getByRole("button", { name: "Undo" }).click();
    const after = await guard(page);
    expect(after.notches).toEqual([]);
    expect(after.duckDb).toBe(0);
    expect(await page.evaluate(() => window.__karaoke!.controller.micBus.debug().duckGainTarget)).toBe(1);
  });

  test("the guard only listens while the voices are in the speakers", async ({ page, context }) => {
    await openPlayer(page);
    const phone = await openPhone(context, "Gus");
    await waitForMicConnected(page, phone);
    // With the monitor off there is no loop through the room, so nothing to guard.
    await page.evaluate(() => window.__karaoke!.controller.mixer.set("micMonitor", false));
    await phone.evaluate(() => window.__phone!.useTone(1500, 0.3));
    await page.waitForTimeout(1500);
    expect((await guard(page)).howls).toBe(0);
    // Switching the monitor back on, the same tone is caught.
    await page.evaluate(() => window.__karaoke!.controller.mixer.set("micMonitor", true));
    await expect.poll(async () => (await guard(page)).notches.length, { timeout: 8000 }).toBe(1);
  });
});

test.describe("panic mute", () => {
  test("mic.panic from any phone mutes every microphone at once and everyone is told", async ({ page, context }) => {
    await openPlayer(page);
    const ada = await openPhone(context, "Ada");
    const bo = await openPhone(context, "Bo");
    const remote = await openPhone(context, "Cy", { mic: false });
    const adaId = await waitForMicConnected(page, ada);
    const boId = await waitForMicConnected(page, bo);
    await ada.evaluate(() => window.__phone!.useVoice(330, 0.3));
    await bo.evaluate(() => window.__phone!.useVoice(495, 0.3));
    await expect.poll(() => hostPeak(page, "monitor", 300)).toBeGreaterThan(0.03);

    // A phone that is only a remote presses panic.
    await remote.evaluate(() => window.__phone!.send("mic.panic", {}));

    await expect.poll(async () => Object.values((await mixer(page)).mics).every((mic) => mic.muted)).toBe(true);
    const state = await mixer(page);
    expect(Object.keys(state.mics).sort()).toEqual([adaId, boId].sort());
    const bus = await page.evaluate(() => window.__karaoke!.controller.micBus.debug());
    expect(bus.mics[adaId].gainTarget).toBe(0);
    expect(bus.mics[boId].gainTarget).toBe(0);
    await expect.poll(() => hostPeak(page, "monitor", 300), { timeout: 15_000 }).toBeLessThan(0.002);
    // The microphones are still connected and metered, only muted.
    expect(await hostPeak(page, "mic", 300, adaId)).toBeGreaterThan(0.05);

    // Every phone received the resulting mixer.state.
    for (const phone of [ada, bo, remote]) {
      await expect
        .poll(() =>
          phone.evaluate(() => {
            const last = window.__phone!.mixerStates.at(-1);
            return last ? Object.values(last.mics).length === 2 && Object.values(last.mics).every((mic) => mic.muted) : false;
          }),
        )
        .toBe(true);
    }

    // The screen says who did it and offers the way back.
    const toast = page.getByTestId("toast").filter({ hasText: "All microphones were muted by Cy" });
    await expect(toast).toBeVisible();
    await toast.getByRole("button", { name: "Unmute everyone" }).click();
    await expect.poll(async () => Object.values((await mixer(page)).mics).some((mic) => mic.muted)).toBe(false);
    await expect.poll(() => hostPeak(page, "monitor", 300)).toBeGreaterThan(0.03);
  });

  test("the button on screen does the same", async ({ page, context }) => {
    await openPlayer(page);
    const phone = await openPhone(context, "Hal");
    const id = await waitForMicConnected(page, phone);
    await phone.evaluate(() => window.__phone!.useVoice(330, 0.3));

    await page.getByTestId("toggle-mixer").click();
    await page.getByTestId("panic").click();
    expect((await mixer(page)).mics[id].muted).toBe(true);
    await expect(page.locator(`[data-testid="mic-strip"][data-client-id="${id}"] [data-testid="mic-mute"]`)).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => phone.evaluate((clientId) => window.__phone!.mixerStates.at(-1)?.mics[clientId]?.muted, id)).toBe(true);
    await expect(page.getByTestId("toast").filter({ hasText: "All microphones were muted." })).toBeVisible();

    // The same button turns into the way back.
    await page.getByTestId("unmute-all").click();
    expect((await mixer(page)).mics[id].muted).toBe(false);
    await expect(page.getByTestId("panic")).toBeVisible();
  });
});
