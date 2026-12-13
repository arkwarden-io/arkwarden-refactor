import { readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Text written by a third party that is not a GitHub user: a registry module's
 * description, a module's own README and source fetched by `terraform init`, a
 * provider's schema. A run that read it is not an outsider run (the author is not
 * a commenter, and a refactor legitimately adopts registry modules, so push and
 * pull requests stay open), but what the model WRITES afterwards must not be
 * stored: learnings and the PR summary are served to every later run of the
 * repository, including runs with write authority.
 *
 * It imports nothing from the rest of the engine, because `utils/cloud/learnings.ts`
 * and the scanners reach it: it names the one field of the run state it reads and
 * writes rather than importing the run state's type.
 */

/** The part of the run state this module reads and writes. */
interface ThirdPartyTextState {
  thirdPartyTextReason?: string;
}

const REASON_FETCHED =
  "this run's workspace holds modules fetched by terraform init, whose text the agent can read";

/** Record that the run read third-party text; the first reason is kept. */
export function noteReadThirdPartyText(toolState: ThirdPartyTextState, what: string): void {
  toolState.thirdPartyTextReason ??= `this run read ${what}, which a third party wrote`;
}

/**
 * Set once the engine's own `terraform init` installed a module into any root.
 * Process-wide like the tree-trust decision (one run is one process), and not read
 * back from the disk: an init's output can be moved out of the checkout later.
 */
let enginePulledModules = false;

/** Whether `<root>/.terraform/modules` holds an installed module (not just its manifest). */
function holdsFetchedModule(root: string): boolean {
  try {
    return readdirSync(join(root, ".terraform", "modules")).some(
      (entry) => entry !== "modules.json",
    );
  } catch {
    return false;
  }
}

/** Call right after a successful `terraform init` of `root`. */
export function noteModulesFetched(root: string): void {
  if (holdsFetchedModule(root)) enginePulledModules = true;
}

/** test seam */
export function resetThirdPartyText(): void {
  enginePulledModules = false;
}

const WALK_MAX_DEPTH = 8;
const WALK_MAX_DIRS = 5000;
const WALK_SKIP = new Set(["node_modules", ".git", ".terraform"]);

/** Whether any directory under `cwd` (a Terraform root at any depth) holds fetched modules.
 *  Bounded; never follows a symlink, and does not enter dependency or VCS directories. */
function anyRootHoldsFetchedModule(cwd: string): boolean {
  const queue: [string, number][] = [[cwd, 0]];
  let visited = 0;
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const [dir, depth] = next;
    if (++visited > WALK_MAX_DIRS) return false;
    if (holdsFetchedModule(dir)) return true;
    if (depth >= WALK_MAX_DEPTH) continue;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      // a symlink reports isDirectory() false, so it is not followed
      if (entry.isDirectory() && !WALK_SKIP.has(entry.name)) {
        queue.push([join(dir, entry.name), depth + 1]);
      }
    }
  }
  return false;
}

/**
 * Why this run's persisted notes cannot be trusted because of third-party text, or
 * undefined. Besides the tools that mark the run, a run in which `terraform init`
 * installed modules into any root is covered: the shell and the native Read tool can
 * read their READMEs and source without any tool of ours seeing it. Both the engine's
 * own init (remembered) and modules found under `cwd` count.
 */
export function thirdPartyTextReason(
  toolState: ThirdPartyTextState,
  cwd: string,
): string | undefined {
  if (toolState.thirdPartyTextReason !== undefined) return toolState.thirdPartyTextReason;
  if (enginePulledModules || anyRootHoldsFetchedModule(cwd)) return REASON_FETCHED;
  return undefined;
}
