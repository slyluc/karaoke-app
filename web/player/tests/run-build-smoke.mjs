// Runs the Playwright smoke test against the production build (dist/ served by `vite preview`).
// A launcher rather than an inline environment variable so the npm script works in every shell.
import { spawnSync } from "node:child_process";

const result = spawnSync("npx", ["playwright", "test"], {
  stdio: "inherit",
  shell: true,
  env: { ...process.env, PW_TARGET: "build" },
});
process.exit(result.status ?? 1);
