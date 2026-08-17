import { ensurePackageManager as ensureSharedPackageManager } from "@infraweaver-io/core/packageManager";
import { spawn } from "@infraweaver-io/sandbox/subprocess";

export type {
  PackageManagerSpec,
  SupportedPackageManager,
} from "@infraweaver-io/core/packageManager";
export {
  packageManagerBinDir,
  resolvePackageManagerSpec,
} from "@infraweaver-io/core/packageManager";

export interface EnsurePackageManagerParams {
  spec: import("@infraweaver-io/core/packageManager").PackageManagerSpec;
  /** directory to install the corepack shim into (see `packageManagerBinDir`).
   * prepended to PATH so the pinned binary resolves by name. */
  binDir: string;
}

/**
 * Ensure the requested package manager is on PATH at the declared version,
 * provisioning via corepack when applicable. Never throws: network failure,
 * missing corepack and range-only versions all degrade to "log warning, return
 * false".
 */
export async function ensurePackageManager(params: EnsurePackageManagerParams): Promise<boolean> {
  return ensureSharedPackageManager({ ...params, run: spawn });
}
