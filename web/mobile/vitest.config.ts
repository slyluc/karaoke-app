import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: { alias: { "@contracts": path.resolve(here, "../../contracts/ts") } },
  test: {
    environment: "node",
    include: ["tests/unit/**/*.test.ts"],
  },
});
