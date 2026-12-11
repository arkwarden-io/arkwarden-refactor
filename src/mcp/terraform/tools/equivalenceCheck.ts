import { type } from "arktype";
import { REMEDIATE_AND_REFACTOR_MODE, runMode } from "#app/mcp/guardrails";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk, toolSkip } from "#app/mcp/shared";
import { checkOutDetached } from "#app/mcp/terraform/gitScope";
import { initArtefacts, removeNewInitArtefacts } from "#app/mcp/terraform/initArtefacts";
import { initUpgradeFor } from "#app/mcp/terraform/initUpgrade";
import { attributePair } from "#app/mcp/terraform/refactor/attribution";
import { computeEquivalence } from "#app/mcp/terraform/refactor/equivalence";
import { staleReferenceReason, staleReferences } from "#app/mcp/terraform/refactor/references";
import { verifyParameterSubstitution } from "#app/mcp/terraform/refactor/substitution";
import {
  changedFilesSinceBase,
  readFetchedGitModules,
  readTreeAtRef,
  readWorkingTree,
  resolveBaseSha,
  workingTreeFingerprint,
} from "#app/mcp/terraform/refactor/workspace";
import { initFailedRoots, initFailures, scanFmt, scanValidate } from "#app/mcp/terraform/scanners";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { proofTreeFingerprint, settledFingerprint } from "#app/mcp/terraform/treeFingerprint";
import type { Concern, EquivalenceVerdict } from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";
import { resolveModuleCredentialEnv } from "#app/utils/setup/registryAuth";

const TerraformEquivalenceCheckParams = type({});

export function TerraformEquivalenceCheckTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_equivalence_check",
    description:
      "Keys-free EQUIVALENCE PROOF for a `refactor` PR (no cloud credentials). Compares the working tree " +
      "against the run-start commit and proves the refactor preserved behaviour: (1) the same multiset of " +
      "managed resources, (2) identical top-level argument names per resource, and (3) — the highest-risk " +
      "invariant — that EVERY relocated address is covered by a `moved {}` block (zero uncovered moves), " +
      "and (4) that a relocated argument now written as `var.<x>` still resolves, AT THAT ROOT'S CALL SITE, " +
      "to the value it had before — the check that catches a consolidation handing prod's inputs to dev, " +
      "which every other gate here (and a plan) passes; " +
      "then runs `terraform validate` + `terraform fmt -check`. Returns `equivalent` (the overall verdict; " +
      "the push guardrail HARD-BLOCKS when false), plus `uncovered_moves` (a missed `moved {}` = a silent " +
      "destroy/recreate on apply — fix before pushing), `expected_moves`, `resource_set_diff`, and " +
      "`arg_diffs`. An org-repo `git::` module (b.1) IS attributable: the proof reads the content " +
      "`terraform init` fetched at the pinned ref (this tool's own validate step runs the init), so a b.1 " +
      "conversion proves equivalence exactly like a local extraction — when the fetch fails (no access), " +
      "the module stays invisible and the proof declines. For a behaviour-ALTERING change (b.4, adopting a " +
      "third-party module) equivalence is expected to be false — do not claim it. Optional stronger proof: " +
      "call `terraform_plan` first (it reports a plan only when a credentials job supplied a bundle of this tree) and then re-run this check — the plan's own " +
      "create/delete pairing folds into the verdict, and `plan_corroborated: true` records that a real plan " +
      "of THIS tree agreed with the static reading. The pairing is tied to the exact tree the plan saw and " +
      "is discarded if you edited in between.",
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
        runMode(ctx) === REMEDIATE_AND_REFACTOR_MODE &&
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
      // the tree this proof will be bound to, taken before it is read: recorded only if the tree
      // still hashes to this once validate, fmt and init are done
      const treeBefore = proofTreeFingerprint(cwd);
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
      const artefactsBefore = initArtefacts(cwd);
      const fmtOutcome = await scanFmt(cwd);
      const validateOutcome = await scanValidate(cwd, terraformEnv, initUpgradeFor(ctx));

      // Attributed as a PAIR: whether a directory is a module or a root is a
      // property of the change, not of one snapshot. See [[attributePair]].
      // `fetched` lets a `git::`-sourced call (b.1, the org-repo module) resolve
      // to the content init fetched at its pinned ref; absent a fetch, the call
      // stays unattributable and the proof declines as before (fail-safe).
      const fetched = readFetchedGitModules(cwd);
      const { before, after } = attributePair(beforeFiles, afterFiles, fetched);
      // The plan's own reading of what moved, when terraform_plan ran against
      // THIS tree. It is corroboration layered on the keys-free floor, never a
      // substitute: an unmatched create/delete the static proof missed declines
      // the refactor, and an ambiguous pairing makes it unverifiable. Discarded
      // when the tree has changed since the plan — a pairing of code that is no
      // longer there proves nothing in either direction.
      const recordedPairs = scanSessionOf(ctx.toolState).lastPlanPairs;
      const treeFingerprint = workingTreeFingerprint(afterFiles);
      const planPairs =
        recordedPairs && recordedPairs.fingerprint === treeFingerprint
          ? recordedPairs.pairs
          : undefined;
      if (recordedPairs && !planPairs)
        log.info(
          "» terraform_equivalence_check: discarding the recorded plan pairing — the tree changed since that plan ran",
        );
      // `moved {}` blocks come back already resolved to the root they act in and
      // prefixed with the module path they were found under — a block inside a
      // module applies once per caller, which a flat scan of root files misses.
      const result = computeEquivalence(
        before.resources,
        after.resources,
        after.moved,
        [...new Set([...before.ambiguous, ...after.ambiguous])],
        planPairs,
        { priorMoved: before.moved },
      );
      // The VALUE half, which the keys-free core structurally cannot do: it
      // compares argument NAMES, so a consolidation that hands prod's bucket
      // name to dev passes every check above — and the plan too, since each root
      // still declares exactly one bucket. Driven by `expected_moves` so it
      // speaks about exactly the relocations the proof established. The fetched
      // module code goes into BOTH trees, as [[attributePair]] does, so a git
      // module called before and after is compared rather than skipped.
      const withFetched = (files: typeof afterFiles) => [
        ...files,
        ...fetched.files.filter((f) => !files.some((a) => a.path === f.path)),
      ];
      const substitution = verifyParameterSubstitution(
        withFetched(beforeFiles),
        withFetched(afterFiles),
        result.expected_moves,
        { fetchedBySource: fetched.bySource },
      );
      const valuesVerified =
        substitution.value_substitutions?.filter((s) => s.match === true).length ?? 0;

      const validateRan = validateOutcome.ran;
      const validateFailed =
        validateRan &&
        (validateOutcome.concerns.length > 0 || (validateOutcome.unvalidated ?? 0) > 0);
      // a root whose init failed validated without its modules or providers, so
      // its clean result checked almost nothing — it is not a pass
      const shallowRoots = validateRan ? initFailedRoots(cwd) : [];
      // init's own errors, read now with the roots they belong to, before the
      // init artefacts below are taken out of the checkout
      const initFailureDetails = validateRan ? initFailures(cwd) : [];
      // the fetched module code is read and the init outcome known, so what
      // validate's init wrote can go: left behind, it blocks the push
      removeNewInitArtefacts(cwd, artefactsBefore, "terraform_equivalence_check");
      const validatePassed = validateRan && !validateFailed && shallowRoots.length === 0;
      // A repository that does not validate at the run-start commit cannot be
      // proven equivalent by any change made to it — but saying "declined" for
      // errors the change did not introduce sends the editor re-proving forever
      // (a real repository ran its whole token budget that way). Every error
      // inherited is `unverifiable` and a stop; one the change added is its own.
      const inherited =
        validateFailed && !validateOutcome.unvalidated && validateOutcome.concerns.length > 0
          ? await baselineValidateErrors(
              cwd,
              base,
              terraformEnv,
              scanSessionOf(ctx.toolState),
              ctx.tmpdir,
            )
          : null;
      const onlyInherited =
        inherited !== null &&
        validateOutcome.concerns.every((c) => inherited.has(validateErrorKey(c)));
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

      // references the change left naming an address it relocated — validate
      // reports them only after an init that installed every module
      const stale = staleReferences(afterFiles, result.expected_moves);
      const staleReason = staleReferenceReason(stale);
      const reasons = [
        ...result.reasons,
        ...substitution.reasons,
        ...(staleReason ? [staleReason] : []),
      ];
      if (onlyInherited)
        reasons.push(
          `\`terraform validate\` fails at the run-start commit too, with the same ` +
            `${validateOutcome.concerns.length} error(s) — they predate this change, but a tree that does not ` +
            "validate cannot be proven equivalent. STOP: report them as the blocker; re-running this check " +
            "cannot change its answer until they are fixed.\n- " +
            validateOutcome.concerns.slice(0, 5).map(validateErrorKey).join("\n- "),
        );
      else if (!validatePassed)
        reasons.push(
          !validateFailed && shallowRoots.length > 0
            ? `\`terraform init\` did not complete in ${shallowRoots.join(", ")}, so \`terraform validate\` ` +
                "could not check the configuration there — the equivalence proof is incomplete" +
                initFailureDetails.map((f) => `\n- ${f.root}: ${f.error}`).join("")
            : validateRan
              ? // the errors themselves: "did not pass" alone sends the editor
                // hunting for a fault in the proof rather than in its tree
                [
                  "`terraform validate` did not pass",
                  ...validateOutcome.concerns
                    .slice(0, 5)
                    .map(
                      (c) =>
                        `${c.location.file}${c.location.line ? `:${c.location.line}` : ""}: ${c.evidence}`,
                    ),
                ].join("\n- ")
              : "`terraform validate` did not run (terraform not installed) — the equivalence proof is incomplete",
        );
      if (!fmtClean && fmtOutcome.ran && fmtDriftFiles.length > 0)
        reasons.push(
          `\`terraform fmt\` reports drift in changed file(s): ${fmtDriftFiles.join(", ")}`,
        );

      const valuesPreserved = substitution.value_mismatches.length === 0;
      const equivalent =
        result.equivalent &&
        validatePassed &&
        fmtClean &&
        valuesPreserved &&
        stale.length === 0 &&
        substitution.opaque_module_changes.length === 0;

      // The wrapper's own verdict, which the static core cannot reach: a
      // validate that RAN and failed is an established defect (`declined`), but a
      // validate that never ran — terraform absent — settles nothing either way
      // and is exactly what `unverifiable` is for. Folding the two together is
      // how "we could not check" comes out sounding like "we checked and it is
      // wrong". `equivalent` is untouched: the gate behaves as it always did.
      //
      // A value mismatch is `declined` and never `unverifiable`: both sides were
      // read as text and they differ. That is an established violation.
      const toolVerdict: EquivalenceVerdict =
        result.verdict === "declined" ||
        !valuesPreserved ||
        stale.length > 0 ||
        (validateFailed && !onlyInherited) ||
        (fmtOutcome.ran && !fmtClean)
          ? "declined"
          : result.verdict === "unverifiable" ||
              onlyInherited ||
              substitution.opaque_module_changes.length > 0 ||
              !validateRan ||
              shallowRoots.length > 0 ||
              !fmtOutcome.ran
            ? "unverifiable"
            : "proven";

      // record for the push-time hard-fail guardrail (read in guardrails.ts) and
      // the evidence bundle (read in terraform_emit_evidence).
      scanSessionOf(ctx.toolState).refactorEquivalence = {
        // bound to the tree as it stands NOW, after init's artefacts were taken out:
        // the gates, the evidence bundle and the Cloud report honour this proof only
        // while the tree still hashes to it
        tree_fingerprint: settledFingerprint(treeBefore, proofTreeFingerprint(cwd)),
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
        // whether a real plan of THIS tree corroborated the static reading —
        // recorded so the evidence bundle states which of the two proofs backed
        // the verdict rather than implying the stronger one.
        plan_corroborated: result.plan_corroborated,
        values_verified: valuesVerified,
        // whether the ONE doubt a plan can discharge is the only one left. The
        // static core answers that about its own checks; the wrapper's two
        // subprocesses can each raise `unverifiable` on their own account, and a
        // proof incomplete because `terraform validate` never ran is not a proof
        // a pure-move plan settles. So both must have RUN for the claim to hold.
        unsettled_only_keyed_relevel:
          result.unsettled_only_keyed_relevel &&
          toolVerdict === "unverifiable" &&
          validateRan &&
          shallowRoots.length === 0 &&
          fmtOutcome.ran,
      };

      log.info(
        `» terraform_equivalence_check: equivalent=${equivalent} (moves ${result.expected_moves.length}, uncovered ${result.uncovered_moves.length}, resource-set ${result.resource_set_equivalent}, args ${result.arg_names_equivalent}, values ${valuesVerified} verified / ${substitution.value_mismatches.length} changed, validate ${validatePassed}, fmt ${fmtClean}, plan-corroborated ${result.plan_corroborated})`,
      );

      return toolOk({
        ...result,
        equivalent,
        // the VALUE half. `value_substitutions: null` means NOT CHECKED — no
        // relocation put a resource behind a module boundary, so there was no
        // parameterisation to verify.
        values_preserved: valuesPreserved,
        value_substitutions: substitution.value_substitutions,
        value_mismatches: substitution.value_mismatches,
        stale_references: stale,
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
          : onlyInherited
            ? "NOT provable here — the repository already fails `terraform validate` at the run-start commit. Do not re-run this check or edit around it: stop, and report the inherited errors in `reasons` as what blocks any refactor of this tree."
            : substitution.opaque_module_changes.length > 0 && valuesPreserved
              ? "NOT a proof — a module whose code is outside this tree was added, removed, renamed without a `moved` block, or changed source or version, so what it now creates or destroys is unknown here. Prove it with terraform_plan, or ship it proposed-unproven; never as an equivalence claim."
              : valuesPreserved
                ? "NOT equivalent — the push will be blocked. Fix the issues in `reasons` (an uncovered move is the dangerous one — add the missing `moved {}` block)."
                : "NOT equivalent — a VALUE changed. See `value_mismatches`: each root must receive its OWN value at its OWN call site, and a shared module's body must keep what every caller had. Copy the values from the before tree verbatim; do not retype them.",
      });
    }),
  });
}

/** `file: message` — what an error is, not where: an edit above it moves its line. */
function validateErrorKey(c: Concern): string {
  return `${c.location.file}: ${c.evidence}`;
}

/**
 * The validate errors the run-start commit already has, from a throwaway
 * worktree at `base`. Null when that could not be done — every error then reads
 * as the change's own, the safe direction.
 */
async function baselineValidateErrors(
  cwd: string,
  base: string,
  env: Record<string, string> | undefined,
  session: ReturnType<typeof scanSessionOf>,
  tmp: string,
): Promise<Set<string> | null> {
  if (session.baselineValidateErrors?.base === base) {
    return new Set(session.baselineValidateErrors.errors);
  }
  const tree = await checkOutDetached({ cwd, ref: base, tmp, label: "iw-baseline" });
  if (!tree) return null;
  try {
    const outcome = await scanValidate(tree.cwd, env);
    if (!outcome.ran || outcome.unvalidated) return null;
    const errors = outcome.concerns.map(validateErrorKey);
    session.baselineValidateErrors = { base, errors };
    return new Set(errors);
  } finally {
    tree.close();
  }
}
