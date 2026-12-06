import type { APIRequestContext, Page } from "@playwright/test";
import { DEMO_TRACK, DEMO_TRACK_PLAIN, MOCK_URL, expect, openPlayer, pristineLines, test } from "./support/fixtures";
import { openPhone } from "./support/phone";

interface WordBody {
  text: string;
  start: number;
  end: number;
  confidence: number | null;
}
interface LineBody {
  id: string;
  start: number;
  end: number;
  text: string;
  words: WordBody[];
}
interface TrackBody {
  id: string;
  durationSec: number;
  lyrics: { status: string; revision: number; offsetMs: number; lines: LineBody[] };
}

const trackRow = (page: Page, trackId: string) => page.locator(`[data-testid="track-row"][data-track-id="${trackId}"]`);
const editor = (page: Page) => page.getByTestId("editor");
const rows = (page: Page) => page.getByTestId("editor-line");
const lineText = (page: Page, index: number) => rows(page).nth(index).getByTestId("line-text");
const preview = (page: Page) => page.getByTestId("editor-preview");
const position = (page: Page) => page.evaluate(() => window.__karaoke!.controller.engine.position());
const startOf = async (page: Page, index: number) => Number(await rows(page).nth(index).getAttribute("data-start"));
const endOf = async (page: Page, index: number) => Number(await rows(page).nth(index).getAttribute("data-end"));

async function getTrack(backend: APIRequestContext, trackId: string): Promise<TrackBody> {
  return (await (await backend.get(`${MOCK_URL}/api/tracks/${trackId}`)).json()) as TrackBody;
}

/** Open the editor from the song's row in the library. With `audio`, wait until the song can be heard. */
async function openEditor(page: Page, trackId: string, options: { audio?: boolean } = {}): Promise<void> {
  await trackRow(page, trackId).getByTestId("track-edit").click();
  await expect(editor(page)).toHaveAttribute("data-phase", "ready");
  if (options.audio !== false) await expect(preview(page)).toHaveAttribute("data-audio", "ready", { timeout: 20_000 });
}

/** Select a line without putting the keyboard into its text field. */
async function selectLine(page: Page, index: number): Promise<void> {
  await rows(page).nth(index).locator(".ed-line__no").click();
  await expect(rows(page).nth(index)).toHaveAttribute("data-selected", "true");
}

async function typeLine(page: Page, index: number, text: string): Promise<void> {
  await lineText(page, index).fill(text);
  await lineText(page, index).press("Enter");
  await expect(lineText(page, index)).toHaveValue(text);
}

async function singPaused(page: Page, trackId: string): Promise<void> {
  await trackRow(page, trackId).getByTestId("track-sing").click();
  await expect(page.getByTestId("stage")).toHaveAttribute("data-status", "playing", { timeout: 20_000 });
  await page.getByTestId("play-pause").click();
  await expect(page.getByTestId("stage")).toHaveAttribute("data-status", "paused");
}

/** The track rules of contracts/README.md section 1, as the server checks them (1 ms of slack). */
function ruleBreaks(track: TrackBody): string[] {
  const out: string[] = [];
  const ids = new Set<string>();
  let previousEnd = 0;
  track.lyrics.lines.forEach((line, i) => {
    if (ids.has(line.id)) out.push(`line ${i}: duplicate id`);
    ids.add(line.id);
    if (line.words.length === 0) return void out.push(`line ${i}: no words`);
    if (Math.abs(line.start - line.words[0].start) > 1e-3) out.push(`line ${i}: start is not its first word's`);
    if (Math.abs(line.end - line.words[line.words.length - 1].end) > 1e-3) out.push(`line ${i}: end is not its last word's`);
    if (line.start + 1e-3 < previousEnd) out.push(`line ${i}: starts before the previous line ends`);
    if (line.end > track.durationSec + 0.05) out.push(`line ${i}: ends after the song`);
    previousEnd = line.end;
    let wordEnd = line.start;
    line.words.forEach((word, w) => {
      if (word.end < word.start) out.push(`line ${i} word ${w}: ends before it starts`);
      if (word.start + 1e-3 < wordEnd) out.push(`line ${i} word ${w}: overlaps`);
      if (!word.text.trim()) out.push(`line ${i} word ${w}: empty`);
      wordEnd = word.end;
    });
  });
  return out;
}

