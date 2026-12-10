// Runs from the `post:` hook (entryPost.ts), so imports here MUST stay
// stdlib-only — `entryPost.stdlibOnly.test.ts` walks the transitive graph.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import * as core from "#app/utils/github/ghaCore";
import { requireTrustedBinary } from "#app/utils/trustedBinary";

export const MANAGED_SETTINGS_DIR = "/etc/claude-code";
export const MANAGED_SETTINGS_PATH = `${MANAGED_SETTINGS_DIR}/managed-settings.json`;

/** `$GITHUB_STATE` key the Claude harness writes and `cleanupManagedSettings()` reads. */
export const MANAGED_SETTINGS_STATE_KEY = "arkwarden_managed_settings";

export function managedSettingsDigest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export type ManagedSettingsRemoval = "removed" | "foreign" | "failed";

/**
 * Take the managed settings file away. Best effort, never throws: the file holds
 * no credential, only deny rules and hook paths into a temp dir.
 *
 * With `expectedDigest`, a file whose content is no longer ours is left alone. On
 * a runner shared by two jobs the later one overwrites the earlier one's file, and
 * the earlier one finishing must not strip the policy the later one is running
 * under. A file that cannot be read goes to `rm -f` all the same: it is either
 * already gone (nothing to do) or not ours to judge.
 */
export function removeManagedSettingsFile(
  path: string = MANAGED_SETTINGS_PATH,
  expectedDigest?: string,
): { outcome: ManagedSettingsRemoval; error?: unknown } {
  if (expectedDigest) {
    let current: string | undefined;
    try {
      current = readFileSync(path, "utf8");
    } catch {
      current = undefined;
    }
    if (current !== undefined && managedSettingsDigest(current) !== expectedDigest) {
      return { outcome: "foreign" };
    }
  }
  try {
    execFileSync(requireTrustedBinary("sudo"), ["-n", "rm", "-f", path], {
      stdio: "ignore",
      timeout: 10_000,
    });
    return { outcome: "removed" };
  } catch (error) {
    return { outcome: "failed", error };
  }
}

/**
 * Post-step counterpart of the main step's own clean-up. The main step removes the
 * file when the agent run returns, but a cancelled, timed-out or crashed step never
 * gets there, and the file would stay in /etc for every later Claude Code run on a
 * persistent runner. Reads the path and digest the main step saved, and removes the
 * file only if it is still the one this run wrote.
 */
export function cleanupManagedSettings(): void {
  const raw = core.getState(MANAGED_SETTINGS_STATE_KEY);
  if (!raw) return;
  let path: unknown;
  let digest: unknown;
  try {
    ({ path, digest } = JSON.parse(raw) as { path?: unknown; digest?: unknown });
  } catch {
    return;
  }
  // only ever touch the one file the harness manages
  if (path !== MANAGED_SETTINGS_PATH || typeof digest !== "string") return;
  // the usual case: the main step already took it away
  if (!existsSync(path)) return;
  const { outcome, error } = removeManagedSettingsFile(path, digest);
  if (outcome === "removed") core.info(`post-hook: removed managed settings ${path}`);
  else if (outcome === "failed") {
    core.warning(`post-hook: could not remove ${path} — ${error}`);
  }
}
