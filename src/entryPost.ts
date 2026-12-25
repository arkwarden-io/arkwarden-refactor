#!/usr/bin/env node
//
// GitHub Actions `post:` entry point. Runs after the main step regardless of
// exit status (cancellation, timeout, unhandled error).
//
// Four jobs, all of which must survive the main step dying:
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

import { reportTerminalStatus } from "#app/utils/cloud/runTerminalStatus";
import { revokeRunToken } from "#app/utils/cloud/runTokenRevoke";
import * as core from "#app/utils/github/ghaCore";
import { cleanupManagedSettings } from "#app/utils/setup/managedSettingsCleanup";
import { cleanupTempDir } from "#app/utils/setup/tempDirCleanup";

// `allSettled` (not `all`) is what guarantees one failing job never skips another. Two
// orderings hold:
//   - the run-token revoke waits for the terminal report, which authenticates with that token.
//   - the temp-dir removal runs LAST so nothing the others read is pulled out from under them.
const terminal = reportTerminalStatus().catch((err) => {
  core.warning(`terminal post-hook: unexpected error — ${err}`);
});

void Promise.allSettled([
  // a cancelled or crashed main step never reaches its own removal of the Claude
  // managed settings, which would otherwise stay in /etc for the next job.
  Promise.resolve()
    .then(() => cleanupManagedSettings())
    .catch((err) => {
      core.warning(`managed-settings post-hook: unexpected error — ${err}`);
    }),
  terminal
    .then(() => revokeRunToken())
    .catch((err) => {
      core.warning(`run-token revoke: unexpected error — ${err}`);
    }),
]).finally(cleanupTempDir);