test.describe("lyric editor: ways in", () => {
  test("it opens from a song's row and from the stage, and missing or doubtful lyrics invite it", async ({ page }) => {
    // The mock has no song that needs review, so the demo song is reported as one.
    await page.route("**/api/tracks", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { tracks: Array<{ id: string; lyricsStatus: string }> };
      for (const track of body.tracks) if (track.id === DEMO_TRACK) track.lyricsStatus = "needs_review";
      await route.fulfill({ response, json: body });
    });
    await page.route(`**/api/tracks/${DEMO_TRACK}`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      const body = (await response.json()) as TrackBody;
      body.lyrics.status = "needs_review";
      // Line 3 is fine, the even lines are "unsure", the odd ones "very unsure".
      body.lyrics.lines.forEach((line, i) => line.words.forEach((word, w) => (word.confidence = i === 2 ? 0.9 : i % 2 === 0 ? 0.45 + w * 0.01 : 0.1 + w * 0.02)));
      await route.fulfill({ response, json: body });
    });
    await openPlayer(page);

    // In the library: a pencil on every row, and an invitation next to the warning.
    await expect(trackRow(page, DEMO_TRACK).getByTestId("track-edit-invite")).toHaveText("Fix the lyrics");
    await expect(trackRow(page, DEMO_TRACK_PLAIN).getByTestId("track-edit-invite")).toHaveText("Add lyrics");
    await expect(trackRow(page, DEMO_TRACK_PLAIN).getByTestId("track-edit")).toBeVisible();

    await trackRow(page, DEMO_TRACK).getByTestId("track-edit-invite").click();
    await expect(editor(page)).toHaveAttribute("data-phase", "ready");
    await expect(page.getByTestId("editor-title")).toContainText("Demo song (synthetic)");
    await expect(rows(page)).toHaveCount(7);
    await expect(lineText(page, 0)).toHaveValue("Testing one two three");
    await expect(page.getByTestId("editor-state")).toHaveText("Everything is saved");

    // Which lines the automatic timing was unsure about is visible at a glance, in grades.
    await expect(page.getByTestId("editor-sureness")).toContainText("very unsure");
    await expect(rows(page).nth(2)).toHaveAttribute("data-sureness", "sure");
    const levels = await rows(page).evaluateAll((items) => items.map((item) => (item as HTMLElement).dataset.sureness));
    expect(levels.filter((level) => level === "doubtful").length).toBeGreaterThan(0);
    expect(levels.filter((level) => level === "unsure").length).toBeGreaterThan(0);
    // "Next to check" walks through the doubtful ones.
    const doubtful = levels.flatMap((level, i) => (level === "doubtful" ? [i] : []));
    await page.getByTestId("editor-next-unsure").click();
    await expect(rows(page).nth(doubtful.find((i) => i > 0) ?? doubtful[0])).toHaveAttribute("data-selected", "true");
    // The selected line shows each word with its own grade.
    const wordLevels = await page.getByTestId("line-word").evaluateAll((items) => items.map((item) => (item as HTMLElement).dataset.level));
    expect(wordLevels.length).toBeGreaterThan(3);
    expect(wordLevels.every((level) => level === "sure" || level === "unsure" || level === "doubtful")).toBe(true);

    await page.getByTestId("editor-close").click();
    await expect(editor(page)).toHaveCount(0);
    await expect(page.getByTestId("library")).toBeVisible();

    // From the stage: the invitation next to the badge, the pencil in the control bar, and the E key.
    await singPaused(page, DEMO_TRACK);
    await expect(page.getByTestId("stage-lyrics-badge")).toHaveText("Lyrics may be off");
    await page.getByTestId("stage-edit-invite").click();
    await expect(editor(page)).toHaveAttribute("data-phase", "ready");
    await expect(preview(page)).toHaveAttribute("data-audio", "ready");
    await page.getByTestId("editor-close").click();
    // The song was on stage before the editor opened: it stays there.
    await expect(page.getByTestId("stage")).toHaveAttribute("data-track-id", DEMO_TRACK);

    await page.getByTestId("stage-edit-lyrics").click();
    await expect(editor(page)).toHaveAttribute("data-phase", "ready");
    await page.getByTestId("editor-close").click();
    await expect(page.getByTestId("stage")).toBeVisible();
    await page.locator("body").press("e");
    await expect(editor(page)).toHaveAttribute("data-phase", "ready");
  });

  test("with another song on stage the editor leaves it alone until asked to load its own", async ({ page }) => {
    await openPlayer(page);
    await singPaused(page, DEMO_TRACK_PLAIN);
    await page.getByTestId("to-library").click();
    await openEditor(page, DEMO_TRACK, { audio: false });

    // The words can be edited; the song on stage is untouched.
    await expect(preview(page)).toHaveAttribute("data-audio", "other");
    await expect(preview(page)).toContainText("Demo: no lyrics, no backing stem");
    expect(await page.evaluate(() => window.__karaoke!.controller.playback.view.trackId)).toBe(DEMO_TRACK_PLAIN);
    await expect(page.getByTestId("tap-start")).toBeDisabled();
    await typeLine(page, 0, "Checking one two three");
    await expect(page.getByTestId("editor-state")).toHaveText("Changes not saved yet");

    await page.getByTestId("editor-load-audio").click();
    await expect(preview(page)).toHaveAttribute("data-audio", "ready", { timeout: 20_000 });
    expect(await page.evaluate(() => window.__karaoke!.controller.playback.view.trackId)).toBe(DEMO_TRACK);
    await expect(page.getByTestId("tap-start")).toBeEnabled();
    // The unsaved words survived the loading.
    await expect(lineText(page, 0)).toHaveValue("Checking one two three");

    // The editor put the song on the karaoke screen, so it takes it off again when it closes.
    await page.getByTestId("editor-close").click();
    await page.getByTestId("editor-leave-discard").click();
    await expect(editor(page)).toHaveCount(0);
    await expect(page.getByTestId("library")).toBeVisible();
    expect(await page.evaluate(() => window.__karaoke!.controller.playback.view.trackId)).toBeNull();
  });
});

