import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, request as playwrightRequest, test as base, type APIRequestContext, type Page } from "@playwright/test";

/** The mock hub, reached directly (not through the Vite proxy) for setup and cleanup. */
export const MOCK_URL = "http://127.0.0.1:8787";

export const DEMO_TRACK = "trk_demo00000001";
export const DEMO_TRACK_PLAIN = "trk_demo00000002";
const FIXTURE_TRACKS = new Set([DEMO_TRACK, DEMO_TRACK_PLAIN]);

/**
 * The fixture tracks' lyrics as they are on disk, which is what the mock hub starts with.
 * The lyric editor's tests change them in the mock's memory; every test starts from these again.
 */
const FIXTURE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../contracts/fixtures/tracks");
const PRISTINE_LINES = new Map<string, unknown[]>(
  [...FIXTURE_TRACKS].map((id) => {
    const track = JSON.parse(readFileSync(path.join(FIXTURE_DIR, id, "track.json"), "utf-8")) as { lyrics: { lines: unknown[] } };
    return [id, track.lyrics.lines];
  }),
);

/** The lines of a fixture track as shipped (for tests that compare against them). */
export function pristineLines<T = unknown>(trackId: string): T[] {
  return structuredClone(PRISTINE_LINES.get(trackId) ?? []) as T[];
}

interface WordBody {
  text: string;
  start: number;
  end: number;
  confidence: number | null;
}

/** Lines reduced to what matters, in a fixed order, so two copies can be compared as text. */
function fingerprint(lines: unknown[]): string {
  return JSON.stringify(
    (lines as Array<{ id: string; start: number; end: number; text: string; words: WordBody[] }>).map((line) => [
      line.id,
      line.start,
      line.end,
      line.text,
      line.words.map((word) => [word.text, word.start, word.end, word.confidence]),
    ]),
  );
}

interface JobBody {
  id: string;
  status: string;
}

interface TrackBody {
  id: string;
  lyrics: { revision: number; offsetMs: number; lines: unknown[] };
}

/** Put the mock hub back to a known state: no running jobs, only the fixture tracks, their lyrics as shipped, zero lyric offset. */
export async function resetBackend(api: APIRequestContext): Promise<void> {
  const jobs = (await (await api.get(`${MOCK_URL}/api/jobs`)).json()) as { jobs: JobBody[] };
  for (const job of jobs.jobs) {
    if (job.status === "queued" || job.status === "running") await api.delete(`${MOCK_URL}/api/jobs/${job.id}`);
  }
  const tracks = (await (await api.get(`${MOCK_URL}/api/tracks`)).json()) as { tracks: Array<{ id: string }> };
  for (const track of tracks.tracks) {
    if (!FIXTURE_TRACKS.has(track.id)) await api.delete(`${MOCK_URL}/api/tracks/${track.id}`);
  }
  for (const id of FIXTURE_TRACKS) {
    const response = await api.get(`${MOCK_URL}/api/tracks/${id}`);
    if (!response.ok()) continue;
    const track = (await response.json()) as TrackBody;
    const pristine = PRISTINE_LINES.get(id) ?? [];
    if (track.lyrics.offsetMs !== 0 || fingerprint(track.lyrics.lines) !== fingerprint(pristine)) {
      await api.put(`${MOCK_URL}/api/tracks/${id}/lyrics`, {
        data: { baseRevision: track.lyrics.revision, offsetMs: 0, lines: pristine },
      });
    }
  }
}

async function resetBackendReliably(api: APIRequestContext): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await resetBackend(api);
      return;
    } catch (error) {
      if (attempt >= 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

/** A unique marker so each test can find its own job and track. */
export function uniqueTag(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
}

/** Open the player, press Start, and wait until it is connected to the hub and shows the library. */
export async function openPlayer(page: Page, path = "/"): Promise<void> {
  await page.goto(path);
  await page.getByTestId("start-button").click();
  await expect(page.getByTestId("start-overlay")).toHaveCount(0);
  await expect(page.getByTestId("hub-status")).toHaveAttribute("data-status", "open");
}

/**
 * Leave nothing behind in the hub's cache: take the song off the stage and put the mixer
 * back, so the next test's host page has nothing to restore.
 */
export async function resetHost(page: Page): Promise<void> {
  if (page.isClosed()) return;
  try {
    await page.evaluate(async () => {
      const controller = window.__karaoke?.controller;
      if (!controller) return;
      controller.editor.close({ force: true });
      controller.queue.cancelUpNext();
      controller.queue.clear();
      controller.playback.stop();
      controller.guard.reset();
      controller.mixer.resetToDefaults();
      controller.mixer.publish();
      controller.scoring.setSettings({ enabled: true, toleranceSemitones: 1, latencyMs: 0 });
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
  } catch {
    /* the page is gone or mid-navigation: nothing to reset */
  }
}

export const test = base.extend<{ backend: APIRequestContext; cleanBackend: void; cleanHost: void }>({
  cleanHost: [
    async ({ page }, use) => {
      await use();
      await resetHost(page);
    },
    { auto: true },
  ],
  backend: async ({}, use) => {
    // The mock hub (uvicorn) closes idle keep-alive connections after five seconds; a request
    // that reuses one just as it closes fails with ECONNRESET. One connection per request avoids that.
    const context = await playwrightRequest.newContext({ extraHTTPHeaders: { Connection: "close" } });
    await use(context);
    await context.dispose();
  },
  cleanBackend: [
    async ({ backend }, use) => {
      await resetBackendReliably(backend);
      await use();
      await resetBackendReliably(backend);
    },
    { auto: true },
  ],
});

export { expect };
