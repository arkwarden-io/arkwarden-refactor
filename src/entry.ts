#!/usr/bin/env node

import { runInfraweaverCli } from "#app/runCli";
import { discardOidcHandoff, reexecWithoutOidc } from "#app/utils/oidcHandoff";

// First, before anything else exists in this process: when the job's OIDC request variables
// are present, become a fresh `node` without them (same pid, so the exit code and signals are
// this process's own) and pick the run up there. Unsetting them in-process is not enough,
// because /proc/<pid>/environ keeps the block the process was started with, and the model's
// shell can read that. See `#app/utils/oidcHandoff`. When the variables are present and this
// process cannot be replaced, the step fails here rather than run with them.
try {
  reexecWithoutOidc();
} catch (error) {
  console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

// a handoff the engine never picked up (the bootstrap failed before the CLI started)
process.once("exit", discardOidcHandoff);

await runInfraweaverCli({
  cliArgs: ["gha"],
});
