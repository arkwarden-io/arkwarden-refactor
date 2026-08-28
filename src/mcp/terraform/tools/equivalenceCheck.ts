import { type } from "arktype";
import { REMEDIATE_AND_REFACTOR_MODE } from "#app/mcp/guardrails";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk, toolSkip } from "#app/mcp/shared";
import { attributePair } from "#app/mcp/terraform/refactor/attribution";
import { computeEquivalence } from "#app/mcp/terraform/refactor/equivalence";
import {
  changedFilesSinceBase,
  readFetchedGitModules,
  readTreeAtRef,
  readWorkingTree,
  resolveBaseSha,
} from "#app/mcp/terraform/refactor/workspace";
import { scanFmt, scanValidate } from "#app/mcp/terraform/scanners";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import type { EquivalenceVerdict } from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";
import { resolveModuleCredentialEnv } from "#app/utils/setup/registryAuth";

export const TerraformEquivalenceCheckParams = type({});

export function TerraformEquivalenceCheckTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_equivalence_check",
    description:
      "Keys-free EQUIVALENCE PROOF for a `refactor` PR (no cloud credentials). Compares the working tree " +
      "against the run-start commit and proves the refactor preserved behaviour: (1) the same multiset of " +
      "managed resources, (2) identical top-level argument names per resource, and (3) — the highest-risk " +
      "invariant — that EVERY relocated address is covered by a `moved {}` block (zero uncovered moves), " +
      "then runs `terraform validate` + `terraform fmt -check`. Returns `equivalent` (the overall verdict; " +
      "the push guardrail HARD-BLOCKS when false), plus `uncovered_moves` (a missed `moved {}` = a silent " +
      "destroy/recreate on apply — fix before pushing), `expected_moves`, `resource_set_diff`, and " +
      "`arg_diffs`. An org-repo `git::` module (b.1) IS attributable: the proof reads the content " +
      "`terraform init` fetched at the pinned ref (this tool's own validate step runs the init), so a b.1 " +
      "conversion proves equivalence exactly like a local extraction — when the fetch fails (no access), " +
      "the module stays invisible and the proof declines. For a behaviour-ALTERING change (b.4, adopting a " +
      "third-party module) equivalence is expected to be false — do not claim it. Optional stronger proof: " +
      "a real `terraform_plan` that is a pure-move plan (`refactor_safe: true`) corroborates this floor " +
      "when cloud creds are present.",
    parameters: TerraformEquivalenceCheckParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const base = resolveBaseSha(ctx, cwd);
      if (!base) {
        return toolSkip(
          "no_baseline",
          "could not resolve the run-start commit — an equivalence proof needs the before-state to diff against. Ensure the run started from a clean git checkout.",
        );
      }
      // Combined Remediate+Refactor: the baseline is the COMMITTED fix, so the
      // refactor edits must still be UNCOMMITTED for this to measure anything. A
      // clean working tree here means the refactor wasn't made yet, or was
      // committed before proving — either way diffing the baseline against an
      // identical working tree would vacuously report `equivalent: true`. Refuse
      // that false positive rather than emit a proof of nothing.
      if (
        ctx.toolState.selectedMode === REMEDIATE_AND_REFACTOR_MODE &&
        changedFilesSinceBase(cwd, base).length === 0
      ) {
        return toolSkip(
          "refactor_uncommitted_required",
          "combined Remediate+Refactor: the equivalence proof diffs the working tree against the COMMITTED fix, but the working tree has no uncommitted changes. Commit the fix first, then make the refactor edits, then run this check BEFORE committing them.",
        );
      }
      const beforeFiles = readTreeAtRef(cwd, base);
      if (!beforeFiles) {
        return toolSkip(
          "no_baseline",
          `could not read the Terraform tree at ${base.slice(0, 8)} — equivalence cannot be proven without the before-state.`,
        );
      }
      const afterFiles = readWorkingTree(cwd);

      // validate + fmt FIRST (the keys-free proof's correctness gates). The
      // credentials let a private cross-repo `git::` module or a private-registry
      // module resolve during init, mirroring validate — and that init is also
      // what fetches a git module's content into `.terraform/modules/`, which
      // the attribution below reads back. Order matters: attribute before
      // validate and an org-repo adoption is invisible to the proof.
      const terraformEnv = resolveModuleCredentialEnv(ctx.payload, {
        sshKeyDir: ctx.tmpdir,
      });
      const fmtOutcome = scanFmt(cwd);
      const validateOutcome = scanValidate(cwd, terraformEnv);

      // Attributed as a PAIR: whether a directory is a module or a root is a
      // property of the change, not of one snapshot. See [[attributePair]].
      // `fetched` lets a `git::`-sourced call (b.1, the org-repo module) resolve
      // to the content init fetched at its pinned ref; absent a fetch, the call
      // stays unattributable and the proof declines as before (fail-safe).
      const fetched = readFetchedGitModules(cwd);
      const { before, after } = attributePair(beforeFiles, afterFiles, fetched);
      // `moved {}` blocks come back already resolved to the root they act in and
      // prefixed with the module path they were found under — a block inside a
      // module applies once per caller, which a flat scan of root files misses.
      const result = computeEquivalence(
        before.resources,
        after.resources,
        after.moved,
        [...new Set([...before.ambiguous, ...after.ambiguous])],
        undefined,
        { priorMoved: before.moved },
      );
      const validateRan = validateOutcome.ran;
      const validatePassed =
        validateRan &&
        validateOutcome.concerns.length === 0 &&
        (validateOutcome.unvalidated ?? 0) === 0;
      // fmt-clean is scoped to the files this run changed — pre-existing drift in
      // untouched files is not the refactor's to fix and must not fail its proof.
      const changed = new Set(changedFilesSinceBase(cwd, base));
      const fmtDriftFiles = [
        ...new Set(
          fmtOutcome.concerns
            .map((c) => c.location.file)
            .filter((f) => changed.size === 0 || changed.has(f)),
        ),
      ];
      const fmtClean = fmtOutcome.ran && fmtDriftFiles.length === 0;

      const reasons = [...result.reasons];
      if (!validatePassed)
        reasons.push(
          validateRan
            ? "`terraform validate` did not pass"
            : "`terraform validate` did not run (terraform not installed) — the equivalence proof is incomplete",
        );
      if (!fmtClean && fmtOutcome.ran && fmtDriftFiles.length > 0)
        reasons.push(
          `\`terraform fmt\` reports drift in changed file(s): ${fmtDriftFiles.join(", ")}`,
        );

      const equivalent = result.equivalent && validatePassed && fmtClean;

      // The wrapper's own verdict, which the static core cannot reach: a
      // validate that RAN and failed is an established defect (`declined`), but a
      // validate that never ran — terraform absent — settles nothing either way
      // and is exactly what `unverifiable` is for. Folding the two together is
      // how "we could not check" comes out sounding like "we checked and it is
      // wrong". `equivalent` is untouched: the gate behaves as it always did.
      const toolVerdict: EquivalenceVerdict =
        result.verdict === "declined" ||
        (validateRan && !validatePassed) ||
        (fmtOutcome.ran && !fmtClean)
          ? "declined"
          : result.verdict === "unverifiable" || !validateRan || !fmtOutcome.ran
            ? "unverifiable"
            : "proven";

      // record for the push-time hard-fail guardrail (read in guardrails.ts) and
      // the evidence bundle (read in terraform_emit_evidence).
      scanSessionOf(ctx.toolState).refactorEquivalence = {
        equivalent,
        verdict: toolVerdict,
        resource_set_equivalent: result.resource_set_equivalent,
        arg_names_equivalent: result.arg_names_equivalent,
        moves_exhaustive: result.moves_exhaustive,
        moves_detected: result.moves_detected,
        validate_passed: validatePassed,
        fmt_clean: fmtClean,
        uncovered_moves: result.uncovered_moves,
        reasons,
      };

      log.info(
        `» terraform_equivalence_check: equivalent=${equivalent} (moves ${result.expected_moves.length}, uncovered ${result.uncovered_moves.length}, resource-set ${result.resource_set_equivalent}, args ${result.arg_names_equivalent}, validate ${validatePassed}, fmt ${fmtClean})`,
      );

      return toolOk({
        ...result,
        equivalent,
        validate_passed: validatePassed,
        validate_ran: validateRan,
        fmt_clean: fmtClean,
        fmt_drift_files: fmtDriftFiles,
        base: base.slice(0, 8),
        // module directories nothing instantiates. Their resources are in no
        // state and are excluded from the comparison — reported so the exclusion
        // is visible rather than silent, since a directory wrongly classified
        // here would take real resources out of the proof. Fetched dirs are not
        // reported: the before tree of an adoption never calls them, which is
        // expected rather than a warning about the customer's own modules.
        uninstantiated_modules: [...new Set([...before.uninstantiated, ...after.uninstantiated])]
          .filter((d) => !fetched.dirs.has(d))
          .sort(),
        reasons,
        note: equivalent
          ? "behaviour-preserving refactor PROVEN (keys-free). For the stronger proof, run terraform_plan — refactor_safe:true corroborates it."
          : "NOT equivalent — the push will be blocked. Fix the issues in `reasons` (an uncovered move is the dangerous one — add the missing `moved {}` block).",
      });
    }),
  });
}
