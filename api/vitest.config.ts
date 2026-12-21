import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./src/testing/global-setup.ts"],
    // Test files share one database and one Redis, and from issue 003 on each
    // test wipes them first, so files must run one at a time, never in parallel.
    fileParallelism: false,
  },
});
