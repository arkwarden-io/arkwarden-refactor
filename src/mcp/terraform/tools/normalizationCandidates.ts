import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { findNormalizationCandidates } from "#app/mcp/terraform/normalization";
import { isExamplePath, libraryScope, reportOnly } from "#app/mcp/terraform/refactorScope";
import { log } from "#app/utils/cli";

// --- the tool ----------------------------------------------------------------

const NormalizationCandidatesParams = type({});

export function NormalizationCandidatesTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_normalization_candidates",
    description:
      "Find BEHAVIOUR-PRESERVING idiomatic-normalisation opportunities in the Terraform tree — the Refactor " +
      "companion to module_extraction_candidates for code that is already modular but stylistically dated. " +
      "Detects (1) redundant whole-string interpolation wrapping — a quoted string that is exactly one " +
      "interpolation, unwrapped to the bare expression (the canonical HCL 0.11→0.12 cleanup) — and (2) legacy " +
      "HCL0.11 map-argument block syntax (`vars {` → `vars = {` on a `template_file`; the enclosing block " +
      "type is part of the match, so a genuine nested block named the same is never reported). Both " +
      "leave the managed-resource set and every resource's argument NAMES identical, so they need ZERO " +
      "`moved {}` blocks and are proven a no-op by terraform_equivalence_check (resource set + args unchanged, " +
      "validate + fmt clean). This is the path when there are no extraction clusters worth a module but the " +
      "code is plainly non-idiomatic. HARD BOUNDARY: it never includes behaviour-CHANGING modernisation — a " +
      "resource-type swap (`aws_launch_configuration`→`aws_launch_template`, `aws_elb`→`aws_lb`) alters the " +
      "resource set and is Remediate's job, not a refactor. Returns per-file `count`, `kind_counts`, and a " +
      "capped `sites` sample (each with `line`, `before`, `after`).",
    parameters: NormalizationCandidatesParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const library = libraryScope(cwd);
      const files = findNormalizationCandidates(cwd)
        .filter((f) => ctx.payload.refactorExamples || !isExamplePath(f.file))
        .map((f) => ({ ...reportOnly(library(f.file)), ...f }));
      const total = files.reduce((n, f) => n + f.count, 0);
      log.info(
        `» terraform_normalization_candidates: ${total} site(s) across ${files.length} file(s)`,
      );
      return toolOk({
        file_count: files.length,
        total,
        files,
        note:
          total === 0
            ? "no idiomatic-normalisation opportunities found (redundant interpolation / legacy block syntax)"
            : "apply these in-place edits (they keep the resource set + argument names identical), then PROVE the no-op with terraform_equivalence_check (zero moves expected) — never include a resource-type swap, that ALTERS behaviour and is Remediate's job",
      });
    }),
  });
}
