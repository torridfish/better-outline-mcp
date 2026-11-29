import { defineConfig } from "vitest/config";

// Live tests call a real Outline instance. See test/live/README.md.
export default defineConfig({
  test: { include: ["test/live/**/*.test.ts"], testTimeout: 30_000, fileParallelism: false },
});
