/**
 * Not assertions: this writes screenshots of the main screens to `test-results/screens/`
 * so the design can be reviewed without opening a browser. Runs only with SCREENSHOTS=1:
 *
 *   SCREENSHOTS=1 npx playwright test visual
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEMO_TRACK, DEMO_TRACK_PLAIN, expect, openPlayer, test, uniqueTag } from "./support/fixtures";
import { openPhone, waitForMicConnected } from "./support/phone";

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(here, "../../test-results/screens");

test.describe("screenshots", () => {
  test.skip(!process.env.SCREENSHOTS, "set SCREENSHOTS=1 to write screenshots");

  test("library", async ({ page }) => {
    await openPlayer(page);
    await page.getByTestId("add-song").click();
    const dialog = page.getByTestId("add-song-dialog");
    await dialog.getByTestId("song-url").fill(`https://www.youtube.com/watch?v=fail-oom-${uniqueTag("x")}`);
    await dialog.getByTestId("song-title").fill("Dancing Queen");
    await dialog.getByTestId("add-song-submit").click();
    await expect(page.getByTestId("job-card").first()).toHaveAttribute("data-status", "failed", { timeout: 20_000 });

    await page.getByTestId("add-song").click();
    await dialog.getByTestId("song-url").fill(`https://www.youtube.com/watch?v=${uniqueTag("ok")}`);
    await dialog.getByTestId("song-title").fill("Bohemian Rhapsody");
    await dialog.getByTestId("song-artist").fill("Queen");
    await page.screenshot({ path: path.join(OUT, "add-song.png") });
    await dialog.getByTestId("add-song-submit").click();
    await expect(page.getByTestId("job-card").first()).toHaveAttribute("data-status", "running");
    await page.waitForTimeout(1500);
    await page.screenshot({ path: path.join(OUT, "library.png") });
  });

  test("start overlay and stage", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("hub-status")).toHaveAttribute("data-status", "open");
    await page.screenshot({ path: path.join(OUT, "start.png") });
    await page.getByTestId("start-button").click();

    await page.locator(`[data-testid="track-row"][data-track-id="${DEMO_TRACK}"]`).getByTestId("track-sing").click();
    await expect(page.getByTestId("stage")).toHaveAttribute("data-status", "playing", { timeout: 20_000 });
    await page.getByTestId("play-pause").click();
    for (const [name, at] of [["stage-line", 8.2], ["stage-countdown", 2.4], ["stage-break", 17.2], ["stage-backing", 11.3], ["stage-intro", 0.4]] as const) {
      await page.getByTestId("seek").fill(String(at));
      await page.waitForTimeout(500);
      await page.screenshot({ path: path.join(OUT, `${name}.png`) });
    }
    await page.getByTestId("seek").fill("8.2");

    await page.getByTestId("toggle-mixer").click();
    await page.getByTestId("fader-stems.lead").fill("35");
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(OUT, "stage-mixer.png") });
  });

  test("microphones", async ({ page, context }) => {
    await openPlayer(page);
    const ada = await openPhone(context, "Ada");
    const bo = await openPhone(context, "Bo");
    await waitForMicConnected(page, ada);
    await waitForMicConnected(page, bo);
    await ada.evaluate(() => window.__phone!.useVoice(440, 0.25));
    await bo.evaluate(() => window.__phone!.useVoice(660, 0.05));
    await page.bringToFront();
    await page.locator(`[data-testid="track-row"][data-track-id="${DEMO_TRACK}"]`).getByTestId("track-sing").click();
    await expect(page.getByTestId("stage")).toHaveAttribute("data-status", "playing", { timeout: 20_000 });
    await page.getByTestId("seek").fill("11.2");
    await page.waitForTimeout(600);
    await page.screenshot({ path: path.join(OUT, "stage-mics.png") });
    await page.getByTestId("toggle-mixer").click();
    await page.waitForTimeout(1200);
    await page.screenshot({ path: path.join(OUT, "mixer-mics.png") });
  });

  test("queue, join and up next", async ({ page, context }) => {
    await openPlayer(page);
    const ada = await openPhone(context, "Ada");
    await waitForMicConnected(page, ada);
    const bo = await openPhone(context, "Bo", { mic: false });
    await page.bringToFront();
    await page.locator(`[data-testid="track-row"][data-track-id="${DEMO_TRACK}"]`).getByTestId("track-queue").click();
    await bo.evaluate((id) => window.__phone!.send("queue.command", { action: "add", trackId: id, queueId: null, toIndex: null }), DEMO_TRACK_PLAIN);
    await expect(page.getByTestId("queue-item")).toHaveCount(2);
    await page.waitForTimeout(2800);
    await page.screenshot({ path: path.join(OUT, "library-queue.png") });

    await page.getByTestId("join-card").click();
    await expect(page.getByTestId("join-overlay").getByTestId("join-qr").locator("img")).toBeVisible();
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(OUT, "join.png") });
    await page.keyboard.press("Escape");

    await page.locator(`[data-testid="track-row"][data-track-id="${DEMO_TRACK_PLAIN}"]`).getByTestId("track-sing").click();
    await expect(page.getByTestId("stage")).toHaveAttribute("data-status", "playing", { timeout: 20_000 });
    await page.getByTestId("seek").fill("7.4");
    await expect(page.getByTestId("up-next")).toBeVisible({ timeout: 5000 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(OUT, "stage-upnext.png") });
  });
});
