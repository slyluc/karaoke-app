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

  test("lyric editor", async ({ page }) => {
    // A song as the real pipeline leaves them: flagged for review, most words with low confidence.
    await page.route(`**/api/tracks/${DEMO_TRACK}`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      const body = (await response.json()) as { lyrics: { status: string; lines: Array<{ words: Array<{ confidence: number | null }> }> } };
      body.lyrics.status = "needs_review";
      let seed = 11;
      for (const line of body.lyrics.lines) {
        for (const word of line.words) {
          seed = (seed * 16807) % 2147483647;
          word.confidence = Math.round(((seed % 1000) / 1000) ** 1.5 * 100) / 100;
        }
      }
      await route.fulfill({ response, json: body });
    });
    await openPlayer(page);
    await page.screenshot({ path: path.join(OUT, "library-edit.png") });
    await page.locator(`[data-testid="track-row"][data-track-id="${DEMO_TRACK}"]`).getByTestId("track-edit").click();
    await expect(page.getByTestId("editor")).toHaveAttribute("data-phase", "ready");
    await expect(page.getByTestId("editor-preview")).toHaveAttribute("data-audio", "ready", { timeout: 20_000 });
    await page.getByTestId("editor-seek").fill("8.1");
    await page.getByTestId("editor-line").nth(1).click();
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(OUT, "editor.png") });

    await page.getByTestId("line-word").nth(3).click();
    await page.locator(".ed-keys summary").click();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(OUT, "editor-word.png") });
    await page.locator(".ed-keys summary").click();

    await page.getByTestId("tap-mode-word").click();
    await page.getByTestId("tap-start").click();
    await expect(page.getByTestId("tap-panel")).toBeVisible();
    await page.waitForTimeout(2600);
    await page.keyboard.press("Space");
    await page.waitForTimeout(450);
    await page.keyboard.press("Space");
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(OUT, "editor-tap.png") });
    await page.keyboard.press("Escape");

    await page.getByTestId("editor-paste").click();
    await page.getByTestId("paste-text").fill(["Testing one two three", "Every word should light on time"].join("\n"));
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(OUT, "editor-paste.png") });
    await page.keyboard.press("Escape");

    await page.getByTestId("editor-realign-start").click();
    await expect(page.getByTestId("editor-realign")).toBeVisible();
    await page.waitForTimeout(900);
    await page.screenshot({ path: path.join(OUT, "editor-realign.png") });
    await expect(page.getByTestId("editor-realign")).toHaveCount(0, { timeout: 20_000 });

    await page.getByTestId("line-text").first().fill("Checking one two three");
    await page.getByTestId("line-text").first().press("Enter");
    await page.getByTestId("editor-close").click();
    await expect(page.getByTestId("editor-leave-dialog")).toBeVisible();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(OUT, "editor-leave.png") });
    await page.getByTestId("editor-leave-discard").click();
    await expect(page.getByTestId("editor")).toHaveCount(0);

    await page.locator(`[data-testid="track-row"][data-track-id="${DEMO_TRACK_PLAIN}"]`).getByTestId("track-edit-invite").click();
    await expect(page.getByTestId("editor-empty")).toBeVisible();
    await page.waitForTimeout(600);
    await page.screenshot({ path: path.join(OUT, "editor-empty.png") });
  });

  test("lyric editor with a song the size of a real one", async ({ page }) => {
    // 44 lines with the confidence the real pipeline gave real singing: about 0.3 on average.
    const WORDS = ["when", "the", "night", "has", "come", "and", "land", "is", "dark", "moon", "only", "light", "we'll", "see", "no", "I", "won't", "be", "afraid", "just", "as", "long", "you", "stand", "by", "me"];
    await page.route(`**/api/tracks/${DEMO_TRACK}`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      const body = (await response.json()) as { durationSec: number; lyrics: { status: string; lines: unknown[] } };
      let seed = 5;
      const random = () => {
        seed = (seed * 16807) % 2147483647;
        return (seed % 10000) / 10000;
      };
      const lines = [];
      let t = 1.2;
      for (let i = 0; i < 44; i++) {
        const count = 3 + Math.floor(random() * 6);
        const words = [];
        for (let w = 0; w < count; w++) {
          const length = 0.06 + random() * 0.05;
          words.push({ text: WORDS[Math.floor(random() * WORDS.length)], start: Math.round(t * 1000) / 1000, end: Math.round((t + length) * 1000) / 1000, confidence: Math.round(Math.min(1, random() ** 2.2 * 1.05) * 100) / 100 });
          t += length + 0.01;
        }
        lines.push({ id: `l${i + 1}`, start: words[0].start, end: words[words.length - 1].end, text: words.map((word) => word.text).join(" "), words });
        t += 0.05 + (i % 11 === 10 ? 1.5 : 0);
      }
      body.lyrics.status = "needs_review";
      body.lyrics.lines = lines;
      await route.fulfill({ response, json: body });
    });
    await openPlayer(page);
    await page.locator(`[data-testid="track-row"][data-track-id="${DEMO_TRACK}"]`).getByTestId("track-edit").click();
    await expect(page.getByTestId("editor-preview")).toHaveAttribute("data-audio", "ready", { timeout: 20_000 });
    await page.getByTestId("editor-next-unsure").click();
    await page.getByTestId("editor-next-unsure").click();
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(OUT, "editor-long.png") });
  });
});
