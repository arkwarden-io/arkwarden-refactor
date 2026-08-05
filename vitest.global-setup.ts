import { resolve } from "node:path";
import { config } from "dotenv";

export default async function setup() {
  // OPT-IN ONLY — see the rationale in vitest.setup.ts. Unit tests must not run
  // with real credentials in process.env; the standalone scripts that need them
  // load dotenv themselves.
  if (process.env.INFRAWEAVER_TEST_LOAD_ENV !== "1") return;
  // repo-root .env first (standalone), then a parent-dir .env (nested monorepo).
  // dotenv does not override already-set vars, so the repo-root value wins.
  config({ path: resolve(import.meta.dirname, ".env") });
  config({ path: resolve(import.meta.dirname, "../.env") });
}
