import { dirname } from "node:path";
import {
  ensurePackageManager as ensureSharedPackageManager,
  type ProcessRunner,
} from "@arkwarden/core/packageManager";
import { spawn } from "@arkwarden/sandbox/subprocess";
import { nodeLauncher } from "#app/utils/setup/nodeShims";

export {
  packageManagerBinDir,
  resolvePackageManagerSpec,
} from "@arkwarden/core/packageManager";

export interface EnsurePackageManagerParams {
  spec: import("@arkwarden/core/packageManager").PackageManagerSpec;
  /** directory to install the corepack shim into (see `packageManagerBinDir`).
   * prepended to PATH so the pinned binary resolves by name. */
  binDir: string;
  /** how the corepack and version-probe commands run; the host, from a directory outside the
   * repository, when unset. The install's own runner can be passed to put provisioning on the
   * same path as the install. */
  run?: ProcessRunner;
}

/**
 * The directory provisioning commands run in: the run's own temp directory, never the
 * repository. A package manager reads the working tree it is started in (Yarn's `yarnPath`
 * and plugins in `.yarnrc.yml`, a `packageManager` field corepack resolves, `.npmrc`), so a
 * version probe started in the repository runs whatever the repository points it at.
 */
export function provisioningCwd(binDir: string): string {
  return dirname(binDir);
}

/**
 * Ensure the requested package manager is on PATH at the declared version,
 * provisioning via corepack when applicable. Never throws: network failure,
 * missing corepack and range-only versions all degrade to "log warning, return
 * false".
 */
export async function ensurePackageManager(params: EnsurePackageManagerParams): Promise<boolean> {
  const { run, ...rest } = params;
  const cwd = provisioningCwd(params.binDir);
  return ensureSharedPackageManager({
    ...rest,
    // the shared code names a directory for its version probe: the root, with no settings file above it
    run:
      run ??
      ((options) => spawn({ ...options, cmd: nodeLauncher(options.cmd), cwd: options.cwd ?? cwd })),
  });
}
