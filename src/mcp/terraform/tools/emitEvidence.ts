import { basename } from "node:path";
import { type } from "arktype";
import { PRODUCT_NAME } from "#app/brand";
import { runAssessmentPipeline } from "#app/mcp/assess";
import { runMode } from "#app/mcp/guardrails/paths";
import type { LocalToolContext } from "#app/mcp/localContext";
import { resolveWithinCwdKeepingName } from "#app/mcp/pathWithinCwd";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { writeEmittedArtefact } from "#app/mcp/terraform/emittedArtefacts";
import {
  buildCostStatement,
  buildEgressStatement,
  buildEvidenceBundle,
  buildRefactorStatement,
  DEFAULT_EVIDENCE_PATH,
  proposedChangeOf,
} from "#app/mcp/terraform/evidence";
import { refactorProofForTree } from "#app/mcp/terraform/proofBinding";
import { collectWorkspaceProvenance } from "#app/mcp/terraform/refactor/provenance";
import { scanSessionOf, upgradeStatementOf } from "#app/mcp/terraform/scanSession";
import { loadSigningKey, signatureMetadata, signBytes } from "#app/mcp/terraform/signing";
import { suppliedPlanFor } from "#app/mcp/terraform/suppliedPlanSession";
import { probedToolVersions, type Severity, treeHash } from "#app/scan/index";
import { log } from "#app/utils/cli";
import { githubContext } from "#app/utils/env";
import { scanContextOf } from "#app/utils/run/findingDetails";

const TerraformEmitEvidenceParams = type({
  "output_path?": type.string.describe(
    `where to write the evidence bundle (default: ./${DEFAULT_EVIDENCE_PATH} in the workspace). Commit it so the compliance/ path is the auditable evidence trail.`,
  ),
  "proposed_unproven?": type("boolean").describe(
    "set true when emitting evidence for a behaviour-altering change shipped WITHOUT a plan (a refactor b.4 third-party-module adoption, a module or provider-major bump, a deprecated-pattern migration), so the bundle records the unmissable `proposed — unproven` marker (it asserts nothing about runtime behaviour). Ignored when a keys-free equivalence proof was already recorded this run.",
  ),
  "reviewed_plan?": type("boolean").describe(
    "refactor b.4 with a plan bundle only: set true when the adoption ships with a REVIEWED PLAN DELTA — terraform_plan must have reported a plan this session (refused otherwise), and the bundle records that the claim rests on a human reviewing that plan. This is the marker the push gate accepts in place of an equivalence proof for a behaviour-altering adoption.",
  ),
});

export function TerraformEmitEvidenceTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_emit_evidence",
    description:
      "Emit a backend-free compliance EVIDENCE BUNDLE (auditor-facing JSON) for the workspace — the wedge that " +
      "produces assessor-ready evidence with no cloud and no backend. Runs the read-only assessment and writes " +
      `a deterministic bundle (default \`${DEFAULT_EVIDENCE_PATH}\`): overall \`posture\`, per-control ` +
      "statements each with a five-status verdict (fail / not-code-verifiable), the scanner `coverage` " +
      "(verified vs inconclusive), and the indicative crosswalk index. Commit the file so `compliance/` is the " +
      `auditable trail. It NEVER modifies Terraform or opens a PR. The schema is ${PRODUCT_NAME}'s own (not OSCAL); ` +
      "the bundle is indicative alignment guidance, never an audit verdict, and never claims a pass it can't " +
      "code-verify. Pairs with `terraform_assess` (the human-readable report) and `terraform_emit_sarif`.",
    parameters: TerraformEmitEvidenceParams,
    execute: execute(async ({ output_path, proposed_unproven, reviewed_plan }) => {
      // the operator's threshold only: a threshold the model picks could drop real findings from an
      // artefact that is signed or committed as evidence
      const threshold: Severity = (ctx.payload.severityThreshold as Severity | undefined) ?? "low";
      const session = scanSessionOf(ctx.toolState);
      // A reviewed-plan claim with no plan is a lie, so it is refused loudly
      // rather than silently recorded — the agent must run terraform_plan first.
      if (reviewed_plan && !session.lastPlanTotals) {
        throw new Error(
          "reviewed_plan: true was passed but NO terraform plan ran this session — a reviewed-plan " +
            "claim needs the plan it reviews. Call terraform_plan first, or (when it reports no plan) use " +
            "proposed_unproven: true instead.",
        );
      }
      const { cwd, open, scorecard, crosswalk, outcomes, omittedBelowThreshold } =
        await runAssessmentPipeline(scanContextOf(ctx), threshold, () => suppliedPlanFor(ctx));

      // refactor statement (omitted on a non-refactor run): the recorded keys-free
      // equivalence proof + adopted-module provenance + the proposed-unproven marker.
      const refactor = buildRefactorStatement({
        equivalence: refactorProofForTree(session, cwd),
        provenance: collectWorkspaceProvenance(cwd),
        proposedUnproven: proposed_unproven ?? false,
        planTotals: session.lastPlanTotals,
        reviewedPlan: reviewed_plan ?? false,
        change: proposedChangeOf(runMode(ctx)),
      });
      // surface the proposed-unproven verdict to the Cloud report (cloudReport.ts):
      // an equivalence proof, when present, takes precedence, so only record the
      // flag when the statement actually resolved to proposed-unproven — and NOT
      // for a reviewed-plan emit: the wire has no reviewed-plan value, and
      // labelling a plan-reviewed adoption "shipped without a plan" on the
      // dashboard would be the wrong claim. Reviewed-plan runs keep today's
      // Cloud rendering; the marker below is what the push gate reads.
      if (refactor?.proposed_unproven && !reviewed_plan) session.refactorProposedUnproven = true;
      // the reviewed-plan marker the refactor proof gate reads. Session-only —
      // the wire verdict enum is untouched.
      if (reviewed_plan) {
        session.refactorReviewedPlan = true;
        // bound to the plan it reviewed: the push gates read it against the last plan's fingerprint
        session.refactorReviewedPlanFingerprint = session.lastPlanFingerprint;
      }
      // cost statement (omitted unless terraform_emit_cost ran): the SAME idle-floor
      // numbers cost.md shows, so the artifact and the signed bundle can't disagree.
      const cost = buildCostStatement(session.lastIdleFloor);
      // drift statement (omitted unless detect_plan_drift ran): drift — with the
      // forgotten blind-spot list and any coverage gap — enters the SIGNED bundle
      // instead of dying as a run verdict.
      const drift = session.lastDrift;
      // upgrade statement (omitted unless terraform_provider_upgrade
      // matched a pack): binds the detected transforms to the plan that came
      // after them. The plan facts are read from the session rather than taken
      // from the agent, so a "proven" verdict cannot be self-reported. A run with
      // no plan becomes the `no-plan` verdict rather than a silent omission.
      const upgrade = upgradeStatementOf(session);

      // SECURITY: confine the agent-supplied path to the workspace (same guard as
      // terraform_emit_sarif) so it can't clobber arbitrary files on the runner.
      const target = resolveWithinCwdKeepingName(cwd, output_path ?? DEFAULT_EVIDENCE_PATH);
      // Ed25519 signing (opt-in via ARKWARDEN_SIGNING_KEY). A set-but-malformed
      // key throws here — a configured signer must never silently emit unsigned.
      const signingKey = loadSigningKey();
      const sigPath = `${target}.sig`;
      const gh = githubContext();
      const bundle = buildEvidenceBundle({
        scorecard,
        crosswalk,
        concerns: open,
        subject: {
          scanned_dir: cwd,
          repo: gh.repository,
          ref: gh.refName,
          commit: gh.sha,
        },
        generatedAt: new Date().toISOString(),
        refactor,
        cost,
        drift,
        upgrade,
        // WHO produced this evidence: the resolved model (absent on a
        // local MCP session), the runtime, and the exact scanner builds the
        // integrity gate observed before executing them this session.
        provenance: {
          model: ctx.resolvedModel ?? null,
          node: process.version,
          scanners: probedToolVersions(),
        },
        // the egress bound those same scanners ran under, per outcome.
        egress: buildEgressStatement(outcomes),
        // what the posture is a view OF: the threshold, what it dropped, which files
        scope: {
          severity_threshold: threshold,
          omitted_below_threshold: omittedBelowThreshold,
          scanned_tree_sha256: treeHash(cwd, "evidence-scope"),
        },
        signature: signingKey ? signatureMetadata(signingKey, basename(sigPath)) : null,
      });
      const bytes = `${JSON.stringify(bundle, null, 2)}\n`;
      // (the default compliance/ dir may not exist yet on a first run; the writer creates it)
      writeEmittedArtefact(ctx.toolState, cwd, target, bytes);
      // detached signature over the EXACT bytes written (builder is deterministic,
      // so no canonicaliser) — verify with `arkwarden-refactor verify-evidence`.
      if (signingKey)
        writeEmittedArtefact(ctx.toolState, cwd, sigPath, `${signBytes(bytes, signingKey)}\n`);

      log.info(
        `» terraform_emit_evidence: ${scorecard.posture} — ${bundle.control_statements.length} control statement(s) → ${target}` +
          (signingKey
            ? ` (signed ed25519, key ${signingKey.fingerprint.slice(0, 16)}…)`
            : " (unsigned — no ARKWARDEN_SIGNING_KEY)"),
      );
      return toolOk({
        output_path: target,
        posture: bundle.posture,
        statements: bundle.control_statements.length,
        verification: bundle.summary.verification,
        ...(bundle.refactor ? { refactor_verdict: bundle.refactor.verdict } : {}),
        signed: signingKey !== null,
        ...(signingKey
          ? { signature_path: sigPath, key_fingerprint_sha256: signingKey.fingerprint }
          : {}),
      });
    }),
  });
}
