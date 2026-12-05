import type { Page } from "@playwright/test";
import { livePosition, type PlaybackState } from "../../../../contracts/ts/index";
import { DEMO_TRACK, DEMO_TRACK_PLAIN, MOCK_URL, expect, openPlayer, test, uniqueTag } from "./support/fixtures";
import { openPhone, waitForMicConnected } from "./support/phone";

const row = (page: Page, trackId: string) => page.locator(`[data-testid="track-row"][data-track-id="${trackId}"]`);
const stage = (page: Page) => page.getByTestId("stage");

async function sing(page: Page, trackId: string): Promise<void> {
  await row(page, trackId).getByTestId("track-sing").click();
  await expect(stage(page)).toHaveAttribute("data-status", "playing", { timeout: 20_000 });
}

/** Send a message from the phone stand-in exactly as a phone would. */
function phoneSend(phone: Page, type: string, payload: unknown): Promise<boolean> {
  return phone.evaluate(([t, p]) => window.__phone!.send(t as never, p as never), [type, payload] as const);
}

const lastPlayback = (phone: Page) => phone.evaluate(() => window.__phone!.playbackStates.at(-1) ?? null);
const lastMixer = (phone: Page) => phone.evaluate(() => window.__phone!.mixerStates.at(-1) ?? null);
const engine = (page: Page) => page.evaluate(() => window.__karaoke!.controller.engine.debug());

test.describe("queue", () => {
  test("songs are queued from the screen and from a phone, reordered, removed, and taken with next", async ({ page, context }) => {
    await openPlayer(page);
    const phone = await openPhone(context, "Ada", { mic: false });
    await expect(page.getByTestId("queue-empty")).toBeVisible();

    await row(page, DEMO_TRACK).getByTestId("track-queue").click();
    await row(page, DEMO_TRACK_PLAIN).getByTestId("track-queue").click();
    const items = page.getByTestId("queue-item");
    await expect(items).toHaveCount(2);
    await expect(items.nth(0)).toContainText("Demo song (synthetic)");
    await expect(items.nth(0)).toContainText("added on this screen");
    await expect(items.nth(1)).toContainText("Demo: no lyrics, no backing stem");

    // A phone adds a song too; the server tells everyone.
    await phoneSend(phone, "queue.command", { action: "add", trackId: DEMO_TRACK, queueId: null, toIndex: null });
    await expect(items).toHaveCount(3);
    await expect(items.nth(2)).toContainText("added by Ada");
    await expect.poll(() => phone.evaluate(() => window.__phone!.queueStates.at(-1)?.items.length)).toBe(3);

    // Reorder: the second song moves to the front.
    await items.nth(1).getByTestId("queue-up").click();
    await expect(items.nth(0)).toContainText("Demo: no lyrics, no backing stem");
    await expect(items.nth(1)).toContainText("added on this screen");
    await expect(items.nth(0).getByTestId("queue-up")).toBeDisabled();

    // Remove the phone's song.
    await items.nth(2).getByTestId("queue-remove").click();
    await expect(items).toHaveCount(2);
    await expect(page.getByTestId("queue-panel")).not.toContainText("added by Ada");

    // "Start singing" takes the first song off the queue and puts it on stage.
    await page.getByTestId("queue-next").click();
    await expect(stage(page)).toHaveAttribute("data-track-id", DEMO_TRACK_PLAIN);
    await expect(stage(page)).toHaveAttribute("data-status", "playing", { timeout: 20_000 });
    await expect.poll(() => phone.evaluate(() => window.__phone!.queueStates.at(-1)?.items.map((item) => item.trackId))).toEqual([DEMO_TRACK]);

    // The next button on the stage takes the following one.
    await page.getByTestId("next").click();
    await expect(stage(page)).toHaveAttribute("data-track-id", DEMO_TRACK);
    await expect(stage(page)).toHaveAttribute("data-status", "playing", { timeout: 20_000 });
    await expect.poll(() => phone.evaluate(() => window.__phone!.queueStates.at(-1)?.items.length)).toBe(0);

    // With nothing queued, next simply ends the song.
    await page.getByTestId("next").click();
    await expect(stage(page)).toHaveAttribute("data-status", "ended");
    await expect(page.getByTestId("up-next")).toHaveCount(0);
  });

  test("when a song ends the next one is announced and starts by itself", async ({ page, context }) => {
    await openPlayer(page);
    const phone = await openPhone(context, "Bo", { mic: false });
    await sing(page, DEMO_TRACK_PLAIN);
    await phoneSend(phone, "queue.command", { action: "add", trackId: DEMO_TRACK, queueId: null, toIndex: null });
    await phoneSend(phone, "queue.command", { action: "add", trackId: DEMO_TRACK_PLAIN, queueId: null, toIndex: null });
    await expect.poll(() => page.evaluate(() => window.__karaoke!.controller.store.get().queue.length)).toBe(2);

    // Let the eight-second song run out.
    await page.getByTestId("seek").fill("7.2");
    await expect(stage(page)).toHaveAttribute("data-status", "ended", { timeout: 5000 });
    const card = page.getByTestId("up-next");
    await expect(card).toContainText("Demo song (synthetic)");
    await expect(card).toContainText("Bo is up");
    await expect(card.getByTestId("up-next-count")).toContainText(/starts in [3-6]/);

    // "Wait" keeps the finished song on stage and the queue untouched.
    await card.getByTestId("up-next-wait").click();
    await expect(card).toHaveCount(0);
    await page.waitForTimeout(700);
    await expect(stage(page)).toHaveAttribute("data-status", "ended");
    expect(await page.evaluate(() => window.__karaoke!.controller.store.get().queue.length)).toBe(2);

    // Without anyone touching anything, the next song starts after the pause.
    await page.getByTestId("next").click();
    await expect(stage(page)).toHaveAttribute("data-track-id", DEMO_TRACK);
    await expect(page.getByTestId("stage-artist")).toContainText("sung by Bo");
    await expect(stage(page)).toHaveAttribute("data-status", "playing", { timeout: 20_000 });
    await page.getByTestId("seek").fill("31.2");
    await expect(stage(page)).toHaveAttribute("data-status", "ended", { timeout: 5000 });
    await expect(page.getByTestId("up-next")).toContainText("Demo: no lyrics, no backing stem");
    await expect(stage(page)).toHaveAttribute("data-track-id", DEMO_TRACK_PLAIN, { timeout: 12_000 });
    await expect(stage(page)).toHaveAttribute("data-status", "playing", { timeout: 20_000 });
    expect(await page.evaluate(() => window.__karaoke!.controller.store.get().queue.length)).toBe(0);
  });
});

