import { defineConfig } from "vitest/config";
import { BASE_EXCLUDE, baseTest } from "./vitest.shared.ts";

// config for main-only tests (see *.main.test.ts). runs the catalog drift
// suite explicitly; the default vitest.config.ts excludes these files so PR
// CI stays unaffected by upstream catalog changes.
export default defineConfig({
  test: {
    ...baseTest,
    include: ["**/*.main.test.ts"],
    exclude: BASE_EXCLUDE,
  },
});
