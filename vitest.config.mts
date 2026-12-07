import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/setup.ts"],
    // all DB tests share one PostgreSQL database and truncate it: run files one after another
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
