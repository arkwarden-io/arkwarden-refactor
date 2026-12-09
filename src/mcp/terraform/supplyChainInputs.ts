/**
 * What the supply-chain rules read that is not Terraform source: lock files, CI pipeline files and
 * dependency-bot configuration.
 *
 * Read once per scan, through the scan's [[TreeSnapshot]] so a file another reader already read is
 * not read again. Fixed locations rather than a walk for the pipeline and bot files: every CI system
 * and both bots look in a short, documented list of places, and a walk for `*.yml` would pull in the
 * whole repository's YAML to find the dozen that matter.
 *
 * The lock files ARE found by a walk, because a lock file sits beside each root wherever it is. That
 * walk is bounded, so it reports whether it was cut short; a rule that argues from a lock file's
 * ABSENCE must go quiet when it was, since the file may simply not have been reached.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { TextFile } from "#app/mcp/terraform/ciSupplyChain";
import { run } from "#app/mcp/terraform/subprocess";
import type { TreeSnapshot } from "#app/mcp/treeSnapshot";
import { TreeSnapshot as Snapshot } from "#app/mcp/treeSnapshot";

export interface SupplyChainInputs {
  /** repo-relative posix path of each `.terraform.lock.hcl` to its text. */
  lockFiles: ReadonlyMap<string, string>;
  /** true when the lock-file walk stopped at its file or depth limit. */
  lockWalkTruncated: boolean;
  /** CI pipeline definitions. */
  ci: readonly TextFile[];
  /** true when a pipeline file was not read (over the per-file limit or the total-bytes budget),
   *  so a rule that argues from what the pipelines do not contain must say so, not pass. */
  ciTruncated: boolean;
  /** repo-relative paths of the pipeline files not read. */
  ciSkipped: readonly string[];
  /** Dependabot and Renovate configuration. */
  updater: readonly TextFile[];
}

export const NO_SUPPLY_CHAIN_INPUTS: SupplyChainInputs = {
  lockFiles: new Map(),
  lockWalkTruncated: false,
  ci: [],
  ciTruncated: false,
  ciSkipped: [],
  updater: [],
};

/** a lock file or pipeline file bigger than this is not what it claims to be; skipped, not read. */
const MAX_FILE_BYTES = 512 * 1024;

/**
 * Total bytes of pipeline files read in one scan. A budget in bytes rather than a count of files:
 * a count drops files silently and in directory order, which is the order an attacker who adds a
 * hundred empty workflows controls. When the budget runs out the file is skipped and the scan says so.
 */
const MAX_CI_BYTES = 8 * 1024 * 1024;

const CI_FILES = [
  ".gitlab-ci.yml",
  ".gitlab-ci.yaml",
  "azure-pipelines.yml",
  "azure-pipelines.yaml",
  "bitbucket-pipelines.yml",
  ".circleci/config.yml",
  "Jenkinsfile",
  "buildspec.yml",
  ".buildkite/pipeline.yml",
  "cloudbuild.yaml",
  "cloudbuild.yml",
];

const CI_DIRS = [".github/workflows", ".azure-pipelines"];

const UPDATER_FILES = [
  ".github/dependabot.yml",
  ".github/dependabot.yaml",
  "renovate.json",
  "renovate.json5",
  ".renovaterc",
  ".renovaterc.json",
  ".renovaterc.json5",
  ".github/renovate.json",
  ".github/renovate.json5",
  ".gitlab/renovate.json",
  ".gitlab/renovate.json5",
];

export function readSupplyChainInputs(
  cwd: string,
  snap: TreeSnapshot = new Snapshot(),
): SupplyChainInputs {
  const readText = (rel: string): TextFile | null => {
    const text = snap.text(join(cwd, rel), MAX_FILE_BYTES);
    return text === null ? null : { path: rel, text };
  };

  const walk = snap.walk(cwd, ".terraform.lock.hcl");
  const lockFiles = new Map<string, string>();
  for (const rel of walk.files) {
    const posix = rel.replace(/\\/g, "/");
    // the walk matches by suffix, so `foo.terraform.lock.hcl` would qualify: only the real name does
    if (posix.split("/").pop() !== ".terraform.lock.hcl") continue;
    const text = snap.text(join(cwd, rel), MAX_FILE_BYTES);
    if (text !== null) lockFiles.set(posix, text);
  }

  const ci: TextFile[] = [];
  const ciSkipped: string[] = [];
  let ciBytes = 0;
  // `listed`: the directory listing named the file, so it exists and a failure to stat or read it is
  // a skip to report. A fixed name that is simply absent is normal, and is not.
  const readCi = (rel: string, listed: boolean): void => {
    const size = snap.size(join(cwd, rel));
    if (size === null) {
      if (listed || existsSync(join(cwd, rel))) ciSkipped.push(rel);
      return;
    }
    // a file over the per-file limit, or one that would pass the total budget, is skipped — and recorded
    if (size > MAX_FILE_BYTES || ciBytes + size > MAX_CI_BYTES) {
      ciSkipped.push(rel);
      return;
    }
    // `null` is a read failure; an empty file reads as `""` and is a file with nothing in it
    const file = readText(rel);
    if (file === null) {
      ciSkipped.push(rel);
      return;
    }
    ciBytes += size;
    ci.push(file);
  };
  for (const dir of CI_DIRS) {
    for (const abs of snap.filesIn(join(cwd, dir), [".yml", ".yaml"])) {
      readCi(`${dir}/${abs.split(/[\\/]/).pop()}`, true);
    }
  }
  for (const rel of CI_FILES) readCi(rel, false);

  const updater: TextFile[] = [];
  for (const rel of UPDATER_FILES) {
    const file = readText(rel);
    if (file) updater.push(file);
  }

  return {
    lockFiles,
    lockWalkTruncated: walk.truncated !== null,
    ci,
    ciTruncated: ciSkipped.length > 0,
    ciSkipped,
    updater,
  };
}

/**
 * ISO date of git's last commit to `path`, or null when git cannot say (absent, not a repository,
 * file never committed). Used only to date a lock file, never to read it.
 */
export function lastCommitDate(cwd: string, path: string): string | null {
  const result = run("git", ["log", "-1", "--format=%cI", "--", path], cwd);
  if (result.status !== 0) return null;
  const date = result.stdout.trim();
  return date === "" ? null : date;
}
