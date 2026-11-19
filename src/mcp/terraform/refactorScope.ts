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
 * and normalisation candidates in the module's own code come back marked
 * `report_only` — named in the run's summary, never opened as a PR. A directory
 * inside it that deploys (`envs/prod/` with its own provider or backend) is a
 * configuration like any other, and its candidates stay actionable.
 * Consolidating roots that duplicate each other is unaffected: that removes real
 * duplication, not style.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { BLOCK_LABEL, parseBlocks } from "#app/mcp/terraform/hcl";

/**
 * true for a path inside an `examples/` directory at any depth, or an `example/`
 * one at the repository root. The registry's convention is `examples/`; the
 * singular is accepted only where that convention puts it, because a module
 * NAMED `example` (`modules/example/`) is code someone calls.
 */
export function isExamplePath(path: string): boolean {
  return /(?:^|\/)examples\/|^example\//i.test(path.replace(/\\/g, "/"));
}

const PROVIDER_OR_BACKEND = new RegExp(
  String.raw`(?:^|\n)\s*(?:provider|backend)\s+${BLOCK_LABEL}\s*\{`,
);
const CLOUD_BLOCK = /(?:^|\n)\s*cloud\s*\{/;

/** whether one file's text configures a provider, a backend or HCP Terraform. */
function configuresDeployment(name: string, text: string): boolean {
  if (name.endsWith(".tf.json")) {
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      return false;
    }
    if (typeof doc !== "object" || doc === null) return false;
    const { provider, terraform } = doc as { provider?: unknown; terraform?: unknown };
    if (provider !== undefined) return true;
    // `terraform` is an object, or an array of them, in the JSON syntax
    return [terraform]
      .flat()
      .some((t) => typeof t === "object" && t !== null && ("backend" in t || "cloud" in t));
  }
  if (PROVIDER_OR_BACKEND.test(text)) return true;
  // `cloud` is a block name other schemas use too; only the settings block's counts
  return parseBlocks(text, ["terraform"]).some((b) => CLOUD_BLOCK.test(b.body));
}

const isTerraformFile = (name: string) => name.endsWith(".tf") || name.endsWith(".tf.json");

/** whether the Terraform directly in `dir` is a root someone deploys from. */
function deploysFrom(dir: string): boolean {
  let names: string[];
  try {
    names = readdirSync(dir).filter(isTerraformFile);
  } catch {
    return false;
  }
  return names.some((name) => {
    try {
      return configuresDeployment(name, readFileSync(join(dir, name), "utf8"));
    } catch {
      return false;
    }
  });
}

/** whether some directory under `dir` (to a small depth) holds a `.tf` or `.tf.json` file. */
function holdsTerraform(dir: string, depth: number): boolean {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return false;
  }
  for (const name of entries) {
    const path = join(dir, name);
    if (isTerraformFile(name)) return true;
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
  let rootEntries: string[];
  try {
    rootEntries = readdirSync(cwd);
  } catch {
    return null;
  }
  if (!rootEntries.some(isTerraformFile) || deploysFrom(cwd)) return null;
  const examples = rootEntries.find((d) => /^examples?$/i.test(d));
  if (examples === undefined || !holdsTerraform(join(cwd, examples), 2)) return null;
  return (
    `the repository root configures no provider and no backend, and ships \`${examples}/\`: it is a ` +
    "module other configurations call, so restructuring it is churn for every caller"
  );
}

/**
 * For a library repository, why a candidate in `file` (repo-relative) is
 * reported rather than restructured — or null when the file belongs to a
 * directory, or sits under one, that deploys on its own. Outside a library,
 * always null.
 */
export function libraryScope(cwd: string): (file: string) => string | null {
  const reason = libraryRepoReason(cwd);
  if (reason === null) return () => null;
  const deploys = new Map<string, boolean>();
  return (file) => {
    const dirs = file.replace(/\\/g, "/").split("/").slice(0, -1);
    for (let i = dirs.length; i > 0; i--) {
      const dir = dirs.slice(0, i).join("/");
      let d = deploys.get(dir);
      if (d === undefined) {
        d = deploysFrom(join(cwd, dir));
        deploys.set(dir, d);
      }
      if (d) return null;
    }
    return reason;
  };
}

/** what a detector tool adds to a candidate in a library's own code. */
export function reportOnly(reason: string | null): {
  report_only?: true;
  report_only_reason?: string;
} {
  return reason === null ? {} : { report_only: true, report_only_reason: reason };
}