test.describe("lyric editor: text", () => {
  test("a word is corrected and saved: the revision goes up and the stage shows the new word", async ({ page, backend }) => {
    const before = await getTrack(backend, DEMO_TRACK);
    await openPlayer(page);
    await openEditor(page, DEMO_TRACK);

    await typeLine(page, 0, "Checking one two three");
    await expect(page.getByTestId("editor-state")).toHaveText("Changes not saved yet");
    await expect(page.getByTestId("editor-save")).toBeEnabled();
    // Nothing has reached the server yet.
    expect((await getTrack(backend, DEMO_TRACK)).lyrics.revision).toBe(before.lyrics.revision);

    await page.getByTestId("editor-save").click();
    await expect(page.getByTestId("editor-state")).toHaveText("Everything is saved");
    await expect(editor(page)).toHaveAttribute("data-revision", String(before.lyrics.revision + 1));

    const saved = await getTrack(backend, DEMO_TRACK);
    expect(saved.lyrics.revision).toBe(before.lyrics.revision + 1);
    expect(saved.lyrics.lines[0].text).toBe("Checking one two three");
    // The corrected word kept the timing of the word it replaced; every other word is untouched.
    expect(saved.lyrics.lines[0].words[0]).toMatchObject({ text: "Checking", start: 4.0, end: 4.45 });
    expect(saved.lyrics.lines[0].words.slice(1)).toEqual(before.lyrics.lines[0].words.slice(1));
    expect(saved.lyrics.lines.slice(1)).toEqual(before.lyrics.lines.slice(1));
    expect(ruleBreaks(saved)).toEqual([]);

    // The editor had put the song on the karaoke screen itself, so closing leads back to the songs.
    await page.getByTestId("editor-close").click();
    await expect(editor(page)).toHaveCount(0);
    await expect(page.getByTestId("library")).toBeVisible();

    await singPaused(page, DEMO_TRACK);
    await page.getByTestId("seek").fill("4.2");
    await expect(page.locator('[data-testid="lyric-main"] .lw[data-state="active"]')).toHaveText("Checking");
    await expect(page.getByTestId("lyric-main")).toHaveText("Checking one two three");
  });

  test("edited from the stage: the stage shows the new words without a reload, and the phones are told", async ({ page, context, backend }) => {
    const before = await getTrack(backend, DEMO_TRACK);
    await openPlayer(page);
    const phone = await openPhone(context, "Ada", { mic: false });
    await page.bringToFront();
    await singPaused(page, DEMO_TRACK);
    await page.getByTestId("seek").fill("7.6");
    await expect(page.locator('[data-testid="lyric-main"] .lw[data-state="active"]')).toHaveText("word");

    await page.getByTestId("stage-edit-lyrics").click();
    await expect(editor(page)).toHaveAttribute("data-phase", "ready");
    await expect(preview(page)).toHaveAttribute("data-audio", "ready");
    // The preview is the stage's own picture, at the same position.
    await expect(preview(page).locator('.lw[data-state="active"]')).toHaveText("word");

    await lineText(page, 1).fill("Every bird should light on time");
    // Before it is even confirmed nothing changes; confirmed, the preview shows the working copy, unsaved.
    await lineText(page, 1).press("Enter");
    await expect(preview(page).locator('.lw[data-state="active"]')).toHaveText("bird");
    await page.keyboard.press("Control+s");
    await expect(page.getByTestId("editor-state")).toHaveText("Everything is saved");

    await page.getByTestId("editor-close").click();
    await expect(editor(page)).toHaveCount(0);
    // Same page, same song, same place: only the word is new.
    await expect(page.getByTestId("stage")).toHaveAttribute("data-track-id", DEMO_TRACK);
    await expect(page.getByTestId("stage")).toHaveAttribute("data-status", "paused");
    await expect(page.locator('[data-testid="lyric-main"] .lw[data-state="active"]')).toHaveText("bird");
    await expect(page.getByTestId("lyric-main")).toHaveText("Every bird should light on time");

    // The phone follows through playback.state.lyricsRevision.
    await expect
      .poll(() => phone.evaluate(() => window.__phone!.playbackStates.at(-1)?.lyricsRevision ?? -1))
      .toBe(before.lyrics.revision + 1);
    const last = await phone.evaluate(() => window.__phone!.playbackStates.at(-1)!);
    expect(last.trackId).toBe(DEMO_TRACK);
    expect(last.status).toBe("paused");
  });

  test("lines are split at the cursor, joined, added and deleted, and undo walks it all back", async ({ page, backend }) => {
    await openPlayer(page);
    await openEditor(page, DEMO_TRACK);

    // Split "Every word should | light on time" with Ctrl+Enter.
    await lineText(page, 1).click();
    await lineText(page, 1).evaluate((field: HTMLInputElement) => field.setSelectionRange(18, 18));
    await lineText(page, 1).press("Control+Enter");
    await expect(rows(page)).toHaveCount(8);
    await expect(lineText(page, 1)).toHaveValue("Every word should");
    await expect(lineText(page, 2)).toHaveValue("light on time");
    expect([await startOf(page, 1), await endOf(page, 1), await startOf(page, 2), await endOf(page, 2)]).toEqual([7, 7.975, 8, 9.2]);
    // The keyboard is in the new line, at its start: Backspace there joins the two again.
    await expect(lineText(page, 2)).toBeFocused();
    await page.keyboard.press("Backspace");
    await expect(rows(page)).toHaveCount(7);
    await expect(lineText(page, 1)).toHaveValue("Every word should light on time");
    await expect(lineText(page, 1)).toBeFocused();
    expect(await lineText(page, 1).evaluate((field: HTMLInputElement) => field.selectionStart)).toBe(18);
    expect([await startOf(page, 1), await endOf(page, 1)]).toEqual([7, 9.2]);

    // The split button does the same at the cursor; the join button puts it back.
    await lineText(page, 0).click();
    await expect(rows(page).nth(0).getByTestId("line-split")).toBeDisabled(); // the cursor is at the end
    await page.keyboard.press("Home");
    for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowRight"); // "Testing one |two three"
    await rows(page).nth(0).getByTestId("line-split").click();
    await expect(rows(page)).toHaveCount(8);
    await expect(lineText(page, 0)).toHaveValue("Testing one");
    await expect(lineText(page, 1)).toHaveValue("two three");
    await selectLine(page, 0);
    await rows(page).nth(0).getByTestId("line-join").click();
    await expect(rows(page)).toHaveCount(7);
    await expect(lineText(page, 0)).toHaveValue("Testing one two three");

    // A new line goes into the long break after line 4, flagged as not timed yet.
    await selectLine(page, 3);
    await rows(page).nth(3).getByTestId("line-add").click();
    await page.getByTestId("draft-text").fill("A brand new line");
    await page.getByTestId("draft-text").press("Enter");
    await expect(rows(page)).toHaveCount(8);
    await expect(lineText(page, 4)).toHaveValue("A brand new line");
    await expect(rows(page).nth(4)).toHaveAttribute("data-sureness", "placeholder");
    await expect(rows(page).nth(4)).toHaveAttribute("data-selected", "true");
    expect(await startOf(page, 4)).toBeGreaterThan(15.45);
    expect(await endOf(page, 4)).toBeLessThan(22);

    // Delete a line, then undo and redo with the keyboard.
    await selectLine(page, 6);
    await page.keyboard.press("Delete");
    await expect(rows(page)).toHaveCount(7);
    await expect(lineText(page, 6)).toHaveValue("This is the final line");
    await page.keyboard.press("Control+z");
    await expect(rows(page)).toHaveCount(8);
    await expect(lineText(page, 6)).toHaveValue("Slide the faders hear them change");
    await page.keyboard.press("Control+y");
    await expect(rows(page)).toHaveCount(7);
    await page.getByTestId("editor-undo").click();
    await expect(rows(page)).toHaveCount(8);

    await page.getByTestId("editor-save").click();
    await expect(page.getByTestId("editor-state")).toHaveText("Everything is saved");
    const saved = await getTrack(backend, DEMO_TRACK);
    expect(saved.lyrics.lines.map((line) => line.text)).toEqual([
      "Testing one two three",
      "Every word should light on time",
      "Backing voices join in here",
      "Singing softly side by side",
      "A brand new line",
      "After the break we sing again",
      "Slide the faders hear them change",
      "This is the final line",
    ]);
    expect(new Set(saved.lyrics.lines.map((line) => line.id)).size).toBe(8);
    expect(ruleBreaks(saved)).toEqual([]);

    // Undo goes all the way back to what was loaded, and says so.
    for (let i = 0; i < 12; i++) await page.keyboard.press("Control+z");
    await expect(rows(page)).toHaveCount(7);
    await expect(page.getByTestId("editor-undo")).toBeDisabled();
    await expect(page.getByTestId("editor-state")).toHaveText("Changes not saved yet");
  });
});

