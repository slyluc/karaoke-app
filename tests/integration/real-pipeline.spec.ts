import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { HTTP_PORT } from "./playwright.config";

/**
 * The whole chain with the REAL pipeline on the GPU:
 * upload a file with pasted lyrics on the karaoke screen -> the server runs the pipeline
 * -> the finished track validates -> it plays with timed lyrics.
 *
 *   KARAOKE_PIPELINE=real npx playwright test
 *
 * The audio is the text-to-speech clip the pipeline's own tests use (speech over the synthetic
 * instrumental), so the words are known. It takes several minutes.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const CLIP = path.join(root, "pipeline", "tests", "assets", "speech_mix.flac");
const LYRICS = fs.readFileSync(path.join(root, "pipeline", "tests", "assets", "speech_lyrics.txt"), "utf-8").trim();
const HOST_URL = `http://localhost:${HTTP_PORT}`;
const TITLE = "Speech clip (real pipeline)";

interface Word {
  text: string;
  start: number;
  end: number;
}
interface TrackDoc {
  id: string;
  durationSec: number;
  audio: { stems: { backing: unknown } };
  lyrics: { status: string; source: string; lines: Array<{ text: string; start: number; end: number; words: Word[] }> };
  pitch: unknown;
  pipeline: { models: Record<string, string>; stageSec: Record<string, number>; warnings: string[] };
}

test("an uploaded file goes through the real pipeline and plays with timed lyrics", async ({ page, request }) => {
  await page.goto(HOST_URL + "/");
  await page.getByTestId("start-button").click();
  await expect(page.getByTestId("hub-status")).toHaveAttribute("data-status", "open");

  // ---- upload with pasted lyrics
  await page.getByTestId("add-song").click();
  const dialog = page.getByTestId("add-song-dialog");
  await dialog.getByTestId("source-upload").click();
  await dialog.getByTestId("song-file").setInputFiles(CLIP);
  await dialog.getByTestId("song-title").fill(TITLE);
  await dialog.getByTestId("song-lyrics").fill(LYRICS);
  await dialog.getByTestId("song-language").selectOption("en");
  const started = Date.now();
  await dialog.getByTestId("add-song-submit").click();

  // ---- the real pipeline runs: every stage shows up, then the job completes
  const card = page.getByTestId("job-card").filter({ hasText: TITLE });
  await expect(card).toHaveAttribute("data-status", "running", { timeout: 60_000 });
  await expect(card).toHaveAttribute("data-status", "completed", { timeout: 40 * 60_000 });
  const tookSec = Math.round((Date.now() - started) / 1000);

  // ---- the finished track
  const list = (await (await request.get(`${HOST_URL}/api/tracks`)).json()) as { tracks: Array<{ id: string; title: string }> };
  const summary = list.tracks.find((t) => t.title === TITLE);
  expect(summary, "the new track is in the library").toBeTruthy();
  const track = (await (await request.get(`${HOST_URL}/api/tracks/${summary!.id}`)).json()) as TrackDoc;

  console.log(
    JSON.stringify(
      {
        wallClockSec: tookSec,
        clipSec: track.durationSec,
        lyricsStatus: track.lyrics.status,
        lyricsSource: track.lyrics.source,
        lines: track.lyrics.lines.map((l) => `${l.start.toFixed(2)}-${l.end.toFixed(2)}  ${l.text}`),
        hasBacking: track.audio.stems.backing !== null,
        hasPitch: track.pitch !== null,
        models: track.pipeline.models,
        stageSec: track.pipeline.stageSec,
        warnings: track.pipeline.warnings,
      },
      null,
      2,
    ),
  );

  expect(track.lyrics.source).toBe("provided");
  expect(["aligned", "needs_review"]).toContain(track.lyrics.status);
  expect(track.lyrics.lines.map((l) => l.text)).toEqual(LYRICS.split(/\r?\n/));
  expect(track.pitch).not.toBeNull();

  // ---- the track directory passes the contract validator, audio included
  const trackDir = path.join(process.env.KARAOKE_IT_DATA_DIR!, "library", track.id);
  const python = path.join(root, "contracts", ".venv", "Scripts", "python.exe");
  const validation = execFileSync(python, ["-m", "karaoke_contracts.validate", trackDir, "--audio"], { encoding: "utf-8" });
  expect(validation.trim().endsWith("OK")).toBe(true);
  // The server deletes the pipeline's intermediates after a successful run.
  expect(fs.existsSync(path.join(trackDir, "work"))).toBe(false);

  // ---- it plays, and the first line is highlighted when its time comes
  await page.getByTestId("track-row").filter({ hasText: TITLE }).getByTestId("track-sing").click();
  await expect(page.getByTestId("stage-title")).toHaveText(TITLE);
  await expect(page.getByTestId("play-pause")).toHaveAttribute("data-status", "playing", { timeout: 30_000 });
  const first = track.lyrics.lines[0];
  await expect(page.getByTestId("lyric-main")).toContainText(first.text, { timeout: (first.start + 15) * 1000 });
});
