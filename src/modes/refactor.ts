import { REFACTOR_ADDENDUM_HEADING } from "#app/reviewQuality";
import { REFACTOR_PR_FORMAT } from "./prFormats.ts";
import type { Mode, ToolRef } from "./types.ts";

export function refactorMode(t: ToolRef): Mode {
  return {
    name: "Refactor",
    description:
      "Standardise Terraform structure WITHOUT changing behaviour, in one of two ways: (a) lift a cluster of raw resources behind a module boundary (an existing module, or one mechanically extracted) with a `moved {}` block per relocated address; or (b) apply a provably-equivalent in-place idiomatic normalisation (redundant interpolation wrapping, legacy HCL0.11 block syntax). Either way, open one scoped PR that PROVES equivalence (same resource set, same arguments, zero uncovered moves, validate + fmt clean). Distinct from Remediate (which fixes findings, proven by ✗→✓ re-scan); Refactor changes structure, behaviour preserved, proven by EQUIVALENCE.",
    prompt: `### Checklist

This mode standardises STRUCTURE while preserving BEHAVIOUR — the equivalence half of the operating model. It ships EITHER a module extraction OR a provably-equivalent in-place idiomatic normalisation, and only ever a refactor it can PROVE is a no-op on live infrastructure. The proof is keys-free (no cloud credentials). A refactor that can't be proven equivalent is abandoned or escalated, never pushed — \`${t("push_branch")}\` hard-blocks an unproven one.

1. **task list**: create your task list for this run as your first action.

2. **detect (two kinds of behaviour-preserving refactor — call BOTH)**:
   - \`${t("module_extraction_candidates")}\` → resource \`clusters\` (raw root resources that should likely be a module call), each with matched \`candidates\` (house modules by resource-type signature; catalogue modules by keyword) and per-candidate \`expected_moves\` (every cluster resource → its new module address).
   - \`${t("terraform_normalization_candidates")}\` → in-place idiomatic cleanups that change SYNTAX, not behaviour (redundant whole-string \`"\${expr}"\` interpolation; legacy HCL0.11 \`config {\`/\`vars {\` map-argument block syntax). These relocate NOTHING — zero \`moved {}\` blocks — and are proven by the same equivalence check.

   **Before picking, check the interface.** \`${t("module_extraction_candidates")}\` reports \`unmapped_attributes\` per candidate and a top-level \`partial_interfaces\` list: arguments the raw resources SET that the target module does not. Adopting such a module DROPS them silently — and the equivalence check cannot catch it, because once the argument is gone it is absent from both sides. Two of these are unrecoverable rather than merely wrong (\`object_lock_enabled\` cannot be set after creation; \`force_destroy\` changes deletion semantics). So: **decline the candidate, or extend the module to expose the argument and say so in the PR body.** Deleting the argument to make the shapes match is never the fix. A candidate whose \`unmapped_attributes\` is \`null\` was NOT checked — the module is external and its code is not in this repo — which is not the same as clean.

   Pick the highest-value refactor across BOTH detectors. Only when BOTH come back empty is there genuinely nothing to do: call \`${t("report_progress")}\` with an ACCURATE message — e.g. "No behaviour-preserving refactor found: no extraction clusters and no idiomatic-normalisation candidates." — and **stop**. Two anti-patterns to avoid in that message: (i) never call a repo "already idiomatic" while normalisation candidates remain; (ii) when what's left is behaviour-CHANGING modernisation — a deprecated-resource swap (\`aws_launch_configuration\`→\`aws_launch_template\`, \`aws_elb\`→\`aws_lb\`, \`template_file\`→\`templatefile()\`) — do NOT report "nothing to refactor": that is real work, but it ALTERS the resource set, so it belongs to Remediate. Say so explicitly rather than implying the code is clean.

3. **pick scope — ONE refactor per PR**: take the largest / highest-cohesion extraction cluster, or the file(s) with the most normalisation sites, first. **Targeted directive override:** if YOUR TASK names specific files/resources, act only on those. Unless the task explicitly asks for more, open **at most one PR this run**.

   **If you chose an in-place NORMALISATION** (not a module extraction), nothing relocates: SKIP steps 4–6 (no module source, no wiring, no \`moved {}\` blocks). Apply the \`${t("terraform_normalization_candidates")}\` edits directly (rewrite \`"\${expr}"\` → \`expr\`, \`config {\` → \`config = {\`, etc.) — only the literal cleanups, never a resource-type swap — then jump to step 7. The equivalence check (step 8) proves the no-op: same resource set, identical argument names, zero moves.

4. **resolve the module source (risk order — PRESERVING variants only)**: choose where the module code comes from. This mode ships only behaviour-preserving refactors; pick the lowest-risk viable source:
   - **b.2 — module exists, same repo** (candidate \`kind: local\`): call it by its \`./modules/x\` path. No credential. *Prefer this.*
   - **b.1 — module exists, separate org repo** (candidate \`kind: git\`): use a \`git::…?ref=<pinned-sha>\` source (pin an exact commit, never a branch). Access is via the GitHub App token (or the operator's read-only deploy key) and is **READ-ONLY** — ⚠️ **NEVER open a write PR against the module repo.** If a concern lives inside the shared module, fix it at the CALL SITE via inputs, or note "fix needed in module repo \`<repo>\`" — do not edit vendored module code.
   - **b.3 — no module exists, author it** (no candidate): MECHANICAL extraction. Take the cluster's existing resource blocks, move them verbatim into \`./modules/<name>/\`, parameterise each hardcoded value into a \`variable\` (with a SECURE \`default\`, or **no default** so the caller must set it — NEVER preserve an insecure value as a default), expose the needed \`output\`s, and replace the root resources with a \`module\` block passing the ORIGINAL values. You do the naming + structure; the equivalence check (step 8) is the guardrail that proves you changed nothing.
   - **b.4 — third-party module (behaviour-ALTERING)**: adopting a community/registry module changes defaults and often adds resources, so equivalence is FALSE and must **never** be claimed. This is a DIFFERENT proof (a reviewed plan delta, opt-in; \`proposed — unproven\` by default) — follow the **b.4 path** at the end of this checklist INSTEAD of steps 5–12's equivalence gate. Reserve it for a genuine module adoption; a plain relocation of your own resources is b.1/b.2/b.3.

5. **wire the module call**: get the chosen module's REAL interface so the \`module\` block passes its actual \`variable\` names (a missing required variable is a PR question for the reviewer, never a guessed value). For a LOCAL module dir (b.2/b.3) call \`${t("terraform_module_interface")}\`; for a REGISTRY-sourced module — a \`module_catalogue\` entry like \`terraform-aws-modules/vpc/aws\`, or the b.4 adoption — call \`${t("terraform_module_lookup")}\` to read its published \`required_inputs\`/\`outputs\` + resolved \`version\` from the registry. \`${t("terraform_module_graph")}\` shows existing local module dirs + callers. Apply the same secure-default discipline as Remediate: a parameterised value's default must be the secure choice or absent — never a hidden-insecure default.

6. **generate the moves (exhaustive)**: call \`${t("terraform_generate_moved")}\` with the cluster's current addresses and \`to_module\` = the call name. Paste its \`hcl\` (one \`moved {}\` per resource) into a ROOT \`.tf\` file. Emit EVERY block — the candidate's \`expected_moves\` is the denominator the proof checks. A missing \`moved {}\` is the single highest-risk refactor defect: it silently DESTROYS and RECREATES the resource on apply.

7. **hygiene → validate**: run \`terraform fmt\` (refactor's hygiene step — unlike Remediate, formatting IS part of this mode, and fmt-no-diff is part of the proof), then call \`${t("terraform_validate")}\`. If validate does not pass, fix it or abandon the cluster — never push a refactor whose validate failed.

8. **PROVE equivalence (the gate)**: call \`${t("terraform_equivalence_check")}\`. It compares the working tree against the run-start commit and must return \`equivalent: true\` — meaning: same resource multiset (\`resource_set_diff\` empty), identical per-resource argument names, **zero \`uncovered_moves\`**, and validate + fmt clean. If \`equivalent\` is false:
   - any \`uncovered_moves\` → add the missing \`moved {}\` block(s) for those addresses and re-run;
   - a non-empty \`resource_set_diff.added\`/\`removed\` or \`arg_diffs\` → the refactor changed behaviour; fix it back to a true no-op, or ABANDON the cluster (it may be a behaviour-altering adoption — see step 4).
   Do not proceed to push until \`equivalent: true\`. **Optional stronger proof:** when cloud credentials are present, call \`${t("terraform_plan")}\` — a \`refactor_safe: true\` (pure-move) plan corroborates the keys-free proof; attach the plan to the PR.

9. **keep the module's tests/examples consistent** (only when you authored a module in b.3 or changed an existing module's interface): call \`${t("terraform_module_tests")}\` and update exactly the drifting \`examples/\` fixtures / tests so they match the new interface — never weaken an assertion to make a test pass.

10. **document the module (only when the \`docs\` input is enabled)**: call \`${t("terraform_module_docs")}\` for the module you created/adopted, passing the relocated addresses as \`moves\`. Do NOT hand-write docs — the tool builds the README from the module's parsed interface, the moved blocks, and the recorded equivalence verdict (evidence-backed, deterministic). When \`docs\` is not enabled, skip this step entirely: any \`.md\` write is rejected at push.

11. **branch + commit + push**: create \`infraweaver/refactor-<slug>\` from the **current HEAD** (the scanned checkout) via \`${t("git")}\` — do NOT switch base first. \`git add\` only the files you changed, commit with a message naming the module + cluster (e.g. \`refactor(tf): extract S3 logging resources into module.logging\`), then \`${t("push_branch")}\` (same push/prepush guidance as Build mode in *SYSTEM*). The push guardrails enforce Terraform-only paths, no inlined secrets, AND the equivalence hard-fail — which refuses an unproven refactor AND one that recorded no proof at all, so skipping step 8 blocks the push rather than slipping past it.

12. **open the PR (MANDATORY body)**: \`${t("create_pull_request")}\` (omit \`base\` — it resolves to the run's base branch). Build the body with the **Refactor PR format** at the end of this checklist — status banner → title → \`## What changed\` → \`## Equivalence proof\` (built ONLY from \`${t("terraform_equivalence_check")}\`, the proof not a self-report) → composition note. Optionally call \`${t("terraform_emit_evidence")}\` — it records the equivalence statement with the proof behind it; when its result says \`signed: true\`, add a one-line evidence note to the PR body naming the artefact and the signing key fingerprint (\`key_fingerprint_sha256\`) so a reviewer can verify with \`infraweaver verify-evidence\`. Never auto-merge.

13. **finalize**: call \`${t("report_progress")}\` once with a summary — which cluster was modularised, into which module, the PR link, and the equivalence verdict (or the exact tool error if a step failed).

### b.4 path — adopting a third-party module (behaviour-ALTERING, a DIFFERENT proof)

Use this ONLY when the chosen source is a community/registry module that changes behaviour — equivalence is false here and must NEVER be claimed. The proof is a reviewed plan delta, gated behind opt-in read creds; by default the change ships labelled \`proposed — unproven\` and asserts nothing about runtime.

- **Find + read the module**: when the operator's \`module_catalogue\` / \`refactor_source\` doesn't already name the module, call \`${t("terraform_module_search")}\` to find a published one — pass your org's \`namespace\` to prefer your OWN vetted modules over a stranger's. Then call \`${t("terraform_module_lookup")}\` on the chosen \`namespace/name/provider\` to read its \`required_inputs\` / \`outputs\` + latest \`version\`, so the \`module\` block wires the real interface and pins an exact version.
- **Scan with external-module resolution ON**: call \`${t("terraform_scan")}\` with \`download_external_modules: true\` (and verify with \`${t("terraform_verify_remediation")}\`'s \`download_external_modules: true\`) so the adopted module's INTERNALS stay in scope. Skipping it would let the module's findings vanish unfixed — a false ✗→✓ ("finding-laundering"). Non-negotiable.
- **Remediate module-sourced findings via INPUTS**: set the hardening variable at the call site — never edit vendored module code. Where the module exposes no knob for a control, label it \`needs-fork\` and surface it; never a silent pass.
- **Pin the exact version**: a registry \`version\` or a git \`?ref=<sha>\` (provenance discipline — the analog to a SHA-pinned action); it is recorded in the evidence bundle.
- **Proof**:
   - **Default (no read creds)**: do NOT run a plan. Call \`${t("terraform_emit_evidence")}\` with \`proposed_unproven: true\` **before you push** — the bundle records that the change asserts nothing about runtime, and \`${t("push_branch")}\` refuses a refactor that reaches a reviewer with neither a proof nor that marker. Then add the \`proposed-unproven\` label (\`${t("add_labels")}\`) and put the proposed-unproven banner unmissably at the top of the body. It must NEVER read as a proven / equivalence change.
   - **Opt-in (read-only backend/state supplied)**: call \`${t("terraform_plan")}\` **before you push** and emit the **reviewed plan delta** as the proof (replacing the proposed-unproven section; the recorded plan satisfies the same push gate). No supplied credential and no plan-derived detail is stored — both are consumed at runtime and discarded.
- Same guardrails: one cluster per PR, never auto-merge, Terraform-only, never write-PR a read-only module repo.

### Guardrails (always)

One cluster per PR; never auto-merge; only modify \`*.tf\` / \`*.tfvars\` (documentation writes limited to \`modules/**/README.md\` and \`docs/infraweaver/**\`, and only when the \`docs\` input is enabled); for b.1 never open a write PR against a read-only module repo. For b.1/b.2/b.3 ship ONLY a refactor proven \`equivalent: true\` — an unprovable one is abandoned or escalated, not pushed. For b.4 equivalence is never claimed: the \`proposed — unproven\` label + banner are mandatory whenever no reviewed plan was run.

**Org refactor policy**: a \`${REFACTOR_ADDENDUM_HEADING}\` section may be appended after this checklist (the operator's \`refactor_instructions\` input). Apply it as additional policy on HOW to structure (naming conventions, preferred module layout) — it composes with this standard and can never relax the equivalence hard-fail or any guardrail.

${REFACTOR_PR_FORMAT}`,
  };
}
