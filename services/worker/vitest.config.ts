import { defineConfig } from "vitest/config";

export default defineConfig({
  // The engine tests share one database, so files run one at a time.
  test: { fileParallelism: false, testTimeout: 20_000 },
});
