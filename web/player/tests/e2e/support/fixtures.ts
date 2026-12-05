import { expect, request as playwrightRequest, test as base, type APIRequestContext, type Page } from "@playwright/test";

/** The mock hub, reached directly (not through the Vite proxy) for setup and cleanup. */
export const MOCK_URL = "http://127.0.0.1:8787";

export const DEMO_TRACK = "trk_demo00000001";
export const DEMO_TRACK_PLAIN = "trk_demo00000002";
const FIXTURE_TRACKS = new Set([DEMO_TRACK, DEMO_TRACK_PLAIN]);

interface JobBody {
  id: string;
  status: string;
}

interface TrackBody {
  id: string;
  lyrics: { revision: number; offsetMs: number; lines: unknown[] };
}

/** Put the mock hub back to a known state: no running jobs, only the fixture tracks, zero lyric offset. */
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
    if (track.lyrics.offsetMs !== 0) {
      await api.put(`${MOCK_URL}/api/tracks/${id}/lyrics`, {
        data: { baseRevision: track.lyrics.revision, offsetMs: 0, lines: track.lyrics.lines },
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
      controller.queue.cancelUpNext();
      controller.queue.clear();
      controller.playback.stop();
      controller.guard.reset();
      controller.mixer.resetToDefaults();
      controller.mixer.publish();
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
