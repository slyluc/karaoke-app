/**
 * Smoke test of the production build (`npm run test:build`): the bundle the real server
 * will host at "/" loads, talks to the hub, plays a song and can load its audio worklet.
 */
import { DEMO_TRACK, expect, openPlayer, test } from "./support/fixtures";

test("the built app loads, plays the demo song and has its noise gate", async ({ page }) => {
  const failed: string[] = [];
  page.on("requestfailed", (request) => failed.push(request.url()));
  page.on("response", (response) => {
    // TV access (/api/tv) belongs to the real server; the mock hub answers 404 and the TV button stays hidden.
    if (response.status() === 404 && new URL(response.url()).pathname === "/api/tv") return;
    if (response.status() >= 400) failed.push(`${response.status()} ${response.url()}`);
  });

  await openPlayer(page);
  await expect(page.getByTestId("track-count")).toHaveText("2");

  await page.locator(`[data-testid="track-row"][data-track-id="${DEMO_TRACK}"]`).getByTestId("track-sing").click();
  await expect(page.getByTestId("stage")).toHaveAttribute("data-status", "playing", { timeout: 20_000 });
  await page.getByTestId("seek").fill("7.6");
  await expect(page.locator('[data-testid="lyric-main"] .lw[data-state="active"]')).toHaveText(/word|should/);

  // The worklet file is a separate asset of the build: make sure it was found and registered.
  await page.evaluate(() => window.__karaoke!.controller.micBus.ready);
  expect(await page.evaluate(() => window.__karaoke!.controller.micBus.debug().gateAvailable)).toBe(true);
  expect(failed).toEqual([]);
});
