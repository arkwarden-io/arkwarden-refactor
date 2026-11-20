#!/usr/bin/env node
//
// GitHub Actions `post:` entry point. Runs after the main step regardless of
// exit status (cancellation, timeout, unhandled error) — that's the contract
// we need for credential persistence: if OpenCode refreshed the Codex
// auth.json during the run, the refreshed token must land back in Infraweaver
// even when the main step died unexpectedly.
//
// Five jobs, all of which must survive the main step dying:
//   - the Codex credential write-back (`#app/utils/agent/codexWriteback`)
//   - closing the run's activity trail when the main step never got to
//     (`#app/utils/cloud/runTerminalStatus`)
//   - revoking the run's Cloud token once the trail is closed
//     (`#app/utils/cloud/runTokenRevoke`)
//   - removing the Claude managed settings the run wrote to /etc, when the main
//     step died before it could (`#app/utils/setup/managedSettingsCleanup`)
//   - removing the run's shared temp dir, which otherwise accumulates one
//     checkout per run on a self-hosted runner (`#app/utils/setup/tempDirCleanup`)
// Each lives in its own module so the work stays importable and testable without
// running the hook as a side effect.
//
// Imports here MUST stay stdlib-only — GHA runs this file directly from the
// checked-out action repo, which has no node_modules for sha-pinned consumers.
// `entryPost.stdlibOnly.test.ts` walks the transitive graph and enforces it.

import { runCodexWriteback } from "#app/utils/agent/codexWriteback";
import { reportTerminalStatus } from "#app/utils/cloud/runTerminalStatus";
import { revokeRunToken } from "#app/utils/cloud/runTokenRevoke";
import * as core from "#app/utils/github/ghaCore";
import { cleanupManagedSettings } from "#app/utils/setup/managedSettingsCleanup";
import { cleanupTempDir } from "#app/utils/setup/tempDirCleanup";

// Independent and unordered: neither depends on the other, and one failing must
// not skip the other. `allSettled` (not `all`) is what guarantees that — a
// rejected write-back would otherwise swallow the terminal report, which is
// exactly the run that most needs it. The temp-dir removal runs LAST so nothing
// the other two read can be pulled out from under them.
void Promise.allSettled([
  runCodexWriteback().catch((err) => {
    core.warning(`codex post-hook: unexpected error — ${err}`);
  }),
  // a cancelled or crashed main step never reaches its own removal of the Claude
  // managed settings, which would otherwise stay in /etc for the next job.
  Promise.resolve()
    .then(() => cleanupManagedSettings())
    .catch((err) => {
      core.warning(`managed-settings post-hook: unexpected error — ${err}`);
    }),
  // The revoke authenticates with the token the terminal report also uses, so it
  // goes second in the same chain: closing the trail first, revoking after.
  reportTerminalStatus()
    .catch((err) => {
      core.warning(`terminal post-hook: unexpected error — ${err}`);
    })
    .then(() => revokeRunToken())
    .catch((err) => {
      core.warning(`run-token revoke: unexpected error — ${err}`);
    }),
]).finally(cleanupTempDir);
