/**
 * The `terraform init` output a tool leaves in the checkout, and undoing it.
 *
 * Validate inits every root in place. In a review that dirties the checkout the
 * agent then works in; in a write mode it is worse — the push refuses a dirty
 * tree, and an editor that deletes the files by hand spends turns on it, or
 * commits a lock file the repository never had.
 */
import { rmSync } from "node:fs";
import { join, posix } from "node:path";
import { sealStashedInit, stashInit } from "#app/mcp/terraform/initStash";
import { forgetTerraformInit } from "#app/mcp/terraform/scanners";
import { run } from "#app/mcp/terraform/subprocess";
import { log } from "#app/utils/cli";

const LOCK_FILE = ".terraform.lock.hcl";
const INIT_ARTEFACTS = new Set([".terraform", LOCK_FILE]);

export interface InitArtefacts {
  /** init output git neither tracks nor ignores. */
  untracked: Set<string>;
  /** committed lock files with uncommitted changes. */
  modifiedLocks: Set<string>;
}

/**
 * The `terraform init` output in the checkout, as repo-relative paths; null
 * outside a git checkout. A committed lock file counts once it is modified:
 * init adds the runner's platform hash to one made on another platform (a
 * lock file from a Mac lacks the linux hash).
 */
export function initArtefacts(cwd: string): InitArtefacts | null {
  const r = run("git", ["status", "--porcelain=v1", "-z", "--untracked-files=normal"], cwd);
  if (r.status !== 0) return null;
  const entries = r.stdout.split("\0");
  const isArtefact = (p: string) => INIT_ARTEFACTS.has(posix.basename(p.replace(/\/$/, "")));
  return {
    untracked: new Set(
      entries
        .filter((e) => e.startsWith("?? "))
        .map((e) => e.slice(3))
        .filter(isArtefact),
    ),
    modifiedLocks: new Set(
      entries
        .filter((e) => e[1] === "M" && e[2] === " ")
        .map((e) => e.slice(3))
        .filter((p) => posix.basename(p) === ".terraform.lock.hcl"),
    ),
  };
}

/**
 * Undo what the gate scan's init did to the checkout: remove the artefacts it
 * created and restore the committed lock files it changed. Validate inits every
 * root in place, and a checkout that is dirty before the agent starts makes
 * `checkout_pr` refuse — or, on a committing run, ships the change in the fix.
 * What was there before the scan is left alone.
 *
 * What it removes is set aside first (see `initStash.ts`), and the init state is
 * kept: the next scan puts a root's output back in place of an init, so a loop of
 * validate, equivalence check and gate calls inits each root once. A root whose
 * output could not be set aside is forgotten and inits again.
 */
export function removeNewInitArtefacts(
  cwd: string,
  before: InitArtefacts | null,
  by: string,
): void {
  if (!before) return;
  const top = run("git", ["rev-parse", "--show-toplevel"], cwd).stdout.trim();
  const after = initArtefacts(cwd);
  const created = [...(after?.untracked ?? [])].filter((p) => !before.untracked.has(p));
  const changed = [...(after?.modifiedLocks ?? [])].filter((p) => !before.modifiedLocks.has(p));
  if (!top || created.length + changed.length === 0) return;
  // per root: what its init left in the checkout
  const roots = new Map<string, { dir: boolean; lock: boolean }>();
  const note = (p: string, lock: boolean) => {
    const root = join(top, posix.dirname(p.replace(/\/$/, "")));
    const what = roots.get(root) ?? { dir: false, lock: false };
    if (lock) what.lock = true;
    else what.dir = true;
    roots.set(root, what);
  };
  for (const p of created) note(p, posix.basename(p.replace(/\/$/, "")) === LOCK_FILE);
  for (const p of changed) note(p, true);
  for (const [root, what] of roots) {
    if (!stashInit(root, what)) forgetTerraformInit(root);
  }
  for (const p of created) rmSync(join(top, p), { recursive: true, force: true });
  if (changed.length > 0) run("git", ["checkout", "--", ...changed], top);
  for (const root of roots.keys()) sealStashedInit(root);
  log.info(
    `» ${by}: removed ${created.length} terraform init artefact(s) from the checkout` +
      (changed.length ? `, restored ${changed.length} committed lock file(s)` : ""),
  );
}
