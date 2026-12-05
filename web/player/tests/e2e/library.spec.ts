import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { DEMO_TRACK, DEMO_TRACK_PLAIN, expect, openPlayer, test, uniqueTag } from "./support/fixtures";

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_AUDIO = path.resolve(here, "../../../../contracts/fixtures/audio/demo_mix.flac");

async function addByLink(page: Page, url: string, title: string): Promise<void> {
  await page.getByTestId("add-song").click();
  const dialog = page.getByTestId("add-song-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByTestId("song-url").fill(url);
  await dialog.getByTestId("song-title").fill(title);
  await dialog.getByTestId("add-song-submit").click();
  await expect(dialog).toBeHidden();
}

function jobCard(page: Page, title: string) {
  return page.getByTestId("job-card").filter({ hasText: title });
}

test.describe("library", () => {
  test("lists the songs from the server with their badges", async ({ page }) => {
    await openPlayer(page);

    const demo = page.locator(`[data-testid="track-row"][data-track-id="${DEMO_TRACK}"]`);
    await expect(demo).toBeVisible();
    await expect(demo.getByTestId("track-title")).toHaveText("Demo song (synthetic)");
    await expect(demo).toContainText("The Test Tones");
    await expect(demo).toContainText("0:32");
    await expect(demo.getByTestId("track-lyrics-badge")).toHaveCount(0);

    const plain = page.locator(`[data-testid="track-row"][data-track-id="${DEMO_TRACK_PLAIN}"]`);
    await expect(plain.getByTestId("track-lyrics-badge")).toHaveText("No lyrics");
    await expect(plain).toContainText("No backing vocals");

    await expect(page.getByTestId("track-count")).toHaveText("2");
  });

  test("a pasted link is processed with live progress and lands in the library", async ({ page }) => {
    await openPlayer(page);
    const title = uniqueTag("E2E link");
    await addByLink(page, `https://www.youtube.com/watch?v=${uniqueTag("ok")}`, title);

    const card = jobCard(page, title);
    await expect(card).toBeVisible();
    await expect(card).toHaveAttribute("data-status", "running");

    // The stage name and the overall bar both move while the job runs.
    await expect(card.getByTestId("job-status")).toContainText("Getting the song");
    const bar = card.getByRole("progressbar");
    const first = Number(await bar.getAttribute("aria-valuenow"));
    await expect(card.getByTestId("job-status")).toContainText("Separating the vocals from the music");
    await expect(card.getByTestId("job-status")).toContainText(/step \d of 6/);
    await expect.poll(async () => Number(await bar.getAttribute("aria-valuenow"))).toBeGreaterThan(Math.max(first, 20));

    await expect(card).toHaveAttribute("data-status", "completed", { timeout: 30_000 });
    await expect(card.getByTestId("job-status")).toHaveText("Ready in the library");

    // tracks.changed refreshed the list without a reload.
    const row = page.getByTestId("track-row").filter({ hasText: title });
    await expect(row).toBeVisible();
    await expect(row).toContainText("New");
    await expect(page.getByTestId("track-count")).toHaveText("3");
  });

  test("a failed download explains itself in plain words", async ({ page }) => {
    await openPlayer(page);
    const title = uniqueTag("E2E gone");
    await addByLink(page, `https://www.youtube.com/watch?v=fail-download-${uniqueTag("x")}`, title);

    const card = jobCard(page, title);
    await expect(card).toHaveAttribute("data-status", "failed", { timeout: 20_000 });
    await expect(card.getByTestId("job-status")).toHaveText("This video can't be downloaded.");
    await expect(card.getByTestId("job-error")).toContainText("This video is not available.");
    await expect(card.getByTestId("job-error")).toContainText("upload the audio file instead");
    await expect(card.getByRole("progressbar")).toHaveCount(0);

    await card.getByTestId("job-dismiss").click();
    await expect(card).toHaveCount(0);
  });

  test("an out-of-memory failure can be retried", async ({ page }) => {
    await openPlayer(page);
    const title = uniqueTag("E2E oom");
    await addByLink(page, `https://www.youtube.com/watch?v=fail-oom-${uniqueTag("x")}`, title);

    const card = jobCard(page, title);
    await expect(card).toHaveAttribute("data-status", "failed", { timeout: 20_000 });
    await expect(card.getByTestId("job-status")).toHaveText("The graphics card ran out of memory.");
    const failedId = await card.getAttribute("data-job-id");

    await card.getByTestId("job-retry").click();
    // The retry is a new job: the failed card is replaced by a fresh one that starts over.
    await expect(page.locator(`[data-testid="job-card"][data-job-id="${failedId}"]`)).toHaveCount(0);
    const retried = jobCard(page, title);
    await expect(retried).toHaveCount(1);
    await expect(retried).toHaveAttribute("data-status", /queued|running/);
    expect(await retried.getAttribute("data-job-id")).not.toBe(failedId);
  });

  test("a running job can be cancelled", async ({ page }) => {
    await openPlayer(page);
    const title = uniqueTag("E2E hang");
    await addByLink(page, `https://www.youtube.com/watch?v=hang-${uniqueTag("x")}`, title);

    const card = jobCard(page, title);
    await expect(card).toHaveAttribute("data-status", "running");
    await expect(card.getByTestId("job-status")).toContainText("Separating the vocals");
    await card.getByTestId("job-cancel").click();
    await expect(card).toHaveAttribute("data-status", "cancelled");
    await expect(card.getByTestId("job-status")).toHaveText("Cancelled");
    await expect(card.getByTestId("job-retry")).toBeVisible();
  });

  test("an uploaded file with pasted lyrics becomes a job", async ({ page }) => {
    await openPlayer(page);
    const title = uniqueTag("E2E upload");
    await page.getByTestId("add-song").click();
    const dialog = page.getByTestId("add-song-dialog");
    await dialog.getByTestId("source-upload").click();
    await dialog.getByTestId("song-file").setInputFiles(SAMPLE_AUDIO);
    await expect(dialog).toContainText("demo_mix.flac");
    await dialog.getByTestId("song-title").fill(title);
    await dialog.getByTestId("song-lyrics").fill("Testing one two three\nEvery word should light on time");
    await dialog.getByTestId("song-language").selectOption("en");
    // The online lyric lookup is opt-in and starts switched off.
    await expect(dialog.getByTestId("song-lrclib")).not.toBeChecked();

    const posted = page.waitForRequest((request) => request.url().endsWith("/api/jobs") && request.method() === "POST");
    await dialog.getByTestId("add-song-submit").click();
    const body = (await posted).postDataJSON() as {
      source: { kind: string; uploadId: string };
      lyricsText: string;
      language: string;
      options: { useLrclib: boolean };
    };
    expect(body.source.kind).toBe("upload");
    expect(body.source.uploadId).toMatch(/^upl_[0-9a-z]{12}$/);
    expect(body.lyricsText).toContain("Every word should light on time");
    expect(body.language).toBe("en");
    expect(body.options.useLrclib).toBe(false);

    await expect(dialog).toBeHidden();
    await expect(jobCard(page, title)).toHaveAttribute("data-status", /queued|running/);
  });

  test("the form refuses something that is not a link", async ({ page }) => {
    await openPlayer(page);
    await page.getByTestId("add-song").click();
    const dialog = page.getByTestId("add-song-dialog");
    await dialog.getByTestId("song-url").fill("not a link");
    await dialog.getByTestId("add-song-submit").click();
    await expect(dialog.getByTestId("add-song-error")).toContainText("doesn't look like a link");
    await expect(dialog).toBeVisible();
  });

  test("a song is deleted only after confirming", async ({ page }) => {
    await openPlayer(page);
    const title = uniqueTag("E2E delete");
    await addByLink(page, `https://www.youtube.com/watch?v=${uniqueTag("del")}`, title);
    const row = page.getByTestId("track-row").filter({ hasText: title });
    await expect(row).toBeVisible({ timeout: 30_000 });

    await row.getByTestId("track-delete").click();
    const confirm = page.getByTestId("delete-dialog");
    await expect(confirm).toContainText(title);
    await confirm.getByRole("button", { name: "Keep it" }).click();
    await expect(confirm).toBeHidden();
    await expect(row).toBeVisible();

    await row.getByTestId("track-delete").click();
    await page.getByTestId("delete-dialog").getByTestId("confirm-yes").click();
    await expect(row).toHaveCount(0);
    await expect(page.getByTestId("track-count")).toHaveText("2");
  });
});
