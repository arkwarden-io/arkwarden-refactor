/**
 * M-D rule 4 — a module's public interface: typed variables, and descriptions on
 * what a consumer actually reads.
 *
 * The parse is not new. `parseModuleInterfaceSites` is the same
 * `variable`/`output` reader `terraform_module_interface` and the Terratest
 * generator already depend on, so a rule here and a generated `module` block can
 * never disagree about what a module's interface IS — the failure mode that
 * makes a second parser worse than no rule at all.
 *
 * WHY THE THREE RULES ARE NOT SCOPED THE SAME WAY, which is the decision worth
 * reading:
 *
 *   - `undocumented-variable` / `undocumented-output` are scoped to MODULES. A
 *     description exists for a CONSUMER — the person reading the module's
 *     published interface, the generated README, the editor tooltip. A root
 *     module has no consumer: its variables come from `.tfvars` and CI, and its
 *     outputs are read by whoever ran it. Reporting a root's undocumented
 *     variables is asking for prose nobody will ever open.
 *
 *   - `untyped-variable` applies EVERYWHERE, roots included. A `type` is not
 *     documentation, it is a validation contract, and it fails a bad value at
 *     plan time whether that value arrived from a calling module or from a
 *     `.tfvars` file. Scoping it to modules would have been the tidier symmetry
 *     and the wrong rule.
 *
 * A directory is a module here when it is NOT a root, by [[roots]]'s
 * `classifyRootDirs` — the same classification [[versionRequirements]] uses,
 * deliberately shared rather than re-derived. Deriving it independently is what
 * this rule did first, and it was wrong within one fixture: `terraform-bad`
 * declares resources and configures no provider, so the version rules called it
 * a root (correctly — the missing provider block IS the finding) while a test
 * for the ABSENCE of a provider called the same directory a module and reported
 * its variables as an undocumented public interface nobody consumes. Two
 * defensible tests, one contradiction; the fix is to have one test.
 *
 * ONE CONCERN PER (DIRECTORY, RULE), for the reason the version-requirement
 * rules are scoped to roots: a monorepo with twenty modules and ten variables
 * each would otherwise emit two hundred findings for one afternoon's work, which
 * is how a rule teaches people to filter it out. The directory is also the unit
 * the fix happens in — nobody documents one variable. The anchor is the first
 * offending declaration, so the finding still lands on a real line.
 */

import { parseModuleInterfaceSites } from "#app/mcp/modules";
import { classifyRootDirs, groupFilesByDir } from "#app/mcp/roots";
import {
  BAND_SEVERITY,
  NATIVE_SOURCE,
  UNDOCUMENTED_OUTPUT,
  UNDOCUMENTED_VARIABLE,
  UNTYPED_VARIABLE,
} from "#app/mcp/terraform/nativeRules";
import { count, where } from "#app/mcp/terraform/prose";
import { compareText } from "#app/mcp/terraform/text";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";
import { codeSpan } from "#app/mcp/untrustedContent";

/** a declaration this file reports on: enough to name it and to point at it. */
interface InterfaceSite {
  name: string;
  file: string;
  line: number;
}

export interface InterfaceHygiene {
  /** repo-relative dir, "" for the top level. */
  dir: string;
  /** false for a root, by the shared `classifyRootDirs`. The two documentation
   *  rules are silent on roots; `untyped-variable` is not. */
  isModule: boolean;
  untyped: InterfaceSite[];
  undocumentedVariables: InterfaceSite[];
  undocumentedOutputs: InterfaceSite[];
}

/**
 * Report, per directory that declares an interface, which variables carry no
 * `type` and which variables/outputs carry no `description`. Pure.
 *
 * Sites are ordered by file then line, so two runs over the same tree anchor a
 * finding on the same declaration — a finding that moves between runs makes
 * ✗→✓ verification meaningless.
 */
export function findInterfaceHygiene(files: readonly SourceFile[]): InterfaceHygiene[] {
  const byDir = groupFilesByDir(files);
  const { roots } = classifyRootDirs(byDir);

  const out: InterfaceHygiene[] = [];
  for (const [dir, dirFiles] of byDir) {
    const sorted = [...dirFiles].sort((a, b) => compareText(a.path, b.path));

    const untyped: InterfaceSite[] = [];
    const undocumentedVariables: InterfaceSite[] = [];
    const undocumentedOutputs: InterfaceSite[] = [];
    for (const { path: file, hcl } of sorted) {
      const { variables, outputs } = parseModuleInterfaceSites(hcl);
      for (const v of variables) {
        if (v.type === null) untyped.push({ name: v.name, file, line: v.line });
        if (v.description === null)
          undocumentedVariables.push({ name: v.name, file, line: v.line });
      }
      for (const o of outputs) {
        if (o.description === null) undocumentedOutputs.push({ name: o.name, file, line: o.line });
      }
    }

    // Nothing declared here is an interface — not a module, not a finding.
    if (
      untyped.length === 0 &&
      undocumentedVariables.length === 0 &&
      undocumentedOutputs.length === 0
    ) {
      continue;
    }

    out.push({
      dir,
      isModule: !roots.has(dir),
      untyped,
      undocumentedVariables,
      undocumentedOutputs,
    });
  }
  return out;
}

