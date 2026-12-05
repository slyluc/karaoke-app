import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Connect, type Plugin } from "vite";

const here = path.dirname(fileURLToPath(import.meta.url));
const contractsDir = path.resolve(here, "../../contracts/ts");

/** Where `/api`, `/media` and `/ws` are forwarded in development: the mock hub. */
const HUB = process.env.KARAOKE_HUB ?? "http://127.0.0.1:8788";

const proxy = {
  "/api": { target: HUB, changeOrigin: true },
  "/media": { target: HUB, changeOrigin: true },
  "/ws": { target: HUB, ws: true, changeOrigin: true },
};

/**
 * The app lives under `/m/` (as on the real server). The mock hub's default join link
 * points at the site root, so send `/` and `/?t=...` on to `/m/`.
 */
function rootRedirect(): Plugin {
  const handler: Connect.NextHandleFunction = (req, res, next) => {
    const url = req.url ?? "";
    if (url === "/" || url.startsWith("/?")) {
      res.statusCode = 302;
      res.setHeader("Location", "/m/" + url.slice(1));
      res.end();
      return;
    }
    next();
  };
  return {
    name: "karaoke-root-redirect",
    configureServer(server) {
      server.middlewares.use(handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler);
    },
  };
}

export default defineConfig({
  base: "/m/",
  plugins: [react(), rootRedirect()],
  resolve: { alias: { "@contracts": contractsDir } },
  server: {
    host: "127.0.0.1",
    port: 5174,
    strictPort: true,
    proxy,
    fs: { allow: [here, contractsDir] },
  },
  preview: { host: "127.0.0.1", port: 5174, strictPort: true, proxy },
  build: { outDir: "dist", emptyOutDir: true, target: "es2020", sourcemap: true },
});
