/**
 * CLI utilities
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

// re-export logging utilities for backward compatibility
export {
  formatIndentedField,
  formatJsonValue,
  formatUsageSummary,
  log,
  writeSummary,
} from "#app/utils/log";

/**
 * Finds a CLI executable path by checking if it's installed globally
 * @param name The name of the CLI executable to find
 * @returns The path to the CLI executable, or null if not found
 */
export function findCliPath(name: string): string | null {
  // `which` is POSIX-only. The action always runs on Linux, but this repo is
  // developed on Windows, where `which` does not exist and the lookup fails
  // silently as "not installed" — use `where` there. `where` can print several
  // matches, one per line, so take the first.
  const isWindows = process.platform === "win32";
  const result = spawnSync(isWindows ? "where" : "which", [name], { encoding: "utf-8" });
  if (result.status === 0 && result.stdout) {
    const cliPath = result.stdout.split(/\r?\n/)[0]?.trim();
    if (cliPath && existsSync(cliPath)) {
      return cliPath;
    }
  }
  return null;
}