test.describe("join overlay", () => {
  test("shows the server's QR codes and links, and who is in the room", async ({ page, context }) => {
    await openPlayer(page);
    const ada = await openPhone(context, "Ada");
    await waitForMicConnected(page, ada);
    await openPhone(context, "Bo", { mic: false });

    await expect(page.getByTestId("join-card")).toContainText("2 phones are in");
    await page.getByTestId("join-card").click();
    const overlay = page.getByTestId("join-overlay");
    await expect(overlay.getByTestId("join-url")).toHaveText("http://localhost:5174/?t=dev");
    await expect(overlay.getByTestId("setup-url")).toHaveText("http://localhost:8080/setup");

    // The QR codes are real images that the browser could decode.
    for (const id of ["join-qr", "setup-qr"]) {
      const image = overlay.getByTestId(id).locator("img");
      await expect(image).toBeVisible();
      await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 20)).toBe(true);
    }

    const rows = overlay.getByTestId("phone-row");
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: "Ada" })).toHaveAttribute("data-mic", "live");
    await expect(rows.filter({ hasText: "Ada" })).toContainText("Singing");
    await expect(rows.filter({ hasText: "Bo" })).toContainText("Remote only");
    await expect(overlay).toContainText("Up to 4 phones");
  });
});

test.describe("remote control", () => {
  test("playback.command and mixer.command from a phone drive the host, which publishes the result", async ({ page, context }) => {
    await openPlayer(page);
    const phone = await openPhone(context, "Remy", { mic: false });
    await sing(page, DEMO_TRACK);
    await expect.poll(async () => (await lastPlayback(phone))?.status).toBe("playing");

    // pause
    await phoneSend(phone, "playback.command", { action: "pause", positionSec: null });
    await expect(stage(page)).toHaveAttribute("data-status", "paused");
    await expect.poll(async () => (await lastPlayback(phone))?.status).toBe("paused");

    // seek
    await phoneSend(phone, "playback.command", { action: "seek", positionSec: 12.5 });
    await expect.poll(async () => (await engine(page)).renderedPosition).toBeCloseTo(12.5, 2);
    await expect.poll(async () => (await lastPlayback(phone))?.positionSec).toBeCloseTo(12.5, 2);
    expect((await lastPlayback(phone))!.trackId).toBe(DEMO_TRACK);

    // play: the state goes out on the change and then once a second.
    await phone.evaluate(() => {
      window.__phone!.playbackStates.length = 0;
    });
    await phoneSend(phone, "playback.command", { action: "play", positionSec: null });
    await expect(stage(page)).toHaveAttribute("data-status", "playing");
    await page.waitForTimeout(3300);
    const received = await phone.evaluate(() => window.__phone!.playbackStates.filter((state) => state.status === "playing").length);
    expect(received).toBeGreaterThanOrEqual(4); // the change itself, the reply to the command, and three ticks
    expect(received).toBeLessThanOrEqual(7);

    // What a phone derives from the last message is the position the host is hearing.
    const host = await page.evaluate(() => ({
      position: window.__karaoke!.controller.engine.position(),
      serverNow: window.__karaoke!.controller.hub.serverNow(),
    }));
    const state = (await lastPlayback(phone)) as PlaybackState;
    expect(Number.isInteger(state.atServerMs)).toBe(true);
    const derived = livePosition(state, host.serverNow);
    const errorMs = Math.abs(derived - host.position) * 1000;
    console.log(`MEASURE remotePosition errorMs=${errorMs.toFixed(1)} hostPosition=${host.position.toFixed(3)}`);
    expect(errorMs).toBeLessThan(60);

    // restart
    await phoneSend(phone, "playback.command", { action: "restart", positionSec: null });
    await expect.poll(async () => (await engine(page)).renderedPosition).toBeLessThan(1.5);
    expect((await engine(page)).playing).toBe(true);

    // The mixer, through the same paths as the faders on screen.
    await phoneSend(phone, "mixer.command", { path: "stems.backing", value: 0.4 });
    await expect.poll(async () => (await engine(page)).stems.backing.target).toBe(0.4);
    await expect.poll(async () => (await lastMixer(phone))?.stems.backing).toBe(0.4);
    await phoneSend(phone, "mixer.command", { path: "micMonitor", value: false });
    await expect.poll(() => page.evaluate(() => window.__karaoke!.controller.micBus.debug().monitorGainTarget)).toBe(0);
    await expect.poll(async () => (await lastMixer(phone))?.micMonitor).toBe(false);
    await phoneSend(phone, "mixer.command", { path: "master", value: 0.5 });
    await expect.poll(async () => (await engine(page)).master.target).toBe(0.5);
    await page.getByTestId("toggle-mixer").click();
    await expect(page.getByTestId("fader-value-stems.backing")).toHaveText("40%");
    await expect(page.getByTestId("mic-monitor")).not.toBeChecked();
    await page.getByTestId("toggle-mixer").click();

    // A value out of range is clamped by the host, and the phone is told what it became.
    await phoneSend(phone, "mixer.command", { path: "stems.lead", value: 7 });
    await expect.poll(async () => (await lastMixer(phone))?.stems.lead).toBe(1);
    // A path the contract does not list never reaches the host: the hub answers with an error.
    await phoneSend(phone, "mixer.command", { path: "stems.drums", value: 0.5 });
    await expect.poll(() => phone.evaluate(() => window.__phone!.errors.map((error) => error.code))).toContain("VALIDATION_ERROR");

    // next with an empty queue ends the song; stop clears the stage.
    await phoneSend(phone, "playback.command", { action: "next", positionSec: null });
    await expect(stage(page)).toHaveAttribute("data-status", "ended");
    await phoneSend(phone, "playback.command", { action: "stop", positionSec: null });
    await expect(page.getByTestId("library")).toBeVisible();
    await expect.poll(async () => (await lastPlayback(phone))?.status).toBe("idle");
    expect((await lastPlayback(phone))!.trackId).toBeNull();

    // play with an empty stage starts the first song in the queue.
    await phoneSend(phone, "queue.command", { action: "add", trackId: DEMO_TRACK_PLAIN, queueId: null, toIndex: null });
    await expect.poll(() => page.evaluate(() => window.__karaoke!.controller.store.get().queue.length)).toBe(1);
    await phoneSend(phone, "playback.command", { action: "play", positionSec: null });
    await expect(stage(page)).toHaveAttribute("data-track-id", DEMO_TRACK_PLAIN);
    await expect(stage(page)).toHaveAttribute("data-status", "playing", { timeout: 20_000 });
    await expect.poll(async () => (await lastPlayback(phone))?.trackId).toBe(DEMO_TRACK_PLAIN);
  });
});

