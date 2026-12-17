// What this Action adds to the sandbox, and the one place it does.
//
// The sandbox is `@arkwarden/sandbox`: the namespace runner, the seals, the egress proxy, the
// shell's environment and the credential cover. It needs a host before it starts any command
// (`setSandboxHost`), and takes from it what only the host knows: where the run keeps its
// files, which of them to seal or hide, the credential variables its own tools read, the
// default network allow-list and the wording of what it tells its users. This module installs
// that host once, when it is first imported, so every command the sandbox starts, the agent's
// shell, the lifecycle hooks, Terraform and the scanners, gets the same lists. Every module
// that starts a sandboxed command imports it (for `shellEnv`, or for its side effect).
//
// The host is built from the scanner's own (`createScanSandboxHost`, through `src/scan/host.ts`): its
// label, run temp dir, secret store and wording, and the credential variable its report step
// reads. What is passed here is what only the agent's shell needs on top: the federation and
// service-account credentials, the harness's config trees to seal and the askpass directories to
// hide. The package keeps one host per process, so this is the only place that binds it, and
// `src/scan/sandbox.ts` imports this module so the scanners cannot start first. The generic
// credential cover always applies in the sandbox itself; what is listed here only adds to it.

import { setSandboxHost } from "@arkwarden/sandbox/host";
import { configureShellNetwork } from "@arkwarden/sandbox/network";
import { shellEnv } from "@arkwarden/sandbox/shellEnv";
import { ENV_PREFIX } from "#app/brand";
import { defaultShellNetworkPolicy } from "#app/mcp/allowListDefaults";
import {
  configSealPaths,
  harnessAssets,
  harnessPrivateDirs,
  prepareConfigSeal,
} from "#app/mcp/harnessSeal";
import { resolveRequireSandbox } from "#app/mcp/requireSandbox";
import { createScanSandboxHost } from "#app/scan/host";
import { FEDERATION_ENV_NAMES, FEDERATION_TOKEN_FILE_ENV } from "#app/utils/federationEnvNames";

/**
 * Variables the sandbox's own lists do not know:
 *   - the variables of Anthropic's workload identity federation, which Claude Code reads and
 *     the Action sets up,
 *   - the project access token a GitLab write run pushes with (the scanner's host names it too),
 *   - the Vertex service-account key, a credential document under a name the shared secret
 *     patterns do not recognise (`*_JSON`); `inherit` would hand it to the shell, which has no
 *     use for it (the model runs outside it).
 */
const HOST_CREDENTIAL_NAMES: readonly string[] = [
  ...FEDERATION_ENV_NAMES,
  `${ENV_PREFIX}GITLAB_TOKEN`,
  "VERTEX_SERVICE_ACCOUNT_JSON",
];

/** The job's OIDC token file the action keeps fresh: a pointer to a credential, hidden too. */
const HOST_CREDENTIAL_POINTERS: readonly string[] = [FEDERATION_TOKEN_FILE_ENV];

setSandboxHost({
  ...createScanSandboxHost({
    credentialEnv: { names: HOST_CREDENTIAL_NAMES, pointers: HOST_CREDENTIAL_POINTERS },
    // the config trees must exist to be sealed, and they are sealed whole (not by prefix); a tree
    // that cannot be made safe throws, which refuses the launch
    sealedPaths: (tempDir) => {
      prepareConfigSeal(tempDir);
      return [...configSealPaths(tempDir), ...harnessAssets(tempDir)];
    },
    // the git askpass scripts carry a live token code: hidden, not just read-only; the engine's
    // git runs outside the namespace and still reads them
    hiddenPaths: (tempDir) => harnessPrivateDirs(tempDir),
  }),
  // the `require_sandbox` input or ARKWARDEN_REQUIRE_SANDBOX: refuse a command the runner cannot
  // sandbox (and sandbox on a CI the package does not recognise) instead of running it bare; an
  // unreadable value throws here, so the run does not start
  requireSandbox: resolveRequireSandbox(),
});

// until the run's payload sets its own (`prepareRuntime`), the shell gets the defaults, not an
// empty list
configureShellNetwork(defaultShellNetworkPolicy());

/** The env for the sandboxed shell and everything run in its sandbox (`@arkwarden/sandbox/shellEnv`). */
export { shellEnv };
