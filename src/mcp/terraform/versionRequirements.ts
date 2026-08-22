/**
 * M-D rule 1 — `required_version`, `required_providers`, and whether the
 * provider constraints actually pin.
 *
 * These were delegated to tflint, which is **off by default**, so a repo with no
 * version constraints at all produced no finding on a default run. Promoting
 * them to native rules is what makes them individually addressable and
 * independently suppressible, and removes the dependency on a scanner the
 * customer may not have licensed on.
 *
 * WHY THIS IS SCOPED TO ROOT MODULES. Terraform honours `required_version` in
 * any module, and the ecosystem convention is to declare it everywhere — but a
 * monorepo with twenty modules would then produce twenty findings for one
 * missing line, which is how a rule teaches people to ignore it. The root is
 * where the constraint is load-bearing: it governs the whole `init`/`apply`, and
 * the fix is one file. What counts as a root — including the fallback for a tree
 * where NOTHING declares a provider or a backend, which is the case this rule
 * most needs to see — is [[roots]]'s `classifyRootDirs`, shared with the
 * module-interface rules so the two can never disagree about a directory. The
 * finding reports which route the classification took, because "it configures a
 * provider" is a false sentence about a tree that configures nothing.
 *
 * WHAT "UNPINNED" MEANS HERE, and why `~> 5.0` is not it. A pin is a constraint
 * confined to ONE major. `~> 5.0` is the ecosystem norm and is confined; flagging
 * it would bury the real cases in noise. `>= 4.0`, `>= 4.0, < 6.0` and a missing
 * `version` all admit more than one major, so a later `init` can install a new
 * major with no commit in the repo. That is the same test [[spansMajors]]
 * applies in the push guardrail, deliberately: one definition of "pinned" across
 * detection and enforcement, or the two disagree about the same file.
 */

import { classifyRootDirs, groupFilesByDir, type RootClassification } from "#app/mcp/roots";
import {
  BAND_SEVERITY,
  MISSING_REQUIRED_PROVIDERS,
  MISSING_REQUIRED_VERSION,
  NATIVE_SOURCE,
  UNPINNED_PROVIDER_VERSION,
} from "#app/mcp/terraform/nativeRules";
import { where } from "#app/mcp/terraform/prose";
import { parseRequiredProviders } from "#app/mcp/terraform/scanners";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";
import { spansMajors } from "#app/mcp/terraform/versionGuard";

