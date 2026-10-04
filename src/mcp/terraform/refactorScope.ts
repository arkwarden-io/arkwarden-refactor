/**
 * What a Refactor run may propose, beyond what the detectors find.
 *
 * EXAMPLES ARE NOT REFACTORED BY DEFAULT. An `examples/` root is documentation
 * that happens to plan: its resources exist to show a caller how to use the
 * module, so they repeat on purpose, and a PR that consolidates or extracts them
 * rewrites the docs to save nobody anything. The `refactor_examples` input opts
 * back in.
 *
 * A REUSABLE MODULE IS REPORTED, NOT RESTRUCTURED. A repository whose root
 * configures no provider and no backend, and ships `examples/`, is a module other
 * people call (terraform-aws-vpc, say). Moving its resources into a submodule is
 * provably equivalent, and still churn for every consumer: their plans gain a
 * wall of `moved` addresses for no change in what they get. There, extraction
 * and normalisation candidates come back marked `report_only` — named in the
 * run's summary, never opened as a PR. Consolidating roots that duplicate each
 * other is unaffected: that removes real duplication, not style.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** true for a path inside an `examples/` (or `example/`) directory, at any depth. */
export function isExamplePath(path: string): boolean {
  return /(?:^|\/)examples?\//.test(path.replace(/\\/g, "/"));
}

const PROVIDER_OR_BACKEND = /^\s*(?:provider\s+"|backend\s+")/m;

/** whether some directory under `dir` (to a small depth) holds a `.tf` file. */
function holdsTerraform(dir: string, depth: number): boolean {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return false;
  }
  for (const name of entries) {
    const path = join(dir, name);
    if (name.endsWith(".tf")) return true;
    if (
      depth > 0 &&
      !name.startsWith(".") &&
      statSync(path, { throwIfNoEntry: false })?.isDirectory()
    ) {
      if (holdsTerraform(path, depth - 1)) return true;
    }
  }
  return false;
}

/**
 * Why the repository at `cwd` reads as a reusable module rather than a
 * deployment, or null when it does not.
 */
export function libraryRepoReason(cwd: string): string | null {
  let rootFiles: string[];
  try {
    rootFiles = readdirSync(cwd).filter((f) => f.endsWith(".tf"));
  } catch {
    return null;
  }
  if (rootFiles.length === 0) return null;
  for (const f of rootFiles) {
    let text: string;
    try {
      text = readFileSync(join(cwd, f), "utf8");
    } catch {
      continue;
    }
    if (PROVIDER_OR_BACKEND.test(text)) return null;
  }
  const examples = ["examples", "example"].find((d) => existsSync(join(cwd, d)));
  if (examples === undefined || !holdsTerraform(join(cwd, examples), 2)) return null;
  return (
    `the repository root configures no provider and no backend, and ships \`${examples}/\`: it is a ` +
    "module other configurations call, so restructuring it is churn for every caller"
  );
}

/** what a detector tool adds to its result when the repository is a library. */
export function reportOnly(reason: string | null): {
  report_only?: true;
  report_only_reason?: string;
} {
  return reason === null ? {} : { report_only: true, report_only_reason: reason };
}
