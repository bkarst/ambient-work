import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // The marker package throws outside a React Server Components build; here it has nothing to guard.
      "server-only": fileURLToPath(new URL("./test/server-only.ts", import.meta.url)),
    },
  },
  test: {
    // The same local database the worker's tests use, one file at a time.
    env: { AMBIENT_DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/ambient_work_test", AMBIENT_PMS_FAKE: "1" },
    fileParallelism: false,
    testTimeout: 20_000,
  },
});
