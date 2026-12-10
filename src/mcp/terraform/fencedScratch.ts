/**
 * A scratch directory the agent's shell cannot read or write.
 *
 * The shell sees the temp dir; it does not see the engine data dir (`/var/lib/arkwarden`
 * is tmpfs-overlaid for it, and the agent's file tools deny it). What the engine sets aside
 * and later trusts again (a stashed init, a plugin cache) belongs in the second, not the
 * first. Outside CI there is no agent shell to fence off, so the temp dir is used. In CI
 * where the data dir cannot be made (no passwordless sudo) there is no safe place:
 * undefined, and the caller does without.
 */
import { accessSync, chmodSync, constants, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrapArkwardenDataDir } from "#app/utils/agent/codexHome";
import { isCiRun } from "#app/utils/processEnv";
import { ARKWARDEN_DATA_DIR } from "#app/utils/setup/stateGuard";

function dataDirWritable(): boolean {
  try {
    accessSync(ARKWARDEN_DATA_DIR, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** a fresh mode-0700 directory `<prefix>XXXXXX` out of the agent's reach, or undefined. */
export function fencedScratchDir(prefix: string): string | undefined {
  try {
    if (!isCiRun()) return mkdtempSync(join(tmpdir(), prefix));
    if (!dataDirWritable()) bootstrapArkwardenDataDir();
    if (!dataDirWritable()) return undefined;
    const dir = mkdtempSync(join(ARKWARDEN_DATA_DIR, prefix));
    chmodSync(dir, 0o700);
    return dir;
  } catch {
    return undefined;
  }
}
