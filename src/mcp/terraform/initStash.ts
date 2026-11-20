/**
 * Where a root's `terraform init` output waits between tools.
 *
 * The tools that scan (validate, equivalence check, the findings gate) init every
 * root in the checkout and then take the output out again, so the tree stays clean
 * for the agent and for the push. Throwing it away made the next tool init every
 * root again, modules and all. It is set aside here instead — `.terraform` moved,
 * the lock file copied — and put back, in place of an init, when the next scan finds
 * the root's configuration unchanged. The checkout is left exactly as clean as before.
 *
 * Private to the process (a fresh `mkdtemp`), removed on exit.
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TERRAFORM_DIR = ".terraform";
const LOCK_FILE = ".terraform.lock.hcl";

interface Stashed {
  slot: string;
  /** `.terraform` was moved here. */
  hasDir: boolean;
  /** a copy of the lock file as init left it. */
  hasLock: boolean;
  /** the lock file as it stood once the tool had cleaned up (the committed one, or none). */
  lockAfter: string | null;
}

const stashed = new Map<string, Stashed>();
let stashRoot: string | undefined;

/** A root's identity, the same whichever way the checkout path was spelled. */
function keyOf(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}

function readLock(root: string): string | null {
  try {
    return readFileSync(join(root, LOCK_FILE), "utf8");
  } catch {
    return null;
  }
}

function moveTree(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (e) {
    // the checkout and the temp directory can be different file systems
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    rmSync(from, { recursive: true, force: true });
  }
}

function slotFor(key: string): string {
  if (!stashRoot) {
    const dir = mkdtempSync(join(tmpdir(), "iw-init-stash-"));
    stashRoot = dir;
    process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  }
  return join(stashRoot, createHash("sha256").update(key).digest("hex").slice(0, 16));
}

/** Forget what is set aside for `root`, and delete it. */
export function dropStashedInit(root: string): void {
  const key = keyOf(root);
  const s = stashed.get(key);
  if (!s) return;
  stashed.delete(key);
  rmSync(s.slot, { recursive: true, force: true });
}

/** Forget everything set aside. */
export function dropAllStashedInit(): void {
  for (const s of stashed.values()) rmSync(s.slot, { recursive: true, force: true });
  stashed.clear();
}

/** Whether `root` has init output waiting. */
export function hasStashedInit(root: string): boolean {
  return stashed.has(keyOf(root));
}

/**
 * Set `root`'s init output aside: move `.terraform` out of the checkout and copy the
 * lock file. The caller then removes the lock file or restores the committed one, and
 * calls {@link sealStashedInit}. False when it could not, with nothing left set aside.
 */
export function stashInit(root: string, what: { dir: boolean; lock: boolean }): boolean {
  const key = keyOf(root);
  dropStashedInit(root);
  const slot = slotFor(key);
  try {
    mkdirSync(slot, { recursive: true });
    let hasDir = false;
    if (what.dir && existsSync(join(root, TERRAFORM_DIR))) {
      moveTree(join(root, TERRAFORM_DIR), join(slot, TERRAFORM_DIR));
      hasDir = true;
    }
    let hasLock = false;
    if (what.lock && existsSync(join(root, LOCK_FILE))) {
      copyFileSync(join(root, LOCK_FILE), join(slot, LOCK_FILE));
      hasLock = true;
    }
    stashed.set(key, { slot, hasDir, hasLock, lockAfter: null });
    return true;
  } catch {
    // part may have moved: put nothing back, and leave the root to be re-initialised
    rmSync(slot, { recursive: true, force: true });
    return false;
  }
}

/** Record the lock file as the tool left the checkout, so a lock file edited since is noticed. */
export function sealStashedInit(root: string): void {
  const s = stashed.get(keyOf(root));
  if (s) s.lockAfter = readLock(root);
}

/**
 * Put `root`'s init output back in the checkout. False when there is nothing to
 * restore, or the lock file was edited since it was set aside — then the root needs
 * a real init. Either way what was set aside is gone afterwards.
 */
export function restoreStashedInit(root: string): boolean {
  const key = keyOf(root);
  const s = stashed.get(key);
  if (!s) return false;
  stashed.delete(key);
  try {
    if (readLock(root) !== s.lockAfter) return false;
    if (s.hasDir && !existsSync(join(root, TERRAFORM_DIR))) {
      moveTree(join(s.slot, TERRAFORM_DIR), join(root, TERRAFORM_DIR));
    }
    if (s.hasLock) copyFileSync(join(s.slot, LOCK_FILE), join(root, LOCK_FILE));
    return true;
  } catch {
    rmSync(join(root, TERRAFORM_DIR), { recursive: true, force: true });
    return false;
  } finally {
    rmSync(s.slot, { recursive: true, force: true });
  }
}
