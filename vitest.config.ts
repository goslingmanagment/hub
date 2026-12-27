import path from "node:path";

import { defineConfig, type Plugin } from "vitest/config";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./tests/helpers/timeouts.ts";
import { WeightedShardSequencer } from "./tests/helpers/weighted-shard-sequencer.ts";

/** `@/` is the source of the app whose file says it; a test's is the dashboard's. */
const ownSource: Plugin = {
  name: "own-source",
  enforce: "pre",
  resolveId(source, importer, options) {
    if (!source.startsWith("@/")) return null;
    const app = importer?.includes("/apps/workboard/") === true ? "workboard" : "dashboard";
    return this.resolve(path.resolve("apps", app, "src", source.slice(2)), importer, { ...options, skipSelf: true });
  },
};

export default defineConfig({
  plugins: [ownSource],
  resolve: {
    alias: {
      "@agency_hub_core/contracts": path.resolve("packages/contracts/src/index.ts"),
      "@kernel/sdk": path.resolve("packages/sdk/src/index.ts"),
      "@agency_hub_core/shared": path.resolve("packages/shared/src/index.ts"),
      "@agency_hub_core/db": path.resolve("packages/db/src/index.ts"),
      "@agency_hub_core/fansly": path.resolve("packages/fansly/src/index.ts"),
      "@agency_hub_core/ui": path.resolve("packages/ui/src"),
      "@agency_hub_core/look": path.resolve("packages/look/src"),
      "react": path.resolve("apps/dashboard/node_modules/react"),
      "react-dom": path.resolve("apps/dashboard/node_modules/react-dom"),
      "react-router": path.resolve("apps/dashboard/node_modules/react-router"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // One Postgres per run; every acquisition clones its own database from the
    // template built here. See tests/helpers/global-setup.ts.
    globalSetup: ["tests/helpers/global-setup.ts"],
    setupFiles: ["tests/helpers/settled-rows.ts"],
    hookTimeout: INTEGRATION_TEST_TIMEOUT_MS,
    testTimeout: INTEGRATION_TEST_TIMEOUT_MS,
    // On a laptop several agents test at once: six workers cost 1.5 s on 40 files and 1.8 GiB less
    // than one per core. CI has the runner to itself and keeps vitest's default.
    ...(process.env.CI ? {} : { maxWorkers: 6 }),
    // --shard=k/N packs files by measured duration (tests/ci/shard-weights.json)
    // instead of splitting by count; runs without --shard are unaffected.
    sequence: { sequencer: WeightedShardSequencer },
  },
});
