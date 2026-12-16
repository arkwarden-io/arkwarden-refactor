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
// The generic credential cover always applies in the sandbox itself; what is listed here only
// adds to it.

import { setSandboxHost } from "@arkwarden/sandbox/host";
import { configureShellNetwork } from "@arkwarden/sandbox/network";
import { shellEnv } from "@arkwarden/sandbox/shellEnv";
import { CONFIG_FILE, ENV_PREFIX, PRODUCT_SLUG } from "#app/brand";
import {
  defaultShellNetworkPolicy,
  WITHHELD_SHELL_NETWORK_HOSTS,
} from "#app/mcp/allowListDefaults";
import {
  configSealPaths,
  harnessAssets,
  harnessPrivateDirs,
  prepareConfigSeal,
} from "#app/mcp/harnessSeal";
import { getTempDir, readTempDir } from "#app/utils/env";
import { FEDERATION_ENV_NAMES, FEDERATION_TOKEN_FILE_ENV } from "#app/utils/federationEnvNames";

/**
 * Where the Action keeps the secrets it writes to disk (the codex auth file and anything that
 * lands beside it). Every launch covers it with an empty tmpfs.
 */
const DATA_DIR = `/var/lib/${PRODUCT_SLUG}`;

/**
 * Variables the sandbox's own lists do not know:
 *   - the variables of Anthropic's workload identity federation, which Claude Code reads and
 *     the Action sets up,
 *   - the project access token a GitLab write run pushes with,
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
  label: PRODUCT_SLUG,
  tempDir: readTempDir,
  requireTempDir: () => getTempDir(),
  dataDirs: [DATA_DIR],
  // the config trees must exist to be sealed, and they are sealed whole (not by prefix); a tree
  // that cannot be made safe throws, which refuses the launch
  sealedPaths: (tempDir) => {
    prepareConfigSeal(tempDir);
    return [...configSealPaths(tempDir), ...harnessAssets(tempDir)];
  },
  // the git askpass scripts carry a live token code: hidden, not just read-only; the engine's
  // git runs outside the namespace and still reads them
  hiddenPaths: (tempDir) => harnessPrivateDirs(tempDir),
  credentialEnv: { names: HOST_CREDENTIAL_NAMES, pointers: HOST_CREDENTIAL_POINTERS },
  networkOptOutHint:
    "Set `shell_network: open` in the repo config to run it with unrestricted network access instead.",
  egressRefusedMessage: (host, reason) =>
    `» shell network: refused ${host} (${reason}). ${
      WITHHELD_SHELL_NETWORK_HOSTS.includes(host)
        ? "If the run needs it, the workflow sets the shell_network_restore input (it cannot come from a file in the checkout)"
        : `If the run needs it, add the host under shell_network_allow in ${CONFIG_FILE} on the base branch`
    }`,
  scopedEgressStartedMessage: (hostCount) =>
    `» shell network: a command that runs the tree's own code gets ${hostCount} allow-listed hosts (GitHub only where its modules and providers name it)`,
  openNetworkMessage: `» shell network: ${CONFIG_FILE} sets shell_network: open, so the sandboxed shell has unrestricted network access and anything it can read can be sent out of the run`,
});

// until the run's payload sets its own (`prepareRuntime`), the shell gets the defaults, not an
// empty list
configureShellNetwork(defaultShellNetworkPolicy());

/** The env for the sandboxed shell and everything run in its sandbox (`@arkwarden/sandbox/shellEnv`). */
export { shellEnv };