/** a `terraform { … }` top-level block. */
const TERRAFORM_BLOCK = /(?:^|\n)\s*terraform\s*\{/;
const REQUIRED_VERSION = /(?:^|\n)\s*required_version\s*=/;
const REQUIRED_PROVIDERS = /(?:^|\n)\s*required_providers\s*\{/;

/** 1-based line of the first match, or null. */
function lineOf(hcl: string, re: RegExp): number | null {
  const m = re.exec(hcl);
  if (!m) return null;
  return hcl.slice(0, m.index + m[0].length).split("\n").length;
}

/**
 * Where to anchor a finding about something that is ABSENT.
 *
 * A missing block has no line, and a finding with no location is one a reviewer
 * cannot act on. So it is anchored on the file the declaration belongs in: the
 * `terraform { }` block if the root already has one (the fix is an argument
 * inside it), then `versions.tf` / `terraform.tf` by convention, then `main.tf`,
 * then the first file. Deterministic in every case, because two runs over the
 * same tree disagreeing about where a finding lives makes ✗→✓ verification
 * meaningless.
 */
function anchorFor(files: readonly SourceFile[]): { file: string; line: number } {
  const withBlock = files.find((f) => TERRAFORM_BLOCK.test(f.hcl));
  if (withBlock) {
    return {
      file: withBlock.path,
      line: lineOf(withBlock.hcl, TERRAFORM_BLOCK) ?? 1,
    };
  }
  const byName = (name: string) => files.find((f) => f.path.split("/").pop() === name);
  const chosen = byName("versions.tf") ?? byName("terraform.tf") ?? byName("main.tf") ?? files[0];
  return { file: chosen?.path ?? "", line: 1 };
}

export interface RootRequirements {
  /** repo-relative dir, "" for the top level. */
  dir: string;
  /** HOW this dir was judged a root. Carried into the evidence text, because a
   *  finding that says "it configures a provider" about a tree that configures
   *  nothing is wrong in the one sentence a reviewer actually reads. */
  via: RootClassification["via"];
  hasRequiredVersion: boolean;
  hasRequiredProviders: boolean;
  /** provider requirements whose constraint does not confine them to one major. */
  unpinned: { name: string; version: string | null; file: string; line: number }[];
  anchor: { file: string; line: number };
}

/**
 * Group a tree's files by directory and report, per ROOT module, which version
 * requirements are missing or unpinned. Pure.
 */
export function findVersionRequirements(files: readonly SourceFile[]): RootRequirements[] {
  const byDir = groupFilesByDir(files);
  const combinedOf = new Map(byDir.map(([dir, f]) => [dir, f.map((s) => s.hcl).join("\n")]));
  // ONE definition of "root", shared with the module-interface rules. Both used
  // to decide this for themselves, from opposite directions, and disagreed about
  // `fixtures/terraform-bad` — see [[roots]]'s `classifyRootDirs`.
  const { roots, via } = classifyRootDirs(byDir);

  const out: RootRequirements[] = [];
  for (const [dir, dirFiles] of byDir) {
    if (!roots.has(dir)) continue;
    const combined = combinedOf.get(dir) ?? "";

    const unpinned: RootRequirements["unpinned"] = [];
    for (const { path: file, hcl } of dirFiles) {
      for (const req of parseRequiredProviders(hcl)) {
        // a version confined to one major IS pinned — `~> 5.0` is the norm and
        // reporting it would drown the cases that matter.
        if (req.version !== null && !spansMajors(req.version)) continue;
        unpinned.push({
          name: req.name,
          version: req.version,
          file,
          line: lineOf(hcl, new RegExp(`(?:^|\\n)\\s*${req.name}\\s*=`)) ?? 1,
        });
      }
    }

    out.push({
      dir,
      via,
      hasRequiredVersion: REQUIRED_VERSION.test(combined),
      hasRequiredProviders: REQUIRED_PROVIDERS.test(combined),
      unpinned,
      anchor: anchorFor(dirFiles),
    });
  }
  return out;
}

/** why the directory counts as a root, in the finding's own words. A finding
 *  that says "it configures a provider" about a tree that configures nothing is
 *  wrong in the one sentence a reviewer actually reads. */
const ROOT_BECAUSE: Record<RootRequirements["via"], string> = {
  "provider-or-backend": "is a Terraform root module — it configures a provider or a backend",
  "no-root-found":
    "is where terraform runs — it declares infrastructure, and no directory in this repository " +
    "configures a provider or a backend",
};

/** Turn the per-root findings into native concerns. */
export function versionRequirementsToConcerns(roots: RootRequirements[]): Concern[] {
  const concerns: Concern[] = [];
  for (const root of roots) {
    if (!root.anchor.file) continue;

    if (!root.hasRequiredVersion) {
      concerns.push(
        buildConcern({
          source: NATIVE_SOURCE,
          rule: MISSING_REQUIRED_VERSION,
          file: root.anchor.file,
          line: root.anchor.line,
          severity: BAND_SEVERITY.verified,
          category: "correctness",
          evidence:
            `${where(root.dir)} ${ROOT_BECAUSE[root.via]}. It declares no \`required_version\`, so it ` +
            "will run under whatever CLI version happens to be installed",
          remediation_hint:
            "Add `required_version` to the `terraform { }` block, constrained to the major you have " +
            'tested — e.g. `required_version = "~> 1.9"`. Terraform state written by a newer CLI ' +
            "cannot be read by an older one, so an unconstrained root lets one contributor's upgrade " +
            "lock everyone else out of the state.",
        }),
      );
    }

    if (!root.hasRequiredProviders) {
      concerns.push(
        buildConcern({
          source: NATIVE_SOURCE,
          rule: MISSING_REQUIRED_PROVIDERS,
          file: root.anchor.file,
          line: root.anchor.line,
          severity: BAND_SEVERITY.verified,
          category: "correctness",
          evidence:
            `${where(root.dir)} ${ROOT_BECAUSE[root.via]}. It declares no \`required_providers\`, so ` +
            "every provider's source namespace AND version is implicit — `init` resolves the newest " +
            "release of a namespace inferred from the local name",
          remediation_hint:
            "Declare every provider in `required_providers` with an explicit `source` and a `version` " +
            'confined to one major — e.g. `aws = { source = "hashicorp/aws", version = "~> 5.0" }`. ' +
            "The `source` matters as much as the version: without it the local name is resolved " +
            "against `hashicorp/`, which is not always the right namespace.",
        }),
      );
    }

    for (const p of root.unpinned) {
      concerns.push(
        buildConcern({
          source: NATIVE_SOURCE,
          rule: UNPINNED_PROVIDER_VERSION,
          file: p.file,
          line: p.line,
          severity: BAND_SEVERITY.verified,
          category: "correctness",
          evidence:
            p.version === null
              ? `provider \`${p.name}\` is declared with no \`version\` constraint, so \`init\` resolves ` +
                "the newest release and a future run can install a new major with no commit in this repo"
              : `provider \`${p.name}\` is constrained to \`${p.version}\`, which admits more than one ` +
                "major — a future `init` can install a new major with no commit in this repo",
          remediation_hint:
            "Constrain the provider to a single major with the pessimistic operator — `~> 5.0` — or to " +
            "an exact version. A major renames arguments and removes blocks, which is why the push " +
            "guardrail refuses a constraint that crosses or floats across one.",
        }),
      );
    }
  }
  return concerns;
}

/** Scan an already-read tree. Pure; no I/O of its own. */
export function scanVersionRequirements(files: readonly SourceFile[]): Concern[] {
  return versionRequirementsToConcerns(findVersionRequirements(files));
}
