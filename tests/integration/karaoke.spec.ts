import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { HTTPS_PORT, HTTP_PORT } from "./playwright.config";

/**
 * One journey through the real server with the real pages:
 * add a song -> it is processed -> sing it -> a phone joins over HTTPS as a microphone
 * -> the phone works as a remote -> the phone queues a song.
 *
 * Mixed-in checks that only make sense against the real server: the room token, the HTTPS
 * listener, static hosting of both builds, and the mDNS candidate rewrite path.
 */

const HOST_URL = `http://localhost:${HTTP_PORT}`;
const SONG_TITLE = "Integration song";

interface Session {
  joinUrl: string;
  setupUrl: string;
  token: string;
  lanIp: string;
  joinQrSvg: string;
}

let host: Page;
let hostContext: BrowserContext;
let phone: Page;
let phoneContext: BrowserContext;
let session: Session;

async function openHost(browser: Browser): Promise<void> {
  hostContext = await browser.newContext();
  host = await hostContext.newPage();
  await host.goto(HOST_URL + "/");
  await host.getByTestId("start-button").click();
  await expect(host.getByTestId("start-overlay")).toHaveCount(0);
  await expect(host.getByTestId("hub-status")).toHaveAttribute("data-status", "open");
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }) => {
  await openHost(browser);
});

test.afterAll(async () => {
  await phoneContext?.close();
  await hostContext?.close();
});

test("the server hosts the karaoke screen and reports a usable session", async ({ request }) => {
  const health = await (await request.get(`${HOST_URL}/api/health`)).json();
  expect(health.contractsVersion).toBe("1.0.0");

  session = (await (await request.get(`${HOST_URL}/api/session`)).json()) as Session;
  expect(session.token.length).toBeGreaterThan(10);
  expect(session.joinUrl).toContain(`/m/?t=${session.token}`);
  expect(session.joinUrl.startsWith("https://")).toBe(true);
  expect(session.joinQrSvg).toContain("<svg");

  // A fresh data directory: the library starts empty.
  await expect(host.getByTestId("library-empty")).toBeVisible();
});

test("a pasted link is processed by the job runner and lands in the library", async () => {
  await host.getByTestId("add-song").click();
  const dialog = host.getByTestId("add-song-dialog");
  await dialog.getByTestId("song-url").fill("https://www.youtube.com/watch?v=integr00001");
  await dialog.getByTestId("song-title").fill(SONG_TITLE);
  await dialog.getByTestId("add-song-submit").click();

  const card = host.getByTestId("job-card").filter({ hasText: SONG_TITLE });
  await expect(card).toHaveAttribute("data-status", "completed", { timeout: 60_000 });
  await expect(host.getByTestId("track-row").filter({ hasText: SONG_TITLE })).toBeVisible();
});

test("the same link again is recognised instead of processed twice", async ({ request }) => {
  const response = await request.post(`${HOST_URL}/api/jobs`, {
    data: { source: { kind: "youtube", url: "https://youtu.be/integr00001" } },
  });
  expect(response.status()).toBe(200);
  const body = await response.json();
  expect(body.job).toBeNull();
  expect(body.existingTrackId).toMatch(/^trk_/);
});

test("the song plays with stems from the real media endpoint and timed lyrics", async () => {
  await host.getByTestId("track-row").filter({ hasText: SONG_TITLE }).getByTestId("track-sing").click();
  await expect(host.getByTestId("stage-title")).toHaveText(SONG_TITLE);
  await expect(host.getByTestId("play-pause")).toHaveAttribute("data-status", "playing", { timeout: 30_000 });
  // The first line of the demo song starts at 4 s.
  await expect(host.getByTestId("lyric-main")).toContainText("Testing one two three", { timeout: 20_000 });
});

test("a phone joins over HTTPS with the room token and becomes a live microphone", async ({ browser }) => {
  phoneContext = await browser.newContext({ viewport: { width: 360, height: 740 }, ignoreHTTPSErrors: true });
  await phoneContext.addInitScript(() => window.localStorage.setItem("karaoke.mobile.name", "Integra"));
  phone = await phoneContext.newPage();
  await phone.goto(`https://localhost:${HTTPS_PORT}/m/?t=${session.token}`);
  await expect(phone.getByTestId("screen")).toHaveAttribute("data-screen", "app");

  await phone.getByTestId("mic-enable").click();
  await expect(phone.getByTestId("mic-disc")).toHaveAttribute("data-mic", "live", { timeout: 30_000 });

  // The host shows the singer and measures a level; the phone gets that level back.
  await expect(host.getByTestId("mic-chip")).toHaveCount(1);
  await expect(host.getByTestId("mic-chip")).toContainText("Integra");
  await expect(phone.getByTestId("level-meter")).toBeVisible();
  await expect(phone.getByTestId("level-stale")).toHaveCount(0);
});

// The room-token rule cannot be checked here: every request in this test comes from loopback,
// which the server treats as local. It is covered by the server's own suite with simulated
// remote clients, and by the real-phone check.

test("the phone is a remote: pause and play travel phone -> server -> host and back", async () => {
  await phone.getByTestId("nav-remote").click();
  await expect(phone.getByTestId("now-title")).toHaveText(SONG_TITLE);
  await expect(phone.getByTestId("playback-status")).toHaveText(/playing/i);

  await phone.getByTestId("btn-playpause").click();
  await expect(host.getByTestId("play-pause")).toHaveAttribute("data-status", "paused");
  await expect(phone.getByTestId("playback-status")).toHaveText(/paused/i);

  await phone.getByTestId("btn-playpause").click();
  await expect(host.getByTestId("play-pause")).toHaveAttribute("data-status", "playing");
});

test("the phone queues a song from the library", async () => {
  await phone.getByTestId("nav-songs").click();
  const track = phone.getByTestId("track").filter({ hasText: SONG_TITLE });
  await expect(track).toBeVisible();
  await track.getByTestId("track-add").click();
  await expect(phone.getByTestId("queue-item")).toHaveCount(1);
});

test("a reloaded karaoke screen comes back and the phone reconnects its microphone", async () => {
  await host.reload();
  await host.getByTestId("start-button").click();
  // Track and position are restored paused; the phone offers again after the host epoch changed.
  await expect(host.getByTestId("stage-title")).toHaveText(SONG_TITLE, { timeout: 30_000 });
  await expect(host.getByTestId("play-pause")).toHaveAttribute("data-status", "paused");
  await expect(host.getByTestId("mic-chip")).toHaveCount(1, { timeout: 30_000 });
  await phone.getByTestId("nav-mic").click();
  await expect(phone.getByTestId("mic-disc")).toHaveAttribute("data-mic", "live", { timeout: 30_000 });
});

test("phone pitch reaches the real host's scoring, and the phone shows lyrics and its score", async () => {
  // Play from the start so whole lines are sung with the phone's (fake, beeping) microphone on.
  await host.getByTestId("restart").click();
  await expect(host.getByTestId("play-pause")).toHaveAttribute("data-status", "playing", { timeout: 15_000 });

  // The phone follows the song with its own lyric view.
  await expect(phone.getByTestId("lyric-line").first()).toContainText("Testing one two three", { timeout: 20_000 });

  // At the end of a line the host scores the phone's pitch frames and the phone shows the result.
  // The fake microphone beeps rather than sings, so only the arrival of a score is checked, not its size.
  await expect(phone.getByTestId("score-strip")).toBeVisible({ timeout: 30_000 });
  await expect(host.getByTestId("score-badge").first()).toBeVisible();
});
