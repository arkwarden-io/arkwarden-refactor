/** stdlib-only GitHub Actions helpers for entryPost.ts (no node_modules). */

import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { readRawEnv, runnerEnv } from "#app/utils/processEnv";

export function getState(name: string): string {
  return readRawEnv(`STATE_${name}`) ?? "";
}

/**
 * Persist state for this step's `post:` hook — the stdlib equivalent of
 * `@actions/core`'s `saveState`.
 *
 * The heredoc framing is not decoration: GitHub parses `$GITHUB_STATE` line by
 * line, so a value containing a newline written as a bare `name=value` would be
 * read as a truncated value followed by garbage lines. `@actions/core` uses the
 * same `name<<delimiter` form with a random delimiter, and the delimiter must be
 * random rather than fixed because a value that happened to contain it would
 * otherwise terminate the block early — which is how a crafted value smuggles
 * additional state entries in.
 *
 * Silent no-op off GitHub Actions (`$GITHUB_STATE` unset), where there is no post
 * hook to read it.
 */
export function saveState(name: string, value: string): void {
  const file = runnerEnv.GITHUB_STATE;
  if (!file) return;
  const delimiter = `ghadelimiter_${randomUUID()}`;
  if (name.includes(delimiter) || value.includes(delimiter)) {
    throw new Error(`saveState: value for ${name} contains the delimiter`);
  }
  appendFileSync(file, `${name}<<${delimiter}\n${value}\n${delimiter}\n`, "utf8");
}

export function info(message: string): void {
  console.log(message);
}

export function warning(message: string): void {
  // the runner reads workflow commands line by line: escape as @actions/core does
  const escaped = message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  console.log(`::warning::${escaped}`);
}
