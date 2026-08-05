import { resolve } from "node:path";
import { config } from "dotenv";

// OPT-IN ONLY. This used to load the developer's real .env into every test
// worker unconditionally, which meant ordinary unit tests ran with a live
// ANTHROPIC_API_KEY (and friends) sitting in process.env: one missing mock and a
// test silently bills a real API, and the secret-FILTERING tests — the ones whose
// whole job is to prove we never leak credentials — ran against an environment
// that actually contained them, so a filter that failed open could still pass.
//
// Nothing in the vitest suites needs real credentials. The entrypoints that DO
// (test/run.ts, test/model-smoke.ts, scripts/refresh-test-fixtures.ts, dev-run.ts,
// docker.ts) are standalone `node` scripts that load dotenv themselves, so they
// are unaffected by this gate.
//
// Set INFRAWEAVER_TEST_LOAD_ENV=1 to restore the old behaviour for a local
// investigation. Mirrors vitest.global-setup.ts: global setup runs in a separate
// process whose env mutations don't reach test workers, so this per-worker setup
// must seed the same vars.
if (process.env.INFRAWEAVER_TEST_LOAD_ENV === "1") {
  // repo-root .env first (standalone), then a parent-dir .env (nested monorepo).
  // dotenv does not override already-set vars, so the repo-root wins.
  config({ path: resolve(import.meta.dirname, ".env") });
  config({ path: resolve(import.meta.dirname, "../.env") });
}