test.describe("lyric editor: timing", () => {
  test("tap-along retimes each line to where the key was pressed", async ({ page, backend }) => {
    await openPlayer(page);
    await openEditor(page, DEMO_TRACK);
    await selectLine(page, 1);
    await page.getByTestId("tap-start").click();

    const panel = page.getByTestId("tap-panel");
    await expect(panel).toHaveAttribute("data-line-index", "1");
    await expect(page.getByTestId("tap-next")).toHaveText("Every word should light on time");
    await expect(rows(page).nth(1)).toHaveAttribute("data-tap-next", "true");
    // The song plays from a little before the end of the line above (5.95 s).
    await expect(page.getByTestId("editor-play")).toHaveAttribute("data-status", "playing");
    const lead = await position(page);
    expect(lead).toBeGreaterThan(3.8);
    expect(lead).toBeLessThan(5.6);

    // The real key, pressed when the song is at about 6.4 s (the line was timed at 7.0 s).
    await expect.poll(() => position(page), { intervals: [20] }).toBeGreaterThan(6.4);
    const beforeKey = await position(page);
    await page.keyboard.press("Space");
    const afterKey = await position(page);
    const tapped = await startOf(page, 1);
    expect(tapped).toBeGreaterThanOrEqual(beforeKey - 0.02);
    expect(tapped).toBeLessThanOrEqual(afterKey + 0.02);
    console.log(`MEASURE tapByKey lineStart=${tapped.toFixed(3)} keyWindow=${beforeKey.toFixed(3)}..${afterKey.toFixed(3)}`);
    // The line kept its length (2.2 s) and its words; they are shared out back to back.
    expect((await endOf(page, 1)) - tapped).toBeCloseTo(2.2, 2);
    await selectLine(page, 1);
    const words = await page.getByTestId("line-word").evaluateAll((items) => items.map((item) => [Number((item as HTMLElement).dataset.start), Number((item as HTMLElement).dataset.end)]));
    expect(words).toHaveLength(6);
    expect(words[0][0]).toBe(tapped);
    for (let i = 1; i < words.length; i++) expect(words[i][0]).toBe(words[i - 1][1]);
    await expect(lineText(page, 1)).toHaveValue("Every word should light on time");
    await expect(panel).toHaveAttribute("data-line-index", "2");
    await expect(panel).toHaveAttribute("data-taps", "1");

    // The next tap, taken at an exactly known position: the line starts at the position being heard.
    await expect.poll(() => position(page), { intervals: [20] }).toBeGreaterThan(8.2);
    const exact = await page.evaluate(() => {
      const { engine, editor } = window.__karaoke!.controller;
      const before = engine.position();
      editor.tapDown();
      editor.tapUp(); // a quick tap: only the start is set
      return { before, after: engine.position() };
    });
    const third = await startOf(page, 2);
    expect(third).toBeGreaterThanOrEqual(Math.floor(exact.before * 1000) / 1000 - 0.001);
    expect(third).toBeLessThanOrEqual(exact.after + 0.001);
    // It was timed at 10.5 s; the line before it now ends where this one starts, at the latest.
    expect(third).toBeLessThan(9);
    expect(await endOf(page, 1)).toBeLessThanOrEqual(third);
    expect(await endOf(page, 1)).toBeCloseTo(third, 2);

    // A slip: Backspace steps back one line and plays up to it again.
    await page.keyboard.press("Backspace");
    await expect(panel).toHaveAttribute("data-line-index", "2");
    await page.keyboard.press("Backspace");
    await expect(panel).toHaveAttribute("data-line-index", "1");
    await expect(page.getByTestId("tap-next")).toHaveText("Every word should light on time");
    expect(await position(page)).toBeLessThan(6);
    await page.getByTestId("tap-back").click();
    await expect(panel).toHaveAttribute("data-line-index", "0");

    // Escape ends it and pauses.
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(page.getByTestId("editor-play")).toHaveAttribute("data-status", "paused");
    // Space is play / pause again, not a tap.
    await page.keyboard.press("Space");
    await expect(page.getByTestId("editor-play")).toHaveAttribute("data-status", "playing");
    await page.keyboard.press("Space");
    await expect(page.getByTestId("editor-play")).toHaveAttribute("data-status", "paused");
    expect(await startOf(page, 1)).toBe(tapped);

    // One undo takes the whole run back; redo brings it again.
    await page.keyboard.press("Control+z");
    expect([await startOf(page, 1), await startOf(page, 2)]).toEqual([7, 10.5]);
    await page.keyboard.press("Control+y");
    expect([await startOf(page, 1), await startOf(page, 2)]).toEqual([tapped, third]);

    await page.keyboard.press("Control+s");
    await expect(page.getByTestId("editor-state")).toHaveText("Everything is saved");
    const saved = await getTrack(backend, DEMO_TRACK);
    expect(ruleBreaks(saved)).toEqual([]);
    expect(saved.lyrics.lines[1].start).toBe(tapped);
    expect(saved.lyrics.lines[2].start).toBe(third);
    expect(saved.lyrics.lines[0]).toEqual(pristineLines<LineBody>(DEMO_TRACK)[0]);
  });

  test("tapping word by word; holding the key sets where the word ends", async ({ page }) => {
    await openPlayer(page);
    await openEditor(page, DEMO_TRACK);
    await selectLine(page, 1);
    await page.getByTestId("tap-mode-word").click();
    await page.getByTestId("tap-start").click();
    const panel = page.getByTestId("tap-panel");
    await expect(panel).toHaveAttribute("data-mode", "word");
    await expect(page.getByTestId("tap-next").locator('[data-state="next"]')).toHaveText("Every");

    // First word: key down, held for half a second, key up.
    await expect.poll(() => position(page), { intervals: [20] }).toBeGreaterThan(6.3);
    const down = await position(page);
    await page.keyboard.down("Space");
    await page.waitForTimeout(500);
    await page.keyboard.up("Space");
    const up = await position(page);
    await expect(panel).toHaveAttribute("data-word-index", "1");
    await expect(page.getByTestId("tap-next").locator('[data-state="next"]')).toHaveText("word");
    const first = await page.getByTestId("line-word").nth(0).evaluate((item) => [Number((item as HTMLElement).dataset.start), Number((item as HTMLElement).dataset.end)]);
    expect(first[0]).toBeGreaterThanOrEqual(down - 0.02);
    expect(first[0]).toBeLessThan(down + 0.2);
    // The end is where the key came up, about half a second later.
    expect(first[1] - first[0]).toBeGreaterThan(0.4);
    expect(first[1]).toBeLessThanOrEqual(up + 0.02);
    console.log(`MEASURE tapHold wordStart=${first[0].toFixed(3)} wordEnd=${first[1].toFixed(3)} keyDown~${down.toFixed(3)} keyUp~${up.toFixed(3)}`);

    // Second word, a quick tap a little later: it starts at the tap, and the first word's end stays where the key came up.
    await page.waitForTimeout(250);
    await page.keyboard.press("Space");
    await expect(panel).toHaveAttribute("data-word-index", "2");
    const after = await page.getByTestId("line-word").evaluateAll((items) => items.map((item) => [Number((item as HTMLElement).dataset.start), Number((item as HTMLElement).dataset.end)]));
    expect(after[0]).toEqual(first);
    expect(after[1][0]).toBeGreaterThan(first[1]);
    // The words still to come are shared out behind it, back to back.
    for (let i = 2; i < after.length; i++) expect(after[i][0]).toBe(after[i - 1][1]);
    // Tapped words are marked as placed by a person; the rest have no grade.
    const grades = await page.getByTestId("line-word").evaluateAll((items) => items.map((item) => (item as HTMLElement).dataset.level));
    expect(grades).toEqual(["sure", "sure", "unknown", "unknown", "unknown", "unknown"]);

    // The on-screen pad taps too (for whoever prefers the mouse).
    await page.getByTestId("tap-pad").dispatchEvent("pointerdown");
    await page.getByTestId("tap-pad").dispatchEvent("pointerup");
    await expect(panel).toHaveAttribute("data-word-index", "3");
    await page.getByTestId("tap-stop").click();
    await expect(panel).toHaveCount(0);
  });

  test("a line or a single word is nudged with the keyboard; the whole song with [ and ]", async ({ page, backend }) => {
    await openPlayer(page);
    await openEditor(page, DEMO_TRACK);
    await selectLine(page, 1);
    await expect(page.getByTestId("nudge-target")).toContainText("line 2");

    await page.keyboard.press("ArrowRight");
    expect([await startOf(page, 1), await endOf(page, 1)]).toEqual([7.05, 9.25]);
    await page.keyboard.press("Shift+ArrowRight");
    expect(await startOf(page, 1)).toBe(7.06);
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    expect(await startOf(page, 1)).toBe(6.96);
    await page.getByTestId("nudge-later").click();
    await page.getByTestId("nudge-later-fine").click();
    expect(await startOf(page, 1)).toBe(7.02);

    // One word: Ctrl+arrows pick it, the arrows move it, its neighbours give way.
    await page.keyboard.press("Control+ArrowRight");
    await page.keyboard.press("Control+ArrowRight");
    await expect(page.getByTestId("line-word").nth(1)).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("nudge-target")).toContainText("the word “word”");
    const wordBefore = Number(await page.getByTestId("line-word").nth(1).getAttribute("data-start"));
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    expect(Number(await page.getByTestId("line-word").nth(1).getAttribute("data-start"))).toBeCloseTo(wordBefore - 0.1, 6);
    expect(Number(await page.getByTestId("line-word").nth(0).getAttribute("data-end"))).toBeCloseTo(wordBefore - 0.1, 6);
    // The line itself did not move.
    expect(await startOf(page, 1)).toBe(7.02);
    // Escape goes back to the whole line.
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("line-word").nth(1)).toHaveAttribute("aria-pressed", "false");
    await expect(editor(page)).toBeVisible();

    // A burst of nudges on one thing is one step to undo.
    await page.keyboard.press("Control+z");
    expect(Number(await page.getByTestId("line-word").nth(1).getAttribute("data-start"))).toBeCloseTo(wordBefore, 6);
    await page.keyboard.press("Control+z");
    expect(await startOf(page, 1)).toBe(7);
    await page.keyboard.press("Control+y");
    expect(await startOf(page, 1)).toBe(7.02);

    // The whole song: the same offset the stage's nudge control changes.
    await page.keyboard.press("]");
    await page.keyboard.press("]");
    await expect(page.getByTestId("editor-offset-value")).toHaveText("0.10 s later");
    await page.getByTestId("editor-offset-earlier").click();
    await expect(page.getByTestId("editor-offset-value")).toHaveText("0.05 s later");
    // A neighbour gives way, and the move stops rather than overlap: 30 presses of "earlier" on line 2.
    for (let i = 0; i < 30; i++) await page.keyboard.press("ArrowLeft");
    expect(await startOf(page, 1)).toBeGreaterThan(4);
    expect(await endOf(page, 0)).toBeLessThanOrEqual(await startOf(page, 1));

    await page.keyboard.press("Control+s");
    await expect(page.getByTestId("editor-state")).toHaveText("Everything is saved");
    const saved = await getTrack(backend, DEMO_TRACK);
    expect(saved.lyrics.offsetMs).toBe(50);
    expect(saved.lyrics.lines[1].start).toBe(await startOf(page, 1));
    expect(ruleBreaks(saved)).toEqual([]);
  });

  test("playing from a line and looping it; the preview follows the working copy", async ({ page }) => {
    await openPlayer(page);
    await openEditor(page, DEMO_TRACK);

    // The time in front of a line plays from just before it.
    await rows(page).nth(2).getByTestId("line-time").click();
    await expect(page.getByTestId("editor-play")).toHaveAttribute("data-status", "playing");
    const from = await position(page);
    expect(from).toBeGreaterThan(9.3);
    expect(from).toBeLessThan(10.4);
    await expect(rows(page).nth(2)).toHaveAttribute("data-now", "true", { timeout: 5000 });
    await expect(preview(page).getByTestId("lyric-main")).toHaveText("Backing voices join in here");
    await page.keyboard.press("Space");
    await expect(page.getByTestId("editor-play")).toHaveAttribute("data-status", "paused");

    // L loops the selected line: the position stays around it and jumps back at its end.
    await selectLine(page, 0); // 4.0 - 5.95
    await page.keyboard.press("l");
    await expect(rows(page).nth(0)).toHaveAttribute("data-looping", "true");
    const samples = await page.evaluate(async () => {
      const engine = window.__karaoke!.controller.engine;
      const out: number[] = [];
      const end = performance.now() + 4500;
      while (performance.now() < end) {
        out.push(engine.position());
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      return out;
    });
    expect(Math.min(...samples)).toBeGreaterThan(3.0);
    expect(Math.max(...samples)).toBeLessThan(6.6);
    expect(Math.max(...samples)).toBeGreaterThan(5.9);
    let jumpsBack = 0;
    for (let i = 1; i < samples.length; i++) if (samples[i] < samples[i - 1] - 1) jumpsBack += 1;
    expect(jumpsBack).toBeGreaterThanOrEqual(1);
    console.log(`MEASURE loop min=${Math.min(...samples).toFixed(2)} max=${Math.max(...samples).toFixed(2)} jumpsBack=${jumpsBack}`);
    await page.getByTestId("editor-loop").click();
    await expect(rows(page).nth(0)).toHaveAttribute("data-looping", "false");
    await page.keyboard.press("Space");
    await expect(page.getByTestId("editor-play")).toHaveAttribute("data-status", "paused");

    // Enter plays from the selected line.
    await selectLine(page, 4);
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("editor-play")).toHaveAttribute("data-status", "playing");
    expect(await position(page)).toBeGreaterThan(20.5);
    await page.keyboard.press("Space");
  });

  test("the queue does not move on, and the stage's keys do nothing, while the editor is open", async ({ page }) => {
    await openPlayer(page);
    await trackRow(page, DEMO_TRACK_PLAIN).getByTestId("track-queue").click();
    await expect(page.getByTestId("queue-item")).toHaveCount(1);
    await singPaused(page, DEMO_TRACK);
    await page.getByTestId("stage-edit-lyrics").click();
    await expect(editor(page)).toHaveAttribute("data-phase", "ready");
    await selectLine(page, 0);

    // "N" is "next song" on the stage and "M" opens the mixer. Here they are nothing.
    await page.keyboard.press("n");
    await page.keyboard.press("m");
    expect(await page.evaluate(() => window.__karaoke!.controller.playback.view.trackId)).toBe(DEMO_TRACK);
    await expect(page.getByTestId("mixer-panel")).toHaveAttribute("aria-hidden", "true");
    expect(await page.evaluate(() => window.__karaoke!.controller.queue.items.length)).toBe(1);

    // Let the song run out under the editor: no "up next", no automatic start of the queued song.
    await page.getByTestId("editor-seek").fill("31.2");
    await page.keyboard.press("Space");
    await expect(page.getByTestId("editor-play")).toHaveAttribute("data-status", "ended", { timeout: 5000 });
    await page.waitForTimeout(7000);
    expect(await page.evaluate(() => window.__karaoke!.controller.playback.view.trackId)).toBe(DEMO_TRACK);
    expect(await page.evaluate(() => window.__karaoke!.controller.store.get().upNext)).toBeNull();
    expect(await page.evaluate(() => window.__karaoke!.controller.queue.items.length)).toBe(1);

    // Closed again, the queue works as before.
    await page.getByTestId("editor-close").click();
    await expect(page.getByTestId("stage")).toHaveAttribute("data-track-id", DEMO_TRACK);
    await page.locator("body").press("n");
    await expect(page.getByTestId("stage")).toHaveAttribute("data-track-id", DEMO_TRACK_PLAIN, { timeout: 20_000 });
  });
});

