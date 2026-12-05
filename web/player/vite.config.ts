import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Where the backend lives during development: the mock hub (or the real server). */
const backend = process.env.KARAOKE_BACKEND ?? "http://127.0.0.1:8787";

export default defineConfig({
  // In production the server hosts the built app at "/".
  base: "/",
  plugins: [react()],
  resolve: {
    alias: {
      "@contracts": path.resolve(here, "../../contracts/ts"),
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    // The app only ever uses same-origin relative URLs; in development they are proxied.
    proxy: {
      "/api": { target: backend, changeOrigin: true },
      "/media": { target: backend, changeOrigin: true },
      "/ws": { target: backend.replace(/^http/, "ws"), ws: true, changeOrigin: true },
    },
    fs: {
      // contracts/ts lives outside this package.
      allow: [path.resolve(here, "../..")],
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: true,
  },
  test: {
    environment: "node",
    include: ["tests/unit/**/*.test.ts"],
  },
});
