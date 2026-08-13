#!/usr/bin/env node
//
// GitHub Actions `post:` entry point. Runs after the main step regardless of
// exit status (cancellation, timeout, unhandled error) — that's the contract
// we need for credential persistence: if OpenCode refreshed the Codex
// auth.json during the run, the refreshed token must land back in Infraweaver
// even when the main step died unexpectedly.
//
// Today's only job is the Codex credential write-back, which lives in
// `#app/utils/codexWriteback` — this file is the invocation, so the work itself
// stays importable and testable without running the hook as a side effect.
//
// Imports here MUST stay stdlib-only — GHA runs this file directly from the
// checked-out action repo, which has no node_modules for sha-pinned consumers.
// `entryPost.stdlibOnly.test.ts` walks the transitive graph and enforces it.

import { runCodexWriteback } from "#app/utils/codexWriteback";
import * as core from "#app/utils/ghaCore";

runCodexWriteback().catch((err) => {
  core.warning(`codex post-hook: unexpected error — ${err}`);
});
