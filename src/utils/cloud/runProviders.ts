// SPDX-License-Identifier: AGPL-3.0-only
import { type RunProvider, sanitizeRunProviders } from "@arkwarden/report-contract/contract";
import {
  maskNonCode,
  parseBlocks,
  readTextWithinCwd,
  walkFilesBySuffixDetailed,
} from "#app/scan/index";

/**
 * The provider versions a run's repository uses, read from the `.terraform.lock.hcl` files of its
 * Terraform and OpenTofu roots, so the Cloud can say which provider versions its runs saw (AWS 6.x,
 * azurerm 5.x). A lock file records the version `init` actually selected, which a
 * `required_providers` constraint does not, so it is the only place the answer is.
 *
 * Advisory, like the other run dimensions: a repository with no lock file, a file this cannot read
 * and one that is not valid HCL all leave the field out of the report, and none can fail the run.
 */

const LOCK_FILE = ".terraform.lock.hcl";

/** deeper than any root layout seen in practice; the walk also skips `.terraform` and `node_modules` and does not follow links */
const LOCK_WALK_MAX_DEPTH = 8;
/** the most lock files read: a monorepo with more roots than this still reports the first ones, in path order */
const LOCK_FILE_CAP = 200;
/** a lock file is a few KB per provider; one over this is not one */
const LOCK_FILE_MAX_BYTES = 256 * 1024;

const VERSION = /(?:^|\n)[ \t]*version[ \t]*=[ \t]*"([^"\n]+)"/;

function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Every `{ source, version }` entry of one lock file; text that does not parse yields none. */
export function lockedProvidersOf(text: string): RunProvider[] {
  const found: RunProvider[] = [];
  for (const block of parseBlocks(maskNonCode(text), ["provider"])) {
    const source = block.labels[0];
    const version = VERSION.exec(block.body)?.[1];
    if (source !== undefined && version !== undefined) found.push({ source, version });
  }
  return found;
}

/**
 * The providers locked under `root`, de-duplicated across roots and sorted by source then version,
 * or undefined when none is found. Each entry is checked by `sanitizeRunProviders`, which also caps
 * the list at the contract's limit.
 */
export function runProvidersOf(root: string): RunProvider[] | undefined {
  try {
    const walk = walkFilesBySuffixDetailed(root, LOCK_FILE, LOCK_WALK_MAX_DEPTH, LOCK_FILE_CAP);
    const seen = new Map<string, RunProvider>();
    for (const rel of walk.files) {
      if (rel.split("/").pop() !== LOCK_FILE) continue;
      const text = readTextWithinCwd(root, rel, LOCK_FILE_MAX_BYTES);
      if (text === null) continue;
      for (const provider of lockedProvidersOf(text)) {
        seen.set(`${provider.source}\0${provider.version}`, provider);
      }
    }
    const sorted = [...seen.values()].sort(
      (a, b) => byCodeUnit(a.source, b.source) || byCodeUnit(a.version, b.version),
    );
    return sanitizeRunProviders(sorted);
  } catch {
    return undefined;
  }
}
