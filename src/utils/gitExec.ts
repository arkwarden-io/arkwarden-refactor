// The engine's own `git`: the shared runner of `@arkwarden/sandbox/gitExec`, bound to the git the
// engine trusts. It reads no user or system configuration, runs no program that the repository's own
// configuration names (hooks, drivers, pagers, helpers), and speaks https only; that module says how.
//
// It matters here because the engine's git runs outside the sandbox, in the process tree that holds
// the run's secrets, on a checkout whose `.git/config` an earlier step may have written to.

import { createGitExec } from "@arkwarden/sandbox/gitExec";
import { engineProgram } from "#app/utils/trustedBinary";

export {
  GIT_ISOLATION_ENV,
  GIT_PROGRAM_CONFIG,
  GIT_TRANSPORT_ENV as ENGINE_GIT_ENV,
  type GitExecOptions,
  isolatedGitEnv,
} from "@arkwarden/sandbox/gitExec";

export const { gitExec, gitExecAsync, repositoryDriverConfig } = createGitExec({
  program: () => engineProgram("git"),
});
