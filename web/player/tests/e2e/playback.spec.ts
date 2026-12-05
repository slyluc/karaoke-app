import type { Page } from "@playwright/test";
import { DEMO_TRACK, DEMO_TRACK_PLAIN, MOCK_URL, expect, openPlayer, test } from "./support/fixtures";

type StemName = "instrumental" | "lead" | "backing";

async function sing(page: Page, trackId: string): Promise<void> {
  await page.locator(`[data-testid="track-row"][data-track-id="${trackId}"]`).getByTestId("track-sing").click();
  await expect(page.getByTestId("stage")).toHaveAttribute("data-status", "playing", { timeout: 20_000 });
}

function debug(page: Page) {
  return page.evaluate(() => window.__karaoke!.controller.engine.debug());
}

/** Largest level of a stem (after its fader) seen during `ms` milliseconds. */
function peakLevel(page: Page, stem: StemName, ms: number): Promise<number> {
  return page.evaluate(
    async ({ stem, ms }) => {
      const engine = window.__karaoke!.controller.engine;
      let max = 0;
      const end = performance.now() + ms;
      while (performance.now() < end) {
        max = Math.max(max, engine.stemLevel(stem).rms);
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      return max;
    },
    { stem, ms },
  );
}

async function setFader(page: Page, path: string, percent: number): Promise<void> {
  await page.getByTestId(`fader-${path}`).fill(String(percent));
}

test.describe("playback", () => {
  test("the demo track plays, the position follows the audio clock, pause and seek work", async ({ page }) => {
    await openPlayer(page);
    await sing(page, DEMO_TRACK);
    await expect(page.getByTestId("stage-title")).toHaveText("Demo song (synthetic)");
    await expect(page.getByTestId("stage-artist")).toContainText("The Test Tones");
    await expect(page.getByTestId("duration")).toHaveText("0:32");

    const first = await debug(page);
    expect(first.contextState).toBe("running");
    expect(first.playing).toBe(true);
    expect(first.duration).toBeCloseTo(32, 1);

    // Three stems, the same length, started on the same audio-clock instant at the same offset.
    expect(first.stems.instrumental.present && first.stems.lead.present && first.stems.backing.present).toBe(true);
    expect(first.stems.lead.frames).toBe(first.stems.instrumental.frames);
    expect(first.stems.backing.frames).toBe(first.stems.instrumental.frames);
    expect(first.lastStart).toHaveLength(3);
    expect(new Set(first.lastStart!.map((s) => s.when)).size).toBe(1);
    expect(new Set(first.lastStart!.map((s) => s.offset)).size).toBe(1);

    // The position advances with the audio clock, one second per second.
    await page.waitForTimeout(1500);
    const second = await debug(page);
    const clockDelta = second.currentTime - first.currentTime;
    expect(clockDelta).toBeGreaterThan(1.2);
    expect(second.renderedPosition - first.renderedPosition).toBeCloseTo(clockDelta, 1);
    // What is heard trails what is rendered by the output latency, never leads it.
    expect(second.heardPosition).toBeLessThanOrEqual(second.renderedPosition);
    expect(second.renderedPosition - second.heardPosition).toBeLessThan(0.5);
    await expect(page.getByTestId("elapsed")).not.toHaveText("0:00");

    // Pause holds the position.
    await page.getByTestId("play-pause").click();
    await expect(page.getByTestId("stage")).toHaveAttribute("data-status", "paused");
    const paused = await debug(page);
    await page.waitForTimeout(400);
    expect((await debug(page)).renderedPosition).toBe(paused.renderedPosition);

    // Seek while paused, then play from there.
    await page.getByTestId("seek").fill("20");
    expect((await debug(page)).renderedPosition).toBeCloseTo(20, 2);
    await page.getByTestId("play-pause").click();
    await expect(page.getByTestId("stage")).toHaveAttribute("data-status", "playing");
    await page.waitForTimeout(600);
    const resumed = await debug(page);
    expect(resumed.renderedPosition).toBeGreaterThan(20.3);
    expect(resumed.renderedPosition).toBeLessThan(21.5);
    await expect(page.getByTestId("elapsed")).toHaveText(/0:2[01]/);

    // Seek while playing keeps playing.
    await page.getByTestId("seek").fill("5");
    await page.waitForTimeout(300);
    const jumped = await debug(page);
    expect(jumped.playing).toBe(true);
    expect(jumped.renderedPosition).toBeGreaterThan(5.1);
    expect(jumped.renderedPosition).toBeLessThan(6);
  });

  test("each fader changes only its own stem", async ({ page }) => {
    await openPlayer(page);
    await sing(page, DEMO_TRACK);
    await page.getByTestId("toggle-mixer").click();
    await expect(page.getByTestId("mixer-panel")).toBeVisible();

    // Default mix of the brief.
    const start = await debug(page);
    expect(start.stems.instrumental.target).toBe(1);
    expect(start.stems.lead.target).toBe(0);
    expect(start.stems.backing.target).toBe(1);

    // Lines 3 and 4 (10.5 s - 15.45 s) have all three stems sounding.
    const rewind = () => page.getByTestId("seek").fill("10.4");

    // With the lead fader at zero nothing of the lead stem gets through, the others do.
    await rewind();
    expect(await peakLevel(page, "lead", 1500)).toBeLessThan(1e-4);
    await rewind();
    expect(await peakLevel(page, "instrumental", 1200)).toBeGreaterThan(0.01);
    await rewind();
    expect(await peakLevel(page, "backing", 1500)).toBeGreaterThan(0.01);

    // Raise the lead: its gain moves, the other two stay exactly where they were.
    await setFader(page, "stems.lead", 60);
    await expect(page.getByTestId("fader-value-stems.lead")).toHaveText("60%");
    await expect.poll(async () => (await debug(page)).stems.lead.gain).toBeCloseTo(0.6, 2);
    const raised = await debug(page);
    expect(raised.stems.lead.target).toBe(0.6);
    expect(raised.stems.instrumental.gain).toBe(1);
    expect(raised.stems.backing.gain).toBe(1);
    await rewind();
    expect(await peakLevel(page, "lead", 1500)).toBeGreaterThan(0.01);

    // Pull the music out: silence on that stem only.
    await setFader(page, "stems.instrumental", 0);
    await expect.poll(async () => (await debug(page)).stems.instrumental.gain).toBeLessThan(1e-4);
    const muted = await debug(page);
    expect(muted.stems.lead.gain).toBeCloseTo(0.6, 2);
    expect(muted.stems.backing.gain).toBe(1);
    await rewind();
    expect(await peakLevel(page, "instrumental", 1200)).toBeLessThan(1e-4);
    await rewind();
    expect(await peakLevel(page, "backing", 1500)).toBeGreaterThan(0.01);

    // Backing and overall volume have their own faders too.
    await setFader(page, "stems.backing", 25);
    await setFader(page, "master", 50);
    await expect.poll(async () => (await debug(page)).stems.backing.gain).toBeCloseTo(0.25, 2);
    await expect.poll(async () => (await debug(page)).master.gain).toBeCloseTo(0.5, 2);
    const final = await debug(page);
    expect(final.stems.lead.gain).toBeCloseTo(0.6, 2);
    expect(final.stems.instrumental.gain).toBeLessThan(1e-4);
  });

  test("the clicks in the lead stem sit on the word starts, in the file and while playing", async ({ page, backend }) => {
    const track = (await (await backend.get(`${MOCK_URL}/api/tracks/${DEMO_TRACK}`)).json()) as {
      lyrics: { lines: Array<{ words: Array<{ text: string; start: number }> }> };
    };
    const wordStarts = track.lyrics.lines.flatMap((line) => line.words.map((word) => word.start));
    expect(wordStarts).toHaveLength(37);

    await openPlayer(page);
    await sing(page, DEMO_TRACK);
    await page.getByTestId("play-pause").click();
    await expect(page.getByTestId("stage")).toHaveAttribute("data-status", "paused");

    // 1. In the decoded audio: every click onset is on a word start.
    const onsets = await page.evaluate(() => {
      const engine = window.__karaoke!.controller.engine;
      const samples = engine.stemSamples("lead")!;
      const rate = engine.ctx.sampleRate;
      const quiet = Math.round(0.012 * rate);
      const found: number[] = [];
      let silentRun = quiet;
      for (let i = 0; i < samples.length; i++) {
        const loud = Math.abs(samples[i]) > 0.03;
        if (loud && silentRun >= quiet) found.push(i / rate);
        silentRun = loud ? 0 : silentRun + 1;
      }
      return found;
    });
    expect(onsets).toHaveLength(wordStarts.length);
    const fileErrors = onsets.map((onset, i) => Math.abs(onset - wordStarts[i]));
    expect(Math.max(...fileErrors)).toBeLessThan(0.003);

    // 2. While playing: a click passing the lead fader maps back, through the transport,
    //    to the position of its word. This is what keeps the highlight on the beat.
    await page.getByTestId("toggle-mixer").click();
    await setFader(page, "stems.lead", 100);
    await setFader(page, "stems.instrumental", 0);
    await setFader(page, "stems.backing", 0);
    await page.getByTestId("seek").fill("3.5");
    await page.getByTestId("play-pause").click();
    await expect(page.getByTestId("stage")).toHaveAttribute("data-status", "playing");

    const live = await page.evaluate(async () => {
      const engine = window.__karaoke!.controller.engine;
      const rate = engine.ctx.sampleRate;
      const quiet = Math.round(0.012 * rate);
      if (engine.stemWindow("lead").samples.length < quiet * 2) throw new Error("the analyser window is too short to see a click after silence");
      const positions: number[] = [];
      let lastCtx = -1;
      let polls = 0;
      let loudest = 0;
      const from = engine.renderedPosition();
      const end = performance.now() + 6200;
      while (performance.now() < end) {
        const { samples, endCtxTime } = engine.stemWindow("lead");
        const { anchorPos, anchorCtx } = engine.debug();
        polls += 1;
        // The first loud sample after at least 12 ms of quiet inside this window is a click.
        let silentRun = 0;
        for (let i = 0; i < samples.length; i++) {
          const level = Math.abs(samples[i]);
          if (level > loudest) loudest = level;
          const loud = level > 0.03;
          if (loud && silentRun >= quiet) {
            const ctxTime = endCtxTime - (samples.length - i) / rate;
            if (ctxTime - lastCtx > 0.1) {
              positions.push(anchorPos + (ctxTime - anchorCtx));
              lastCtx = ctxTime;
            }
          }
          silentRun = loud ? 0 : silentRun + 1;
        }
        await new Promise((resolve) => setTimeout(resolve, 8));
      }
      return { positions, polls, loudest, from, to: engine.renderedPosition() };
    });
    const heard = live.positions;
    expect(live.loudest).toBeGreaterThan(0.1);

    // From 3.5 s for about six seconds: the ten words of lines 1 and 2.
    const expected = wordStarts.filter((start) => start >= 4 && start < 9);
    expect(expected).toHaveLength(10);
    const liveErrors = expected.map((start) => Math.min(...heard.map((position) => Math.abs(position - start))));
    const worst = Math.max(...liveErrors);
    test.info().annotations.push({ type: "measurement", description: `live click-to-word error: worst ${(worst * 1000).toFixed(1)} ms, file error worst ${(Math.max(...fileErrors) * 1000).toFixed(2)} ms` });
    console.log(`MEASURE clickSync worstLiveMs=${(worst * 1000).toFixed(1)} worstFileMs=${(Math.max(...fileErrors) * 1000).toFixed(2)} clicksHeard=${heard.length}`);
    expect(worst).toBeLessThan(0.025);
  });

  test("a track without a backing stem disables that fader and still plays", async ({ page }) => {
    await openPlayer(page);
    await sing(page, DEMO_TRACK_PLAIN);
    const state = await debug(page);
    expect(state.stems.backing.present).toBe(false);
    expect(state.lastStart).toHaveLength(2);
    expect(state.duration).toBeCloseTo(8, 1);

    await page.getByTestId("toggle-mixer").click();
    await expect(page.getByTestId("fader-stems.backing")).toBeDisabled();
    await expect(page.getByTestId("mixer-panel")).toContainText("no separate backing vocals");
    await expect(page.getByTestId("fader-stems.instrumental")).toBeEnabled();
    await expect(page.getByTestId("stage-lyrics-badge")).toHaveText("No lyrics");
  });

  test("the song ends, and play starts it again from the top", async ({ page }) => {
    await openPlayer(page);
    await sing(page, DEMO_TRACK_PLAIN);
    await page.getByTestId("seek").fill("7");
    await expect(page.getByTestId("stage")).toHaveAttribute("data-status", "ended", { timeout: 5000 });
    expect((await debug(page)).renderedPosition).toBeCloseTo(8, 1);

    await page.getByTestId("play-pause").click();
    await expect(page.getByTestId("stage")).toHaveAttribute("data-status", "playing");
    await page.waitForTimeout(300);
    expect((await debug(page)).renderedPosition).toBeLessThan(1.5);
  });

  test("going back to the songs keeps the music playing", async ({ page }) => {
    await openPlayer(page);
    await sing(page, DEMO_TRACK);
    await page.getByTestId("to-library").click();
    await expect(page.getByTestId("library")).toBeVisible();
    await expect(page.getByTestId("nowplaying")).toContainText("Demo song (synthetic)");
    expect((await debug(page)).playing).toBe(true);
    await page.getByTestId("to-stage").click();
    await expect(page.getByTestId("stage")).toHaveAttribute("data-status", "playing");
  });
});
