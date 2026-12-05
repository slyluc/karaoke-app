import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

/**
 * Integration tests: the REAL server hosting the BUILT host page and phone page.
 *
 * - Build both pages first (`npm run build` in web/player and web/mobile).
 * - The server runs on loopback only (so Windows never asks a firewall question), on its own
 *   ports and with a throw-away data directory.
 * - KARAOKE_PIPELINE selects the pipeline: "fake" (default, the contracts stand-in) or "real".
 * - The system's Chrome is used; audio output is muted.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const dataDir = process.env.KARAOKE_IT_DATA_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), "karaoke-it-"));
process.env.KARAOKE_IT_DATA_DIR = dataDir;

export const HTTP_PORT = 18080;
export const HTTPS_PORT = 18443;
const useRealPipeline = process.env.KARAOKE_PIPELINE === "real";
const fakePipeline = JSON.stringify([
  path.join(root, "contracts", ".venv", "Scripts", "python.exe"),
  "-m",
  "karaoke_contracts.fake_pipeline",
]);

const serverEnv: Record<string, string> = {
  KARAOKE_DATA_DIR: dataDir,
  KARAOKE_BIND_HOST: "127.0.0.1",
  KARAOKE_HTTP_PORT: String(HTTP_PORT),
  KARAOKE_HTTPS_PORT: String(HTTPS_PORT),
  KARAOKE_FAKE_STEP_SEC: "0.15",
  PYTHONIOENCODING: "utf-8",
};
if (!useRealPipeline) {
  serverEnv.KARAOKE_PIPELINE_CMD = fakePipeline;
} else {
  // The real pipeline needs the 9 GB of models that are already in <project>/data/models.
  // A directory junction (no administrator rights needed) makes them appear inside the
  // throw-away data directory, so the test never downloads them and never touches the real library.
  const models = path.join(dataDir, "models");
  if (!fs.existsSync(models)) fs.symlinkSync(path.join(root, "data", "models"), models, "junction");
}

export default defineConfig({
  testDir: ".",
  testMatch: useRealPipeline ? "real-pipeline.spec.ts" : "karaoke.spec.ts",
  outputDir: "test-results",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: useRealPipeline ? 45 * 60_000 : 120_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${HTTP_PORT}`,
    headless: true,
    channel: process.env.PW_CHANNEL ?? "chrome",
    viewport: { width: 1600, height: 900 },
    permissions: ["microphone"],
    ignoreHTTPSErrors: true,
    trace: "retain-on-failure",
    launchOptions: {
      args: [
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
        "--autoplay-policy=no-user-gesture-required",
        "--mute-audio",
        "--allow-loopback-in-peer-connection",
      ],
    },
  },
  webServer: {
    command: `uv run --project "${path.join(root, "server")}" python -m karaoke_server`,
    url: `http://localhost:${HTTP_PORT}/api/health`,
    env: serverEnv,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
  },
});
