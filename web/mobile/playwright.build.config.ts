import { defineConfig } from "@playwright/test";
import base, { APP_PORT, HUB_PORT } from "./playwright.config";

/**
 * Smoke test of the production bundle: the same browser settings, but the app comes from
 * `vite preview` serving `dist/` (run `npm run build` first; `npm run test:e2e:build` does both).
 */
export default defineConfig({
  ...base,
  testDir: "tests/e2e-build",
  outputDir: "test-results-build",
  webServer: [
    {
      command: `uv run --project ../../contracts --extra mock python -m karaoke_contracts.mock_hub --port ${HUB_PORT} --step 0.2`,
      url: `http://127.0.0.1:${HUB_PORT}/api/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      stdout: "ignore",
      stderr: process.env.DEBUG_HUB ? "pipe" : "ignore",
    },
    {
      command: `npx vite preview --port ${APP_PORT} --strictPort`,
      url: `http://127.0.0.1:${APP_PORT}/m/`,
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: "ignore",
      stderr: process.env.DEBUG_HUB ? "pipe" : "ignore",
    },
  ],
});
