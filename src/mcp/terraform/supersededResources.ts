/**
 * M-D — resource types the ecosystem has moved past, as a native rule.
 *
 * The Refactor prompt has always named these three (`aws_launch_configuration`,
 * `aws_elb`, `data "template_file"`) as work that belongs to Remediate, but
 * naming them in a prompt made them the one deprecation with no rule id: not
 * suppressible, absent from the standards report, invisible to ✗→✓. This scanner
 * gives them the same registry citizenship as every other rule.
 *
 * A STATIC list, unlike the schema-backed S3 rule, and that is fine here: which
 * `aws_s3_bucket` arguments are deprecated depends on the provider major the
 * customer pinned, but these three are superseded at the ECOSYSTEM level —
 * launch configurations are discouraged by AWS itself in favour of launch
 * templates, `aws_elb` is the Classic generation before `aws_lb`, and the
 * template provider is archived with `templatefile()` as its built-in
 * replacement — none of which changes with the pinned provider version.
 *
 * Advisory band on purpose: each form still plans and applies, and every
 * migration ALTERS the resource set, so the finding invites Remediate work with
 * a reviewed plan and never claims a violation or an equivalence-provable fix.
 */

import { parseBlocks } from "#app/mcp/terraform/hcl";
import {
  BAND_SEVERITY,
  NATIVE_SOURCE,
  SUPERSEDED_RESOURCE_TYPE,
} from "#app/mcp/terraform/nativeRules";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";

interface Supersession {
  keyword: "resource" | "data";
  type: string;
  replacement: string;
  /** why the old form is superseded, in the finding's own words. */
  because: string;
}

const SUPERSEDED: readonly Supersession[] = [
  {
    keyword: "resource",
    type: "aws_launch_configuration",
    replacement: "aws_launch_template",
    because:
      "AWS discourages launch configurations in favour of launch templates and no longer extends " +
      "them to new instance types",
  },
  {
    keyword: "resource",
    type: "aws_elb",
    replacement: "aws_lb",
    because:
      "`aws_elb` manages a Classic Load Balancer — the generation `aws_lb` (application/network) " +
      "replaced",
  },
  {
    keyword: "data",
    type: "template_file",
    replacement: "the built-in `templatefile()` function",
    because:
      "the hashicorp/template provider is archived (no new builds or platforms); `templatefile()` " +
      "renders the same templates with no provider at all",
  },
];

const BY_KEY = new Map(SUPERSEDED.map((s) => [`${s.keyword}.${s.type}`, s]));

/** Scan one file's resource/data headers for superseded types. Pure. */
export function findSupersededResources(
  hcl: string,
): { supersession: Supersession; name: string; line: number }[] {
  const out: { supersession: Supersession; name: string; line: number }[] = [];
  for (const block of parseBlocks(hcl, ["resource", "data"])) {
    const supersession = BY_KEY.get(`${block.keyword}.${block.labels[0] ?? ""}`);
    if (!supersession) continue;
    out.push({ supersession, name: block.labels[1] ?? "", line: block.line });
  }
  return out;
}

/** Scan an already-read tree into native concerns. Pure; no I/O of its own. */
export function scanSupersededResources(files: readonly SourceFile[]): Concern[] {
  const concerns: Concern[] = [];
  for (const { path, hcl } of files) {
    for (const hit of findSupersededResources(hcl)) {
      const { supersession: s, name, line } = hit;
      concerns.push(
        buildConcern({
          source: NATIVE_SOURCE,
          rule: SUPERSEDED_RESOURCE_TYPE,
          file: path,
          line,
          severity: BAND_SEVERITY.advisory,
          category: "correctness",
          evidence:
            `\`${s.keyword} "${s.type}" "${name}"\` declares a superseded type: ${s.because}. ` +
            "It still plans and applies today — this is currency, not breakage",
          remediation_hint:
            `Migrate to ${s.replacement.startsWith("the ") ? s.replacement : `\`${s.replacement}\``}. ` +
            "⚠️ The migration ALTERS the resource set (a new resource replaces the old one, or a data " +
            "source becomes a function call), so it is Remediate work proven by a reviewed plan — " +
            "never an equivalence-proven relocation, and never a side-effect of another fix.",
        }),
      );
    }
  }
  return concerns;
}