test.describe("lyric editor: the server side", () => {
  test("time it automatically runs as a job, shows its progress, and loads the result", async ({ page, backend }) => {
    const before = await getTrack(backend, DEMO_TRACK);
    await openPlayer(page);
    await openEditor(page, DEMO_TRACK);
    await typeLine(page, 0, "Checking one two three");

    const request = page.waitForRequest((r) => r.url().endsWith(`/api/tracks/${DEMO_TRACK}/realign`) && r.method() === "POST");
    await page.getByTestId("editor-realign-start").click();
    const body = (await request).postDataJSON() as { lyricsText: string; language: string | null };
    // The text as it stands in the editor, one line per line, with the song's language.
    expect(body.lyricsText.split("\n")).toEqual([
      "Checking one two three",
      "Every word should light on time",
      "Backing voices join in here",
      "Singing softly side by side",
      "After the break we sing again",
      "Slide the faders hear them change",
      "This is the final line",
    ]);
    expect(body.language).toBe("en");

    const busy = page.getByTestId("editor-realign");
    await expect(busy).toBeVisible();
    await expect(busy).toHaveAttribute("data-job-id", /^job_/);
    await expect(page.getByTestId("editor-realign-label")).toHaveText(/Asking the karaoke app|Waiting for its turn|Timing the lyrics word by word|Finishing up/);
    // Nothing can be changed meanwhile.
    await expect(lineText(page, 1)).toBeDisabled();
    await expect(page.getByTestId("editor-save")).toBeDisabled();
    await expect.poll(async () => Number(await busy.getByRole("progressbar").getAttribute("aria-valuenow")), { intervals: [100] }).toBeGreaterThan(20);

    // The job finishes: its result is loaded (the mock keeps the old lines and bumps the revision).
    await expect(busy).toHaveCount(0, { timeout: 20_000 });
    await expect(editor(page)).toHaveAttribute("data-revision", String(before.lyrics.revision + 1));
    await expect(page.getByTestId("editor-state")).toHaveText("Everything is saved");
    await expect(lineText(page, 0)).toHaveValue("Testing one two three");
    await expect(lineText(page, 1)).toBeEnabled();
    // What was typed before is one undo away.
    await page.keyboard.press("Control+z");
    await expect(lineText(page, 0)).toHaveValue("Checking one two three");
    await expect(page.getByTestId("editor-state")).toHaveText("Changes not saved yet");

    // Saving now works against the new revision.
    await page.keyboard.press("Control+s");
    await expect(page.getByTestId("editor-state")).toHaveText("Everything is saved");
    const saved = await getTrack(backend, DEMO_TRACK);
    expect(saved.lyrics.revision).toBe(before.lyrics.revision + 2);
    expect(saved.lyrics.lines[0].text).toBe("Checking one two three");
  });

  test("time the words in each line keeps the tapped line starts and sends them with the text", async ({ page, backend }) => {
    const before = await getTrack(backend, DEMO_TRACK);
    await openPlayer(page);
    await openEditor(page, DEMO_TRACK);

    const request = page.waitForRequest((r) => r.url().endsWith(`/api/tracks/${DEMO_TRACK}/realign`) && r.method() === "POST");
    await page.getByTestId("editor-time-words").click();
    const body = (await request).postDataJSON() as { lyricsText: string; syncedLines: { text: string; start: number }[] };
    const shift = before.lyrics.offsetMs / 1000;
    // Every line, in order, with the start it has now (as heard: the song's offset added).
    expect(body.syncedLines.map((l) => l.text)).toEqual(before.lyrics.lines.map((l) => l.text));
    expect(body.syncedLines.map((l) => l.start)).toEqual(before.lyrics.lines.map((l) => Math.round((l.start + shift) * 1000) / 1000));
    expect(body.lyricsText.split("\n")).toEqual(before.lyrics.lines.map((l) => l.text));

    await expect(page.getByTestId("editor-realign")).toHaveCount(0, { timeout: 20_000 });
    await expect(page.getByText("The words were timed inside your lines.")).toBeVisible();
    await expect(editor(page)).toHaveAttribute("data-revision", String(before.lyrics.revision + 1));
  });

  test("the automatic timing can be stopped, and a failure leaves the lyrics as they were", async ({ page, backend }) => {
    const before = await getTrack(backend, DEMO_TRACK);
    await openPlayer(page);
    await openEditor(page, DEMO_TRACK);

    await page.getByTestId("editor-realign-start").click();
    await expect(page.getByTestId("editor-realign")).toHaveAttribute("data-job-id", /^job_/);
    await page.getByTestId("editor-realign-cancel").click();
    await expect(page.getByTestId("editor-realign")).toHaveCount(0);
    await expect(page.getByTestId("toast").filter({ hasText: "Stopped" })).toBeVisible();
    await expect(editor(page)).toHaveAttribute("data-revision", String(before.lyrics.revision));
    await expect(lineText(page, 0)).toBeEnabled();

    // The server refuses to start (a job is already running on this song).
    await page.route(`**/api/tracks/${DEMO_TRACK}/realign`, (route) =>
      route.fulfill({ status: 409, json: { error: { code: "CONFLICT", message: "a job is running on this track", stage: null, retryable: false, details: {} } } }),
    );
    await typeLine(page, 0, "Checking one two three");
    await page.getByTestId("editor-realign-start").click();
    await expect(page.getByTestId("editor-error")).toContainText("already working on this song");
    await expect(page.getByTestId("editor-realign")).toHaveCount(0);
    await expect(lineText(page, 0)).toHaveValue("Checking one two three");
    expect((await getTrack(backend, DEMO_TRACK)).lyrics.revision).toBe(before.lyrics.revision);
  });

  test("a save that collides with a change made elsewhere offers both versions; keeping mine saves it", async ({ page, backend }) => {
    const before = await getTrack(backend, DEMO_TRACK);
    await openPlayer(page);
    await openEditor(page, DEMO_TRACK);
    await typeLine(page, 0, "Mine one two three");

    // Cut the live connection so the change made elsewhere is only discovered by saving (the 409 path).
    await page.evaluate(() => window.__karaoke!.controller.hub.close());
    const theirs = structuredClone(before.lyrics.lines);
    theirs[6].text = "This is the last line";
    theirs[6].words[3].text = "last";
    const other = await backend.put(`${MOCK_URL}/api/tracks/${DEMO_TRACK}/lyrics`, { data: { baseRevision: before.lyrics.revision, offsetMs: 0, lines: theirs } });
    expect(other.ok()).toBe(true);

    const refused = page.waitForResponse((r) => r.url().endsWith(`/api/tracks/${DEMO_TRACK}/lyrics`) && r.request().method() === "PUT");
    await page.keyboard.press("Control+s"); // the "not connected" strip lies over the top of the screen
    expect((await refused).status()).toBe(409);
    // Back on the line (so that what this page publishes from here on reaches the hub again).
    await page.evaluate(() => window.__karaoke!.controller.reconnect());
    await expect(page.getByTestId("connection-banner")).toHaveCount(0);
    const banner = page.getByTestId("editor-conflict");
    await expect(banner).toContainText("changed somewhere else");
    // Nothing of mine is lost while I decide.
    await expect(lineText(page, 0)).toHaveValue("Mine one two three");
    await expect(page.getByTestId("editor-state")).toHaveText("Changes not saved yet");
    expect((await getTrack(backend, DEMO_TRACK)).lyrics.lines[0].text).toBe("Testing one two three");

    await page.getByTestId("editor-keep-mine").click();
    await expect(banner).toHaveCount(0);
    await expect(page.getByTestId("editor-state")).toHaveText("Everything is saved");
    const saved = await getTrack(backend, DEMO_TRACK);
    expect(saved.lyrics.revision).toBe(before.lyrics.revision + 2);
    expect(saved.lyrics.lines[0].text).toBe("Mine one two three");
    expect(saved.lyrics.lines[6].text).toBe("This is the final line"); // my version replaced theirs
    await expect(editor(page)).toHaveAttribute("data-revision", String(before.lyrics.revision + 2));
  });

  test("a change made elsewhere is noticed while editing; taking the other version keeps mine one undo away", async ({ page, backend }) => {
    const before = await getTrack(backend, DEMO_TRACK);
    await openPlayer(page);
    await openEditor(page, DEMO_TRACK);

    // With no edits of my own, somebody else's change simply shows up.
    const first = structuredClone(before.lyrics.lines);
    first[6].text = "This is the last line";
    first[6].words[3].text = "last";
    await backend.put(`${MOCK_URL}/api/tracks/${DEMO_TRACK}/lyrics`, { data: { baseRevision: before.lyrics.revision, offsetMs: 0, lines: first } });
    await expect(lineText(page, 6)).toHaveValue("This is the last line");
    await expect(page.getByTestId("editor-state")).toHaveText("Everything is saved");
    await expect(page.getByTestId("editor-conflict")).toHaveCount(0);
    await expect(editor(page)).toHaveAttribute("data-revision", String(before.lyrics.revision + 1));

    // With edits of my own, I am asked.
    await typeLine(page, 0, "Mine one two three");
    const second = structuredClone(first);
    second[5].text = "Slide the faders hear them shift";
    second[5].words[5].text = "shift";
    await backend.put(`${MOCK_URL}/api/tracks/${DEMO_TRACK}/lyrics`, { data: { baseRevision: before.lyrics.revision + 1, offsetMs: 0, lines: second } });
    await expect(page.getByTestId("editor-conflict")).toBeVisible();
    await expect(page.getByTestId("editor-save")).toBeDisabled();
    await expect(lineText(page, 0)).toHaveValue("Mine one two three");
    await expect(lineText(page, 5)).toHaveValue("Slide the faders hear them change");

    await page.getByTestId("editor-take-theirs").click();
    await expect(page.getByTestId("editor-conflict")).toHaveCount(0);
    await expect(lineText(page, 0)).toHaveValue("Testing one two three");
    await expect(lineText(page, 5)).toHaveValue("Slide the faders hear them shift");
    await expect(page.getByTestId("editor-state")).toHaveText("Everything is saved");
    // Mine is not gone: undo brings it back as an unsaved change.
    await page.keyboard.press("Control+z");
    await expect(lineText(page, 0)).toHaveValue("Mine one two three");
    await expect(page.getByTestId("editor-state")).toHaveText("Changes not saved yet");
    expect((await getTrack(backend, DEMO_TRACK)).lyrics.revision).toBe(before.lyrics.revision + 2);
  });

  test("a rejected save is explained in plain words and nothing is lost", async ({ page, backend }) => {
    const before = await getTrack(backend, DEMO_TRACK);
    await openPlayer(page);
    await openEditor(page, DEMO_TRACK);
    await typeLine(page, 0, "Checking one two three");

    // 422: the real server checks the track rules (the mock does not, so its answer is made up here).
    let answer: { status: number; code: string; message: string } = { status: 422, code: "VALIDATION_ERROR", message: "lyrics.lines[3]: starts before the previous line ends" };
    await page.route(`**/api/tracks/${DEMO_TRACK}/lyrics`, (route) =>
      route.fulfill({ status: answer.status, json: { error: { code: answer.code, message: answer.message, stage: null, retryable: false, details: {} } } }),
    );
    await page.getByTestId("editor-save").click();
    const error = page.getByTestId("editor-error");
    await expect(error).toContainText("Line 4 starts before the line above it has finished.");
    await expect(error).toContainText("Nothing was saved.");
    await expect(error).not.toContainText("lyrics.lines");
    await expect(page.getByTestId("editor-state")).toHaveText("Changes not saved yet");
    await expect(lineText(page, 0)).toHaveValue("Checking one two three");

    // 409 while a job runs on the song: the revision has not changed, so there is nothing to choose between.
    answer = { status: 409, code: "CONFLICT", message: "a job is running on this track" };
    await page.getByTestId("editor-save").click();
    await expect(error).toContainText("busy with this song");
    await expect(page.getByTestId("editor-conflict")).toHaveCount(0);

    // The server cannot be reached at all.
    await page.unroute(`**/api/tracks/${DEMO_TRACK}/lyrics`);
    await page.route(`**/api/tracks/${DEMO_TRACK}/lyrics`, (route) => route.abort());
    await page.getByTestId("editor-save").click();
    await expect(error).toContainText("couldn't be saved");
    await expect(error).toContainText("Your changes are still here");

    // The next change clears the message; with the server back, the save goes through.
    await page.unroute(`**/api/tracks/${DEMO_TRACK}/lyrics`);
    await typeLine(page, 1, "Every bird should light on time");
    await expect(error).toHaveCount(0);
    await page.getByTestId("editor-save").click();
    await expect(page.getByTestId("editor-state")).toHaveText("Everything is saved");
    const saved = await getTrack(backend, DEMO_TRACK);
    expect(saved.lyrics.revision).toBe(before.lyrics.revision + 1);
    expect(saved.lyrics.lines.slice(0, 2).map((line) => line.text)).toEqual(["Checking one two three", "Every bird should light on time"]);
  });

  test("leaving with unsaved changes asks first", async ({ page, backend }) => {
    const before = await getTrack(backend, DEMO_TRACK);
    await openPlayer(page);
    await openEditor(page, DEMO_TRACK);
    const reloadWouldAsk = () =>
      page.evaluate(() => {
        const event = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(event);
        return event.defaultPrevented;
      });
    expect(await reloadWouldAsk()).toBe(false);

    await typeLine(page, 0, "Checking one two three");
    // Closing the tab or reloading would make the browser ask.
    expect(await reloadWouldAsk()).toBe(true);

    await page.getByTestId("editor-close").click();
    const dialog = page.getByTestId("editor-leave-dialog");
    await expect(dialog).toContainText("If you leave without saving, those changes are gone.");
    await page.getByTestId("editor-leave-stay").click();
    await expect(dialog).toHaveCount(0);
    await expect(lineText(page, 0)).toHaveValue("Checking one two three");

    // Escape asks too; "Don't save" leaves and the server keeps what it had.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await page.getByTestId("editor-leave-discard").click();
    await expect(editor(page)).toHaveCount(0);
    expect((await getTrack(backend, DEMO_TRACK)).lyrics.revision).toBe(before.lyrics.revision);

    // "Save and close" saves, then leaves.
    await openEditor(page, DEMO_TRACK);
    await expect(lineText(page, 0)).toHaveValue("Testing one two three");
    await typeLine(page, 0, "Checking one two three");
    await page.getByTestId("editor-close").click();
    await page.getByTestId("editor-leave-save").click();
    await expect(editor(page)).toHaveCount(0);
    const saved = await getTrack(backend, DEMO_TRACK);
    expect(saved.lyrics.revision).toBe(before.lyrics.revision + 1);
    expect(saved.lyrics.lines[0].text).toBe("Checking one two three");
    expect(await reloadWouldAsk()).toBe(false);

    // With nothing changed, leaving does not ask.
    await openEditor(page, DEMO_TRACK);
    await page.getByTestId("editor-close").click();
    await expect(editor(page)).toHaveCount(0);
  });
});

