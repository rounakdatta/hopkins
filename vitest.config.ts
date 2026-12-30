import { configDefaults, defineConfig } from "vitest/config";

// .dev holds the dev and preview daemons' homes, including a copy of this repo: never test it twice.
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, ".dev/**"],
    setupFiles: ["test/setup.ts"],
    // A simulated week saves its state to disk hundreds of times: seconds on a quiet machine, more than
    // the default five on a busy one. That is slow, not wrong.
    testTimeout: 30_000,
  },
});
