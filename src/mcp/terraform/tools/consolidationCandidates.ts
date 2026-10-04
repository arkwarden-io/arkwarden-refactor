import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { findConsolidationGroups } from "#app/mcp/terraform/consolidation";
import { readWorkingTree } from "#app/mcp/terraform/refactor/workspace";
import { isExamplePath } from "#app/mcp/terraform/refactorScope";
import { log } from "#app/utils/cli";

const ConsolidationCandidatesParams = type({});

export function ConsolidationCandidatesTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_consolidation_candidates",
    description:
      "Find the SAME resource shape declared in several ROOT directories — the duplicated " +
      "`env/dev` + `env/staging` + `env/prod` stack — and derive the single parameterised module " +
      "they could all call. This is the cross-directory companion to `module_extraction_candidates` " +
      "(which works within one file, against a module that already exists). Each `group` carries its " +
      "member dirs, the shared resource set, `module_body_values` (attributes IDENTICAL in every " +
      "member — these go in the module verbatim), `variables` (attributes that DIFFER, each with " +
      "`per_member` values), and `expected_moves_by_member` (the `moved {}` blocks each root needs). " +
      "A root's call of a LOCAL module can be part of the shape: it is listed in `resources` as " +
      "`module.<name>`, moves into the new module keeping its name (one `moved {}` block for the " +
      "call), and writes the `source` given in `wrapped_calls` — relative to the new module. " +
      "ONE module, N call sites — never merge the roots themselves: two roots are two state files. " +
      "COPY EACH `per_member.value` INTO THAT MEMBER'S CALL VERBATIM — swapping two environments' " +
      "values produces a tree that still proves `equivalent: true` and destroys the wrong " +
      "infrastructure on apply; `terraform_equivalence_check` re-resolves them, but only when you " +
      "pass them through unchanged. A `classification: reference` variable is one whose text is the " +
      "same in every member (`var.bucket_name`) but whose VALUE differs per root — it must stay a " +
      "variable, never module content. `near_groups` are directories that look like the same stack " +
      "but are NOT the same shape: they are REPORTED, NEVER PROPOSED, because consolidating them " +
      "means choosing which difference to drop, which is a design decision. `declined_groups` names " +
      "what was refused and why — a resource carrying `lifecycle`/`provider`/`depends_on` is declined " +
      "outright, because the equivalence proof cannot see those and a dropped `prevent_destroy` " +
      "would pass every gate. Ship one GROUP per PR: the new module plus every member's call and " +
      "`moved {}` blocks, proven in a single `terraform_equivalence_check` across all N roots.",
    parameters: ConsolidationCandidatesParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const tree = readWorkingTree(cwd);
      const result = findConsolidationGroups(
        ctx.payload.refactorExamples ? tree : tree.filter((f) => !isExamplePath(f.path)),
      );
      log.info(
        `» terraform_consolidation_candidates: ${result.groups.length} group(s), ` +
          `${result.near_groups.length} near-group(s), ${result.declined_groups.length} declined`,
      );
      return toolOk({
        group_count: result.groups.length,
        groups: result.groups,
        near_groups: result.near_groups,
        declined_groups: result.declined_groups,
        ...(result.truncated ? { truncated: result.truncated } : {}),
        note:
          result.groups.length === 0
            ? "no duplicated resource shape found across root directories" +
              (result.near_groups.length > 0
                ? " — but see `near_groups`: those directories are recognisably the same stack with " +
                  "differences, reported so a human can decide, never proposed"
                : "")
            : "ONE PR per group: author the module once, convert every member root, emit each " +
              "root's `moved {}` blocks, then prove all of them with a single " +
              "terraform_equivalence_check. Copy every `per_member.value` verbatim.",
      });
    }),
  });
}
