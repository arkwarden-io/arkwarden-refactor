// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What this Action adds to the scanner's sandbox, bound once.
 *
 * The scanners run in `@arkwarden/sandbox`, which starts nothing until a host is bound
 * (`setSandboxHost`). The package's own host carries what only the scanner knows; this module
 * adds what only this Action knows: the variables of Anthropic's workload identity federation
 * and the token file one of them names, which Claude Code reads and the Action sets up. They are
 * dropped from every environment and hidden from every command the scanners start, as they are
 * from the agent's shell (`src/mcp/sandboxHost.ts`).
 *
 * The sandbox keeps one host per process, so the binding is idempotent here (a test that resets
 * its modules loads this file again) and a second, different host throws. `src/scan/index.ts`
 * loads this file, so every path to the scanner has the host before the first scan.
 */
import { installScanSandbox } from "@arkwarden/scan";
import { FEDERATION_ENV_NAMES, FEDERATION_TOKEN_FILE_ENV } from "#app/utils/federationEnvNames";

const BOUND = Symbol.for("arkwarden.refactor.scanSandboxBound");

function bindScanSandbox(): void {
  const scope = globalThis as unknown as Record<symbol, boolean | undefined>;
  if (scope[BOUND]) return;
  installScanSandbox({
    credentialEnv: { names: FEDERATION_ENV_NAMES, pointers: [FEDERATION_TOKEN_FILE_ENV] },
  });
  scope[BOUND] = true;
}

bindScanSandbox();
