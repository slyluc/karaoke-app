import type { Page } from "@playwright/test";
import { DEMO_TRACK, DEMO_TRACK_PLAIN, MOCK_URL, expect, openPlayer, test } from "./support/fixtures";

async function singPaused(page: Page, trackId: string): Promise<void> {
  await page.locator(`[data-testid="track-row"][data-track-id="${trackId}"]`).getByTestId("track-sing").click();
  await expect(page.getByTestId("stage")).toHaveAttribute("data-status", "playing", { timeout: 20_000 });
  await page.getByTestId("play-pause").click();
  await expect(page.getByTestId("stage")).toHaveAttribute("data-status", "paused");
}

const seek = (page: Page, seconds: number) => page.getByTestId("seek").fill(String(seconds));
const lyrics = (page: Page) => page.getByTestId("lyrics");
const mainLine = (page: Page) => page.getByTestId("lyric-main");
const activeWord = (page: Page) => page.locator('[data-testid="lyric-main"] .lw[data-state="active"]');

test.describe("karaoke screen", () => {
  test("the highlighted word matches the fixture's timings at sampled positions", async ({ page }) => {
    await openPlayer(page);
    await singPaused(page, DEMO_TRACK);

    const samples: Array<[number, string, string]> = [
      [4.2, "Testing", "Testing one two three"],
      [4.6, "one", "Testing one two three"],
      [7.6, "word", "Every word should light on time"],
      [8.8, "time", "Every word should light on time"],
      [11.6, "join", "Backing voices join in here"],
      [14.8, "by", "Singing softly side by side"],
      [23.3, "we", "After the break we sing again"],
      [26.5, "hear", "Slide the faders hear them change"],
      [30.0, "line", "This is the final line"],
    ];
    for (const [t, word, line] of samples) {
      await seek(page, t);
      await expect(activeWord(page), `at ${t} s`).toHaveText(word);
      await expect(mainLine(page)).toHaveText(line);
    }

    // The wipe inside a line: words before are fully sung, the active one partly, the rest untouched.
    await seek(page, 8.1); // "light" runs 8.0 - 8.45
    await expect(activeWord(page)).toHaveText("light");
    const states = await mainLine(page)
      .locator(".lw")
      .evaluateAll((words) => words.map((w) => ({ text: w.textContent, state: (w as HTMLElement).dataset.state, p: (w as HTMLElement).dataset.p })));
    expect(states.map((s) => s.state)).toEqual(["done", "done", "done", "active", "todo", "todo"]);
    expect(states[0].p).toBe("100.0%");
    expect(parseFloat(states[3].p!)).toBeCloseTo(22.2, 0);
    expect(states[5].p).toBe("0.0%");

    // The next line waits, dimmer, underneath.
    await expect(page.getByTestId("lyric-next")).toHaveText("Backing voices join in here");
    // Title, artist, elapsed and total time are on the screen.
    await expect(page.getByTestId("stage-title")).toHaveText("Demo song (synthetic)");
    await expect(page.getByTestId("stage-clock")).toHaveText("0:08 / 0:32");
  });

  test("while the song plays, the highlight follows the audio clock", async ({ page, backend }) => {
    const track = (await (await backend.get(`${MOCK_URL}/api/tracks/${DEMO_TRACK}`)).json()) as {
      lyrics: { lines: Array<{ id: string; words: Array<{ text: string; start: number; end: number }> }> };
    };
    await openPlayer(page);
    await singPaused(page, DEMO_TRACK);
    await seek(page, 6.8);
    await page.getByTestId("play-pause").click();
    await expect(page.getByTestId("stage")).toHaveAttribute("data-status", "playing");

    // Sample the engine's heard position and the word the screen highlights in the same instant.
    const samples = await page.evaluate(async () => {
      const engine = window.__karaoke!.controller.engine;
      const rows: Array<{ position: number; word: string | null; lineId: string | null }> = [];
      const end = performance.now() + 2800;
      while (performance.now() < end) {
        await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
        const main = document.querySelector<HTMLElement>('[data-testid="lyric-main"]');
        const active = main?.querySelector<HTMLElement>('.lw[data-state="active"]');
        rows.push({ position: engine.position(), word: active?.textContent ?? null, lineId: main?.dataset.lineId ?? null });
      }
      return rows;
    });

    const words = track.lyrics.lines.flatMap((line) => line.words.map((word) => ({ ...word, lineId: line.id })));
    // One animation frame of slack either side of a word boundary.
    const SLACK = 0.035;
    let highlighted = 0;
    const seen = new Set<string>();
    for (const sample of samples) {
      if (!sample.word) continue;
      highlighted += 1;
      seen.add(sample.word);
      const match = words.some(
        (word) => word.text === sample.word && word.lineId === sample.lineId && sample.position >= word.start - SLACK && sample.position <= word.end + SLACK,
      );
      expect(match, `"${sample.word}" highlighted at ${sample.position.toFixed(3)} s`).toBe(true);
    }
    expect(highlighted).toBeGreaterThan(40);
    // 6.8 s to about 9.6 s covers the whole second line.
    for (const word of ["Every", "word", "should", "light", "on", "time"]) expect(seen, word).toContain(word);
    console.log(`MEASURE lyricFollow samples=${samples.length} highlighted=${highlighted}`);
  });

  test("it counts in after silence and marks the instrumental break", async ({ page }) => {
    await openPlayer(page);
    await singPaused(page, DEMO_TRACK);

    // Intro: the title, no lyric line yet.
    await seek(page, 0.5);
    await expect(lyrics(page)).toHaveAttribute("data-phase", "intro");
    await expect(page.getByTestId("titlecard")).toContainText("Demo song (synthetic)");
    await expect(mainLine(page)).toHaveCount(0);

    // Three seconds before the first line: the line comes up, unsung, with the countdown.
    await seek(page, 1.5);
    await expect(lyrics(page)).toHaveAttribute("data-phase", "countdown");
    await expect(lyrics(page)).toHaveAttribute("data-countdown", "3");
    await expect(mainLine(page)).toHaveText("Testing one two three");
    await expect(activeWord(page)).toHaveCount(0);
    await expect(page.getByTestId("countdown")).toBeVisible();
    await seek(page, 2.5);
    await expect(lyrics(page)).toHaveAttribute("data-countdown", "2");
    await seek(page, 3.6);
    await expect(lyrics(page)).toHaveAttribute("data-countdown", "1");
    const dots = await page
      .getByTestId("countdown")
      .locator("span")
      .evaluateAll((spans) => spans.map((s) => Number((s as HTMLElement).style.getPropertyValue("--life"))));
    expect(dots.filter((life) => life > 0)).toHaveLength(1);

    // A short breath between two lines: the next line is up already, without a countdown.
    await seek(page, 6.4);
    await expect(lyrics(page)).toHaveAttribute("data-phase", "gap");
    await expect(lyrics(page)).toHaveAttribute("data-countdown", "");
    await expect(mainLine(page)).toHaveText("Every word should light on time");
    await expect(page.getByTestId("countdown")).toBeHidden();

    // The instrumental break (15.5 s - 22 s).
    await seek(page, 16);
    await expect(lyrics(page)).toHaveAttribute("data-phase", "break");
    await expect(page.getByTestId("break-indicator")).toContainText("Instrumental");
    await expect(page.getByTestId("break-indicator")).toContainText("Singing again in 0:06");
    await expect(page.getByTestId("lyric-next")).toHaveText("After the break we sing again");
    await expect(mainLine(page)).toHaveCount(0);

    // ...and the count back in.
    await seek(page, 19.4);
    await expect(lyrics(page)).toHaveAttribute("data-phase", "countdown");
    await expect(lyrics(page)).toHaveAttribute("data-countdown", "3");
    await expect(mainLine(page)).toHaveText("After the break we sing again");
    await expect(page.getByTestId("break-indicator")).toHaveCount(0);

    // After the last line.
    await seek(page, 31.2);
    await expect(lyrics(page)).toHaveAttribute("data-phase", "outro");
  });

  test("the lyric timing can be nudged, and the nudge is saved with the song", async ({ page, backend }) => {
    const before = (await (await backend.get(`${MOCK_URL}/api/tracks/${DEMO_TRACK}`)).json()) as { lyrics: { revision: number; offsetMs: number } };
    expect(before.lyrics.offsetMs).toBe(0);

    await openPlayer(page);
    await singPaused(page, DEMO_TRACK);
    await seek(page, 7.52); // "word" started 20 ms ago
    await expect(activeWord(page)).toHaveText("word");
    await expect(page.getByTestId("offset-value")).toHaveText("on time");

    // Lyrics 100 ms later: at the same song position the wipe has not reached "word" yet.
    await page.getByTestId("offset-later").click();
    await page.getByTestId("offset-later").click();
    await expect(page.getByTestId("offset-value")).toHaveText("0.10 s later");
    await expect(activeWord(page)).toHaveText("Every");

    // Saved through PUT /api/tracks/{id}/lyrics (one request for both clicks).
    await expect
      .poll(async () => ((await (await backend.get(`${MOCK_URL}/api/tracks/${DEMO_TRACK}`)).json()) as typeof before).lyrics.offsetMs)
      .toBe(100);
    const saved = (await (await backend.get(`${MOCK_URL}/api/tracks/${DEMO_TRACK}`)).json()) as typeof before;
    expect(saved.lyrics.revision).toBe(before.lyrics.revision + 1);
    await expect(page.getByTestId("offset-value")).toHaveAttribute("data-saving", "false");

    // It comes back with the song.
    await page.evaluate(() => window.__karaoke!.controller.playback.stop());
    await expect(page.getByTestId("library")).toBeVisible();
    await singPaused(page, DEMO_TRACK);
    await expect(page.getByTestId("offset-value")).toHaveText("0.10 s later");
    await seek(page, 7.52);
    await expect(activeWord(page)).toHaveText("Every");

    // The keyboard nudges too: "[" is earlier.
    await page.locator("body").press("[");
    await page.locator("body").press("[");
    await page.locator("body").press("[");
    await expect(page.getByTestId("offset-value")).toHaveText("0.05 s earlier");
    await expect(activeWord(page)).toHaveText("word");
    await expect
      .poll(async () => ((await (await backend.get(`${MOCK_URL}/api/tracks/${DEMO_TRACK}`)).json()) as typeof before).lyrics.offsetMs)
      .toBe(-50);
  });

  test("a song without lyrics still plays, with a note instead of words", async ({ page }) => {
    await openPlayer(page);
    await singPaused(page, DEMO_TRACK_PLAIN);
    await expect(lyrics(page)).toHaveAttribute("data-phase", "none");
    await expect(page.getByTestId("titlecard-note")).toContainText("no lyrics");
    await expect(page.getByTestId("stage-lyrics-badge")).toHaveText("No lyrics");
    await expect(page.getByTestId("offset-control")).toHaveCount(0);
    await expect(page.getByTestId("stage-clock")).toContainText("/ 0:08");
  });

  test("lyrics that need review get a small badge", async ({ page }) => {
    // The mock has no such track, so one field of the demo track is changed on its way to the page.
    await page.route(`**/api/tracks/${DEMO_TRACK}`, async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { lyrics: { status: string } };
      body.lyrics.status = "needs_review";
      await route.fulfill({ response, json: body });
    });
    await openPlayer(page);
    await singPaused(page, DEMO_TRACK);
    await expect(page.getByTestId("stage-lyrics-badge")).toHaveText("Lyrics may be off");
    await seek(page, 4.2);
    await expect(activeWord(page)).toHaveText("Testing");
  });
});