/** names listed in the evidence before it is truncated — bounded so a module
 *  with sixty variables cannot write a paragraph into the field a reviewer
 *  reads first. */
const MAX_NAMES_LISTED = 8;

function nameList(sites: InterfaceSite[]): string {
  const shown = sites
    .slice(0, MAX_NAMES_LISTED)
    .map((s) => codeSpan(s.name))
    .join(", ");
  const rest = sites.length - MAX_NAMES_LISTED;
  return rest > 0 ? `${shown} and ${rest} more` : shown;
}

/** "1 variable" / "3 variables". */

/** Turn the per-directory findings into native concerns. */
function interfaceHygieneToConcerns(dirs: InterfaceHygiene[]): Concern[] {
  const concerns: Concern[] = [];
  for (const d of dirs) {
    if (d.untyped.length > 0) {
      const first = d.untyped[0]!;
      concerns.push(
        buildConcern({
          source: NATIVE_SOURCE,
          rule: UNTYPED_VARIABLE,
          file: first.file,
          line: first.line,
          severity: BAND_SEVERITY.advisory,
          category: "style",
          evidence:
            `${where(d.dir)} declares ${count(d.untyped.length, "variable")} with no \`type\` — ` +
            `${nameList(d.untyped)}. Terraform accepts any value for these and infers a type from the ` +
            "`default` where there is one, so the declaration constrains nothing",
          remediation_hint:
            "Give each variable an explicit `type`. A type is checked at plan time, before anything is " +
            "created, and it is the cheapest validation available — a `list(string)` supplied where a " +
            "`string` was meant fails immediately instead of reaching the provider. Use `any` only " +
            "where the value really is polymorphic, and say so in the `description`.",
        }),
      );
    }

    // The two documentation rules are MODULE-only. See the module note: a root's
    // variables are set by `.tfvars` and CI, so there is no consumer to inform.
    if (!d.isModule) continue;

    if (d.undocumentedVariables.length > 0) {
      const first = d.undocumentedVariables[0]!;
      concerns.push(
        buildConcern({
          source: NATIVE_SOURCE,
          rule: UNDOCUMENTED_VARIABLE,
          file: first.file,
          line: first.line,
          severity: BAND_SEVERITY.advisory,
          category: "style",
          evidence:
            `${where(d.dir)} is a Terraform module — it declares an interface and configures neither a ` +
            `provider nor a backend — and ${count(d.undocumentedVariables.length, "variable")} of it ` +
            `${d.undocumentedVariables.length === 1 ? "carries" : "carry"} no \`description\`: ` +
            `${nameList(d.undocumentedVariables)}`,
          remediation_hint:
            "Add a `description` to each. It is what `terraform-docs` renders, what a consumer's editor " +
            "shows on hover, and what `terraform_module_docs` puts in the generated README — all three " +
            "have nothing to show without it.",
        }),
      );
    }

    if (d.undocumentedOutputs.length > 0) {
      const first = d.undocumentedOutputs[0]!;
      concerns.push(
        buildConcern({
          source: NATIVE_SOURCE,
          rule: UNDOCUMENTED_OUTPUT,
          file: first.file,
          line: first.line,
          severity: BAND_SEVERITY.advisory,
          category: "style",
          evidence:
            `${where(d.dir)} is a Terraform module and ${count(d.undocumentedOutputs.length, "output")} ` +
            `of it ${d.undocumentedOutputs.length === 1 ? "carries" : "carry"} no \`description\`: ` +
            `${nameList(d.undocumentedOutputs)}. A consumer reading the interface is given the name and ` +
            "nothing about what the value contains",
          remediation_hint:
            "Add a `description` to each output, saying what the value IS rather than restating its " +
            "name — an ARN, an id, a map keyed by subnet name. That is the part a caller cannot infer " +
            "from the output's expression, which they usually cannot see.",
        }),
      );
    }
  }
  return concerns;
}

/** Scan an already-read tree. Pure; no I/O of its own. */
export function scanInterfaceHygiene(files: readonly SourceFile[]): Concern[] {
  return interfaceHygieneToConcerns(findInterfaceHygiene(files));
}
