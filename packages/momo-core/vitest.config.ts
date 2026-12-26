import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// The core's tests run in the plain node environment, exactly as they did in the
// web client: nothing here touches a DOM, which is the point of the package.
//
// The worker cap and the heap cap are the web client's (`clients/web/vite.config.ts` says why: #3796, #8138).
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    poolOptions: {
      forks: {
        minForks: 1,
        maxForks: Math.min(8, Math.max(availableParallelism() - 1, 1)),
        execArgv: ["--max-old-space-size=2048"],
      },
    },
  },
});
