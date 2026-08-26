#!/usr/bin/env node
//
// GitHub Actions `post:` entry point. Runs after the main step regardless of
// exit status (cancellation, timeout, unhandled error) — that's the contract
// we need for credential persistence: if OpenCode refreshed the Codex
// auth.json during the run, the refreshed token must land back in Infraweaver
// even when the main step died unexpectedly.
//
// Two jobs, both of which must survive the main step dying:
//   - the Codex credential write-back (`#app/utils/agent/codexWriteback`)
//   - closing the run's activity trail when the main step never got to
//     (`#app/utils/cloud/runTerminalStatus`)
// Each lives in its own module so the work stays importable and testable without
// running the hook as a side effect.
//
// Imports here MUST stay stdlib-only — GHA runs this file directly from the
// checked-out action repo, which has no node_modules for sha-pinned consumers.
// `entryPost.stdlibOnly.test.ts` walks the transitive graph and enforces it.

import { runCodexWriteback } from "#app/utils/agent/codexWriteback";
import { reportTerminalStatus } from "#app/utils/cloud/runTerminalStatus";
import * as core from "#app/utils/github/ghaCore";

// Independent and unordered: neither depends on the other, and one failing must
// not skip the other. `allSettled` (not `all`) is what guarantees that — a
// rejected write-back would otherwise swallow the terminal report, which is
// exactly the run that most needs it.
void Promise.allSettled([
  runCodexWriteback().catch((err) => {
    core.warning(`codex post-hook: unexpected error — ${err}`);
  }),
  reportTerminalStatus().catch((err) => {
    core.warning(`terminal post-hook: unexpected error — ${err}`);
  }),
]);