test.describe("lyric editor: starting from nothing", () => {
  test("a song with no lyrics takes pasted text, which can be tapped and saved", async ({ page, backend }) => {
    const before = await getTrack(backend, DEMO_TRACK_PLAIN);
    expect(before.lyrics.lines).toHaveLength(0);
    await openPlayer(page);
    await trackRow(page, DEMO_TRACK_PLAIN).getByTestId("track-edit-invite").click();
    await expect(editor(page)).toHaveAttribute("data-phase", "ready");
    await expect(page.getByTestId("editor-empty")).toContainText("This song has no lyrics yet");
    await expect(page.getByTestId("paste-use")).toBeDisabled();

    await page.getByTestId("paste-text").fill("First line of the song\n\n  Second line   follows \nAnd a third\n");
    await expect(page.getByTestId("paste-count")).toHaveText("3 lines");
    await page.getByTestId("paste-use").click();

    // Three lines, in order across the 8-second song, flagged as not timed yet.
    await expect(rows(page)).toHaveCount(3);
    await expect(lineText(page, 1)).toHaveValue("Second line follows");
    for (let i = 0; i < 3; i++) await expect(rows(page).nth(i)).toHaveAttribute("data-sureness", "placeholder");
    expect(await startOf(page, 0)).toBeLessThan(await startOf(page, 1));
    expect(await endOf(page, 2)).toBeLessThanOrEqual(8);
    await expect(page.getByTestId("editor-state")).toHaveText("Changes not saved yet");

    // Tap the first line where it belongs: it loses the "not timed" flag.
    await expect(preview(page)).toHaveAttribute("data-audio", "ready", { timeout: 20_000 });
    await selectLine(page, 0);
    await page.keyboard.press("t");
    await expect(page.getByTestId("tap-panel")).toHaveAttribute("data-line-index", "0");
    await expect.poll(() => position(page), { intervals: [20] }).toBeGreaterThan(0.8);
    await page.keyboard.press("Space");
    await page.keyboard.press("Escape");
    const tapped = await startOf(page, 0);
    expect(tapped).toBeGreaterThan(0.75);
    expect(tapped).toBeLessThan(1.6);
    await expect(rows(page).nth(0)).not.toHaveAttribute("data-sureness", "placeholder");
    await expect(rows(page).nth(1)).toHaveAttribute("data-sureness", "placeholder");

    await page.getByTestId("editor-save").click();
    await expect(page.getByTestId("editor-state")).toHaveText("Everything is saved");
    const saved = await getTrack(backend, DEMO_TRACK_PLAIN);
    expect(saved.lyrics.revision).toBe(before.lyrics.revision + 1);
    expect(saved.lyrics.lines.map((line) => line.text)).toEqual(["First line of the song", "Second line follows", "And a third"]);
    expect(saved.lyrics.lines[0].start).toBe(tapped);
    expect(ruleBreaks(saved)).toEqual([]);

    // On the stage the words are there.
    await page.getByTestId("editor-close").click();
    await singPaused(page, DEMO_TRACK_PLAIN);
    await page.getByTestId("seek").fill(String(tapped + 0.1));
    await expect(page.getByTestId("lyric-main")).toHaveText("First line of the song");
    await expect(page.getByTestId("lyrics")).toHaveAttribute("data-phase", "line");
  });

  test("pasted text can be sent straight to the automatic timing; pasting over existing lines keeps their timing", async ({ page }) => {
    await openPlayer(page);
    await trackRow(page, DEMO_TRACK_PLAIN).getByTestId("track-edit").click();
    await expect(page.getByTestId("editor-empty")).toBeVisible();
    await page.getByTestId("paste-text").fill("First line of the song\nSecond line follows");
    const request = page.waitForRequest((r) => r.url().endsWith(`/api/tracks/${DEMO_TRACK_PLAIN}/realign`) && r.method() === "POST");
    await page.getByTestId("paste-auto").click();
    expect(((await request).postDataJSON() as { lyricsText: string }).lyricsText).toBe("First line of the song\nSecond line follows");
    await expect(page.getByTestId("editor-realign")).toBeVisible();
    await expect(page.getByTestId("editor-realign")).toHaveCount(0, { timeout: 20_000 });
    // The mock's re-align changes no lines: the song still has none, and the editor is back at the paste box.
    await expect(page.getByTestId("editor-empty")).toBeVisible();
    await page.getByTestId("editor-close").click();
    await expect(editor(page)).toHaveCount(0);

    // A song that has lyrics: the same number of pasted lines replaces the words and keeps every line's place.
    await openEditor(page, DEMO_TRACK, { audio: false });
    await page.getByTestId("editor-paste").click();
    const dialog = page.getByTestId("paste-dialog");
    await dialog.getByTestId("paste-text").fill(
      ["Testing one two three", "Every bird should light on time", "Backing voices join in here", "Singing softly side by side", "After the break we sing again", "Slide the faders hear them change", "This is the very final line"].join("\n"),
    );
    await dialog.getByTestId("paste-use").click();
    await expect(dialog).toHaveCount(0);
    await expect(rows(page)).toHaveCount(7);
    await expect(lineText(page, 1)).toHaveValue("Every bird should light on time");
    await expect(lineText(page, 6)).toHaveValue("This is the very final line");
    expect([await startOf(page, 1), await endOf(page, 1), await startOf(page, 6), await endOf(page, 6)]).toEqual([7, 9.2, 28.5, 30.65]);
    await expect(rows(page).nth(1)).not.toHaveAttribute("data-sureness", "placeholder");
  });
});