test.describe("remote control before Start", () => {
  test("a song started from a phone while the sound is still locked is loaded, paused, and says why", async ({ page, context }) => {
    await openPlayer(page);
    // Put the page in the state a browser is in before anyone has clicked: audio suspended.
    await page.evaluate(() => window.__karaoke!.controller.engine.ctx.suspend());
    const phone = await openPhone(context, "Remy", { mic: false });

    await phoneSend(phone, "queue.command", { action: "add", trackId: DEMO_TRACK_PLAIN, queueId: null, toIndex: null });
    await expect.poll(() => page.evaluate(() => window.__karaoke!.controller.store.get().queue.length)).toBe(1);
    await phoneSend(phone, "playback.command", { action: "play", positionSec: null });

    // The song is on stage but cannot sound yet; the phone is told it is paused, not left at "loading".
    await expect(stage(page)).toHaveAttribute("data-track-id", DEMO_TRACK_PLAIN);
    await expect(stage(page)).toHaveAttribute("data-status", "paused", { timeout: 20_000 });
    await expect.poll(async () => (await lastPlayback(phone))?.status).toBe("paused");
    await expect(page.getByTestId("toast").filter({ hasText: "Press Start on the karaoke screen first" })).toBeVisible();

    // Once the sound is unlocked, play works.
    await page.evaluate(() => window.__karaoke!.controller.engine.ctx.resume());
    await phoneSend(phone, "playback.command", { action: "play", positionSec: null });
    await expect(stage(page)).toHaveAttribute("data-status", "playing");
  });
});

