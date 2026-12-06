import type { Page } from "@playwright/test";
import { DEMO_TRACK, DEMO_TRACK_PLAIN, expect, openPlayer, test } from "./support/fixtures";
import { openPhone, phoneId } from "./support/phone";

const row = (page: Page, trackId: string) => page.locator(`[data-testid="track-row"][data-track-id="${trackId}"]`);
const stage = (page: Page) => page.getByTestId("stage");

async function sing(page: Page, trackId: string): Promise<void> {
  await row(page, trackId).getByTestId("track-sing").click();
  await expect(stage(page)).toHaveAttribute("data-status", "playing", { timeout: 20_000 });
}

const seek = (page: Page, positionSec: number) => page.evaluate((p) => window.__karaoke!.controller.playback.seek(p), positionSec);
const position = (page: Page) => page.evaluate(() => window.__karaoke!.controller.engine.position());
const scoring = (page: Page) => page.evaluate(() => window.__karaoke!.controller.scoring.debug());
const updateFor = (phone: Page, lineId: string) => phone.evaluate((id) => window.__phone!.scoreUpdates.filter((u) => u.lineId === id).at(-1) ?? null, lineId);

test.describe("scoring", () => {
  test("a phone singing the melody scores high, a wrong melody scores low, and score.final ranks at the end", async ({ page, context }) => {
    test.setTimeout(90_000);
    await openPlayer(page);
    // A phone without a microphone connection: pitch only, as a score-only phone.
    const phone = await openPhone(context, "Ada", { mic: false });
    const id = await phoneId(phone);

    await sing(page, DEMO_TRACK);
    await expect.poll(() => scoring(page).then((d) => d.reference)).toBe("ready");
    await seek(page, 9.6);
    await phone.evaluate((trackId) => window.__phone!.sing(trackId, "reference"), DEMO_TRACK);

    // Line l3 (10.5 .. 12.45 s) sung on the reference melody.
    await expect.poll(() => updateFor(phone, "l3"), { timeout: 15_000 }).not.toBeNull();
    const l3 = (await updateFor(phone, "l3"))!;
    expect(l3).toMatchObject({ trackId: DEMO_TRACK, clientId: id, streak: 1 });
    expect(l3.linePct).toBeGreaterThan(0.85);
    expect(l3.points).toBe(Math.round(l3.linePct * 1000));
    expect(l3.total).toBe(l3.points);

    // The score is on the stage next to the singer.
    const badge = page.locator(`[data-testid="mic-chip"][data-client-id="${id}"] [data-testid="score-badge"]`);
    await expect(badge).toHaveAttribute("data-total", String(l3.total));

    // Line l4 (13.5 .. 15.45 s) sung a fourth off the melody.
    await phone.evaluate(() => window.__phone!.setSingMode("wrong"));
    await expect.poll(() => updateFor(phone, "l4"), { timeout: 15_000 }).not.toBeNull();
    const l4 = (await updateFor(phone, "l4"))!;
    expect(l4.linePct).toBeLessThan(0.3);
    expect(l4.streak).toBe(0);
    expect(l4.total).toBe(l3.points + l4.points);

    // Something waiting in the queue: the results card comes first, then "up next".
    await page.evaluate((trackId) => window.__karaoke!.controller.queue.add(trackId), DEMO_TRACK_PLAIN);
    await expect.poll(() => page.evaluate(() => window.__karaoke!.controller.store.get().queue.length)).toBe(1);

    // The last line (28.5 .. 30.65 s) right again, then the song ends at 32 s.
    await phone.evaluate(() => window.__phone!.setSingMode("reference"));
    await seek(page, 27.6);
    await expect.poll(() => updateFor(phone, "l7"), { timeout: 15_000 }).not.toBeNull();
    const l7 = (await updateFor(phone, "l7"))!;
    expect(l7.linePct).toBeGreaterThan(0.85);
    // Lines that were skipped by the seek (l5, l6) were not scored.
    expect(await updateFor(phone, "l5")).toBeNull();
    expect(await updateFor(phone, "l6")).toBeNull();

    await expect.poll(() => phone.evaluate(() => window.__phone!.scoreFinals.length), { timeout: 15_000 }).toBe(1);
    const final = (await phone.evaluate(() => window.__phone!.scoreFinals[0]))!;
    expect(final.trackId).toBe(DEMO_TRACK);
    expect(final.results).toHaveLength(1);
    expect(final.results[0]).toMatchObject({ clientId: id, name: "Ada", rank: 1, total: l3.points + l4.points + l7.points });
    expect(final.results[0].accuracyPct).toBeGreaterThan(0.4);
    expect(final.results[0].accuracyPct).toBeLessThan(0.9);

    const card = page.getByTestId("results-card");
    await expect(card).toBeVisible();
    await expect(card.getByTestId("results-row")).toHaveCount(1);
    await expect(card.getByTestId("results-row")).toContainText("Ada");
    await expect(card.getByTestId("results-total")).toHaveText((l3.points + l4.points + l7.points).toLocaleString("en-US"));
    await expect(page.getByTestId("up-next")).toHaveCount(0);
    // After a few seconds the next song is announced, and the card makes room for it.
    await expect(page.getByTestId("up-next")).toBeVisible({ timeout: 12_000 });
    await expect(card).toHaveCount(0);
    console.log(`MEASURE scoring l3=${l3.linePct} l4=${l4.linePct} l7=${l7.linePct} accuracy=${final.results[0].accuracyPct} total=${final.results[0].total}`);
    await phone.evaluate(() => window.__phone!.stopSinging());
  });

  test("with scoring switched off nothing is scored or published", async ({ page, context }) => {
    await openPlayer(page);
    const phone = await openPhone(context, "Bo", { mic: false });
    await page.getByTestId("toggle-mixer").click();
    const toggle = page.getByTestId("scoring-enabled");
    await expect(toggle).toBeChecked();
    await page.getByTestId("scoring-section").getByText("Score the singers").click();
    await expect(toggle).not.toBeChecked();
    await expect(page.getByTestId("scoring-tolerance")).toHaveCount(0);
    await page.getByRole("button", { name: "Close the mixer" }).click();

    await sing(page, DEMO_TRACK);
    await seek(page, 9.6);
    await phone.evaluate((trackId) => window.__phone!.sing(trackId, "reference"), DEMO_TRACK);
    await expect.poll(() => position(page), { timeout: 15_000 }).toBeGreaterThan(13.4);
    await page.waitForTimeout(400);
    expect(await phone.evaluate(() => window.__phone!.scoreUpdates.length)).toBe(0);
    const debug = await scoring(page);
    expect(debug.framesIn).toBeGreaterThan(0);
    expect(debug.framesUsed).toBe(0);
    expect(debug.published).toEqual({ updates: 0, finals: 0 });
    await expect(page.getByTestId("score-badge")).toHaveCount(0);

    // Still off after a reload: it is a setting of this screen.
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("karaoke.player.scoring") ?? "{}").enabled)).toBe(false);
    await phone.evaluate(() => window.__phone!.stopSinging());
  });

  test("a song without a melody says plainly that it is not scored", async ({ page, context }) => {
    await openPlayer(page);
    const phone = await openPhone(context, "Cy", { mic: false });
    await sing(page, DEMO_TRACK_PLAIN);
    await expect(page.getByTestId("no-scoring")).toBeVisible();
    await expect(page.getByTestId("no-scoring")).toHaveText("No scores for this song");
    expect((await scoring(page)).reference).toBe("no_pitch");
    // Frames sent anyway are ignored.
    await phone.evaluate((trackId) => window.__phone!.sing(trackId, "reference"), DEMO_TRACK);
    await page.waitForTimeout(1500);
    expect((await scoring(page)).framesUsed).toBe(0);
    await phone.evaluate(() => window.__phone!.stopSinging());
  });
});
