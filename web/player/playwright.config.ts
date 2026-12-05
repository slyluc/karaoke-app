import { defineConfig } from "@playwright/test";

/**
 * End-to-end tests run against the mock hub (port 8787) through the Vite dev server (5173).
 *
 * - The hub allows exactly one host page, so everything runs in one worker, in order.
 * - The system's Chrome is used (`channel`), so no browser download is needed. Set
 *   PW_CHANNEL=msedge to use Edge, or PW_CHANNEL=chromium for Playwright's own build.
 * - Audio is muted at the output (`--mute-audio`): the audio graph still runs and can be
 *   measured, but the machine running the tests stays silent.
 * - PW_TARGET=build serves the production build (`vite preview`) instead of the dev server
 *   and runs only `build.spec.ts`, a smoke test of what the real server will host.
 */
const channel = process.env.PW_CHANNEL ?? "chrome";
const BASE_URL = "http://127.0.0.1:5173";
const againstBuild = process.env.PW_TARGET === "build";

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: againstBuild ? "build.spec.ts" : "*.spec.ts",
  testIgnore: againstBuild ? [] : "build.spec.ts",
  outputDir: "test-results",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  use: {
    baseURL: BASE_URL,
    headless: true,
    channel: channel === "chromium" ? undefined : channel,
    viewport: { width: 1600, height: 900 },
    permissions: ["microphone"],
    trace: "retain-on-failure",
    launchOptions: {
      args: [
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
        "--autoplay-policy=no-user-gesture-required",
        "--mute-audio",
        // Both test pages live in one browser on one machine: skip mDNS names and allow loopback.
        "--disable-features=WebRtcHideLocalIpsWithMdns",
        "--allow-loopback-in-peer-connection",
      ],
    },
  },
  webServer: [
    {
      command: "uv run --project ../../contracts --extra mock python -m karaoke_contracts.mock_hub --port 8787",
      url: "http://127.0.0.1:8787/api/health",
      reuseExistingServer: false,
      timeout: 120_000,
      stdout: "ignore",
      stderr: "pipe",
    },
    {
      command: againstBuild
        ? "npx vite preview --host 127.0.0.1 --port 5173 --strictPort"
        : "npx vite --host 127.0.0.1 --port 5173 --strictPort",
      url: BASE_URL,
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: "ignore",
      stderr: "pipe",
    },
  ],
});
