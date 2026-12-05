import { defineConfig } from "@playwright/test";

/**
 * End-to-end tests: headless Chromium with a fake microphone, a phone-sized viewport,
 * against the Vite dev server (5174) and the contracts' mock hub (8788). Playwright starts
 * and stops both servers.
 *
 * No browser is downloaded: the tests drive the Chrome that is installed on this machine
 * (`channel: "chrome"`). Use `PW_CHANNEL=msedge` for Edge, or `PW_CHANNEL=chromium` if
 * Playwright's own Chromium has been installed.
 */
const channel = process.env.PW_CHANNEL ?? "chrome";

export const HUB_PORT = 8788;
export const APP_PORT = 5174;

export default defineConfig({
  testDir: "tests/e2e",
  outputDir: "test-results",
  fullyParallel: false,
  workers: 1, // one mock hub, one host at a time
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${APP_PORT}`,
    channel: channel === "chromium" ? undefined : channel,
    headless: true,
    viewport: { width: 360, height: 740 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    launchOptions: {
      args: [
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
        // The host stand-in measures levels with Web Audio and has no tap to unlock it.
        "--autoplay-policy=no-user-gesture-required",
      ],
    },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: [
    {
      command: `uv run --project ../../contracts --extra mock python -m karaoke_contracts.mock_hub --port ${HUB_PORT} --step 0.2`,
      url: `http://127.0.0.1:${HUB_PORT}/api/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      stdout: "ignore",
      // The hub logs every connection on stderr; set DEBUG_HUB=1 to see it.
      stderr: process.env.DEBUG_HUB ? "pipe" : "ignore",
    },
    {
      command: `npx vite --port ${APP_PORT} --strictPort`,
      url: `http://127.0.0.1:${APP_PORT}/m/`,
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: "ignore",
      // Vite reports a "ws proxy error" whenever a test closes a page mid-message: harmless noise.
      stderr: process.env.DEBUG_HUB ? "pipe" : "ignore",
    },
  ],
});