test.describe("recovery", () => {
  test("after a reload the host restores the mixer, the song and the position, paused, and phones reconnect", async ({ page, context }) => {
    await openPlayer(page);
    const phone = await openPhone(context, "Ada");
    const id = await waitForMicConnected(page, phone);
    await phone.evaluate(() => window.__phone!.useVoice(330, 0.3));
    await sing(page, DEMO_TRACK);

    // A mix that differs from the defaults, and a position well into the song.
    await page.evaluate((clientId) => {
      const mixer = window.__karaoke!.controller.mixer;
      mixer.set("stems.lead", 0.5);
      mixer.set("micMaster", 0.4);
      mixer.set(`mics.${clientId}.gain`, 1.4);
      mixer.set(`mics.${clientId}.reverb`, 0.55);
    }, id);
    await page.getByTestId("seek").fill("12");
    await page.waitForTimeout(1600); // at least one once-a-second publish after the seek
    const before = (await engine(page)).renderedPosition;
    const epochBefore = await phone.evaluate(() => window.__phone!.room!.hostEpoch);
    await phone.evaluate(() => {
      window.__phone!.playbackStates.length = 0;
    });

    await page.reload();
    await expect(page.getByTestId("start-overlay")).toContainText("song from before");
    await page.getByTestId("start-button").click();

    // The song is back on stage, paused, close to where it was.
    await expect(stage(page)).toHaveAttribute("data-track-id", DEMO_TRACK);
    await expect(stage(page)).toHaveAttribute("data-status", "paused", { timeout: 20_000 });
    const restored = await engine(page);
    expect(restored.playing).toBe(false);
    expect(restored.renderedPosition).toBeGreaterThan(before - 1.7);
    expect(restored.renderedPosition).toBeLessThan(before + 0.3);
    console.log(`MEASURE reload positionBefore=${before.toFixed(2)} positionRestored=${restored.renderedPosition.toFixed(2)}`);

    // So is the mix.
    const mixer = await page.evaluate(() => window.__karaoke!.controller.store.get().mixer);
    expect(mixer.stems).toEqual({ instrumental: 1, lead: 0.5, backing: 1 });
    expect(mixer.micMaster).toBe(0.4);
    expect(restored.stems.lead.target).toBe(0.5);

    // The phone noticed the new host (hostEpoch went up), offered again, and is connected.
    await expect.poll(() => phone.evaluate(() => window.__phone!.room!.hostEpoch)).toBe(epochBefore + 1);
    await expect.poll(() => phone.evaluate(() => window.__phone!.connId)).toBe(2);
    await waitForMicConnected(page, phone);
    expect(await phone.evaluate(() => window.__phone!.hangups.some((hangup) => hangup.reason === "host_left"))).toBe(true);
    // Its strip came back the way it was left.
    await expect.poll(() => page.evaluate((clientId) => window.__karaoke!.controller.store.get().mixer.mics[clientId] ?? null, id)).toEqual({
      gain: 1.4,
      muted: false,
      reverb: 0.55,
    });

    // A fresh playback.state went out: paused, same song, the restored position.
    await expect.poll(async () => (await lastPlayback(phone))?.status).toBe("paused");
    const published = (await lastPlayback(phone))!;
    expect(published.trackId).toBe(DEMO_TRACK);
    expect(published.positionSec).toBeCloseTo(restored.renderedPosition, 2);

    // Play carries on from there.
    await page.getByTestId("play-pause").click();
    await expect(stage(page)).toHaveAttribute("data-status", "playing");
    await page.waitForTimeout(500);
    expect((await engine(page)).renderedPosition).toBeGreaterThan(restored.renderedPosition + 0.2);
  });

  test("losing the connection to the hub shows a banner; reconnecting republishes and phones come back", async ({ page, context }) => {
    await openPlayer(page);
    const phone = await openPhone(context, "Ada");
    const id = await waitForMicConnected(page, phone);
    await sing(page, DEMO_TRACK);
    await page.evaluate((clientId) => window.__karaoke!.controller.mixer.set(`mics.${clientId}.gain`, 1.3), id);
    const epochBefore = await phone.evaluate(() => window.__phone!.room!.hostEpoch);

    // The socket goes away (here: closed by hand). The song keeps playing; the screen says what is wrong.
    await page.evaluate(() => window.__karaoke!.controller.hub.close());
    await expect(page.getByTestId("connection-banner")).toContainText("Not connected");
    expect((await engine(page)).playing).toBe(true);
    // The hub told the phone the host left, and the host dropped its side of the connection too.
    await expect.poll(() => phone.evaluate(() => window.__phone!.hangups.some((hangup) => hangup.reason === "host_left"))).toBe(true);
    await expect.poll(() => page.evaluate((clientId) => window.__karaoke!.controller.mics.debug()[clientId] ?? null, id)).toBeNull();
    await phone.evaluate(() => {
      window.__phone!.playbackStates.length = 0;
    });

    await page.getByTestId("connection-banner").getByRole("button", { name: "Connect again" }).click();
    await expect(page.getByTestId("connection-banner")).toHaveCount(0);

    // Same page, so nothing is "restored": the song carried on, and its state is published again.
    expect((await engine(page)).playing).toBe(true);
    await expect.poll(async () => (await lastPlayback(phone))?.status).toBe("playing");
    expect((await lastPlayback(phone))!.trackId).toBe(DEMO_TRACK);
    // The phone sees a new host epoch, offers again, and finds its strip as it left it.
    await expect.poll(() => phone.evaluate(() => window.__phone!.room!.hostEpoch)).toBe(epochBefore + 1);
    await waitForMicConnected(page, phone);
    await expect.poll(() => page.evaluate((clientId) => window.__karaoke!.controller.store.get().mixer.mics[clientId]?.gain ?? null, id)).toBe(1.3);
  });

  test("a second karaoke screen takes over, and the first one can take it back", async ({ page, context }) => {
    await openPlayer(page);
    const second = await context.newPage();
    await openPlayer(second);

    await expect(page.getByTestId("replaced-overlay")).toBeVisible();
    await expect(page.getByTestId("replaced-overlay")).toContainText("open somewhere else");
    await expect(second.getByTestId("replaced-overlay")).toHaveCount(0);

    await page.getByRole("button", { name: "Use this screen" }).click();
    await expect(page.getByTestId("replaced-overlay")).toHaveCount(0);
    await expect(page.getByTestId("hub-status")).toHaveAttribute("data-status", "open");
    await expect(second.getByTestId("replaced-overlay")).toBeVisible();
    await second.close();
  });

  test("deleting the song that is on stage clears the stage", async ({ page, backend }) => {
    // A song of its own, so the fixtures stay untouched.
    const title = uniqueTag("E2E stage");
    const created = await backend.post(`${MOCK_URL}/api/jobs`, {
      data: { source: { kind: "youtube", url: `https://www.youtube.com/watch?v=${uniqueTag("st")}` }, title },
    });
    expect(created.status()).toBe(202);
    await openPlayer(page);
    const added = page.getByTestId("track-row").filter({ hasText: title });
    await expect(added).toBeVisible({ timeout: 30_000 });
    const trackId = (await added.getAttribute("data-track-id"))!;

    await added.getByTestId("track-sing").click();
    await expect(stage(page)).toHaveAttribute("data-status", "playing", { timeout: 20_000 });
    expect((await backend.delete(`${MOCK_URL}/api/tracks/${trackId}`)).ok()).toBe(true);

    await expect(page.getByTestId("library")).toBeVisible();
    await expect(page.getByTestId("toast").filter({ hasText: "deleted from the library" })).toBeVisible();
    expect((await engine(page)).loaded).toBe(false);
  });
});
