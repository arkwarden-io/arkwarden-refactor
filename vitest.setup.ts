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
// Set ARKWARDEN_TEST_LOAD_ENV=1 to restore the old behaviour for a local
// investigation. Mirrors vitest.global-setup.ts: global setup runs in a separate
// process whose env mutations don't reach test workers, so this per-worker setup
// must seed the same vars.
if (process.env.ARKWARDEN_TEST_LOAD_ENV === "1") {
  // repo-root .env first (standalone), then a parent-dir .env (nested monorepo).
  // dotenv does not override already-set vars, so the repo-root wins.
  config({ path: resolve(import.meta.dirname, ".env") });
  config({ path: resolve(import.meta.dirname, "../.env") });
}

// A pull-request CI job exports the PR's run context (GITHUB_BASE_REF and
// friends). Code under test reads it to fetch the base branch, so on a PR the
// suites would try to reach origin instead of running hermetically, while the
// same suites pass on a push. The event goes with it: a pull request with no
// base is a state GitHub never gives. Tests that need either set it themselves.
for (const name of [
  "GITHUB_BASE_REF",
  "GITHUB_HEAD_REF",
  "GITHUB_EVENT_NAME",
  "GITHUB_EVENT_PATH",
]) {
  delete process.env[name];
}

// `CI=true` switches on the sandbox for the shell, Terraform and the scanners that read the
// checked-out tree, and a runner that can give one would then run every suite that mocks a
// subprocess in a real namespace. The suites that exercise CI behaviour stub it themselves.
delete process.env.CI;
delete process.env.GITHUB_ACTIONS;
