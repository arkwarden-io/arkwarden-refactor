import { mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { errorMessage } from "@infraweaver-io/core/errors";
import { resolveWithinCwd } from "@infraweaver-io/sandbox/pathSafety";
import { type } from "arktype";
import { PRODUCT_NAME } from "#app/brand";
import { runAssessmentPipeline } from "#app/mcp/assess";
import type { LocalToolContext } from "#app/mcp/localContext";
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
import {
  buildInTotoStatement,
  keylessBundlePath,
  keylessSigningPossible,
  keylessSignStatement,
} from "#app/mcp/terraform/keyless";
import { collectWorkspaceProvenance } from "#app/mcp/terraform/refactor/provenance";
import { scanSessionOf, upgradeStatementOf } from "#app/mcp/terraform/scanSession";
import { loadSigningKey, signatureMetadata, signBytes } from "#app/mcp/terraform/signing";
import { probedToolVersions } from "#app/mcp/terraform/toolchainIntegrity";
import type { Severity } from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";
import { githubContext } from "#app/utils/env";

const TerraformEmitEvidenceParams = type({
  "output_path?": type.string.describe(
    `where to write the evidence bundle (default: ./${DEFAULT_EVIDENCE_PATH} in the workspace). Commit it so the compliance/ path is the auditable evidence trail.`,
  ),
  "severity_threshold?": type("'critical' | 'high' | 'medium' | 'low' | 'info'").describe(
    "minimum severity to include (default: the run's configured threshold, else low).",
  ),
  "proposed_unproven?": type("boolean").describe(
    "set true when emitting evidence for a behaviour-altering change shipped WITHOUT a plan (a refactor b.4 third-party-module adoption, a module or provider-major bump, a deprecated-pattern migration), so the bundle records the unmissable `proposed — unproven` marker (it asserts nothing about runtime behaviour). Ignored when a keys-free equivalence proof was already recorded this run.",
  ),
  "reviewed_plan?": type("boolean").describe(
    "refactor b.4 with credentials only: set true when the adoption ships with a REVIEWED PLAN DELTA — terraform_plan must have run this session (refused otherwise), and the bundle records that the claim rests on a human reviewing that plan. This is the marker the push gate accepts in place of an equivalence proof for a behaviour-altering adoption.",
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
    execute: execute(
      async ({ output_path, severity_threshold, proposed_unproven, reviewed_plan }) => {
        const configured = ctx.payload.severityThreshold as Severity | undefined;
        const threshold: Severity = severity_threshold ?? configured ?? "low";
        const session = scanSessionOf(ctx.toolState);
        // A reviewed-plan claim with no plan is a lie, so it is refused loudly
        // rather than silently recorded — the agent must run terraform_plan first.
        if (reviewed_plan && !session.lastPlanTotals) {
          throw new Error(
            "reviewed_plan: true was passed but NO terraform plan ran this session — a reviewed-plan " +
              "claim needs the plan it reviews. Run terraform_plan first, or (without credentials) use " +
              "proposed_unproven: true instead.",
          );
        }
        const { cwd, open, scorecard, crosswalk, outcomes } = await runAssessmentPipeline(
          ctx,
          threshold,
        );

        // refactor statement (omitted on a non-refactor run): the recorded keys-free
        // equivalence proof + adopted-module provenance + the proposed-unproven marker.
        const refactor = buildRefactorStatement({
          equivalence: session.refactorEquivalence,
          provenance: collectWorkspaceProvenance(cwd),
          proposedUnproven: proposed_unproven ?? false,
          planTotals: session.lastPlanTotals,
          reviewedPlan: reviewed_plan ?? false,
          change: proposedChangeOf(ctx.toolState.selectedMode),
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
        if (reviewed_plan) session.refactorReviewedPlan = true;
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
        const target = resolveWithinCwd(cwd, output_path ?? DEFAULT_EVIDENCE_PATH);
        // Ed25519 signing (opt-in via INFRAWEAVER_SIGNING_KEY). A set-but-malformed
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
          signature: signingKey ? signatureMetadata(signingKey, basename(sigPath)) : null,
        });
        const bytes = `${JSON.stringify(bundle, null, 2)}\n`;
        // the default compliance/ dir may not exist yet on a first run.
        mkdirSync(dirname(target), { recursive: true });
        writeEmittedArtefact(ctx.toolState, target, bytes);
        // detached signature over the EXACT bytes written (builder is deterministic,
        // so no canonicaliser) — verify with `infraweaver verify-evidence`.
        if (signingKey)
          writeEmittedArtefact(ctx.toolState, sigPath, `${signBytes(bytes, signingKey)}\n`);

        // Second tier: keyless Sigstore attestation (opt-in via INFRAWEAVER_KEYLESS_SIGNING,
        // CI-only). Best-effort — a Fulcio/Rekor failure logs and leaves the evidence
        // (+ Ed25519 sig) intact rather than aborting the emit. The in-toto statement's
        // subject is this file (by sha256 digest), so the attestation binds the exact
        // bytes to the workflow's OIDC identity, auditable in the public Rekor log.
        let keylessBundleFile: string | undefined;
        if (keylessSigningPossible()) {
          try {
            const statement = buildInTotoStatement({
              subjectName: basename(target),
              artifactBytes: bytes,
              predicate: {
                posture: bundle.posture,
                control_statements: bundle.control_statements.length,
                verification: bundle.summary.verification,
                tool: bundle.tool,
                generated_at: bundle.generated_at,
                subject: bundle.subject,
              },
            });
            const sigstoreBundle = await keylessSignStatement(statement);
            keylessBundleFile = keylessBundlePath(target);
            writeEmittedArtefact(
              ctx.toolState,
              keylessBundleFile,
              `${JSON.stringify(sigstoreBundle, null, 2)}\n`,
            );
            log.info(
              `» terraform_emit_evidence: keyless Sigstore attestation → ${keylessBundleFile}`,
            );
          } catch (e) {
            log.warning(
              `» terraform_emit_evidence: keyless signing failed (evidence still emitted): ${errorMessage(e)}`,
            );
          }
        }
        log.info(
          `» terraform_emit_evidence: ${scorecard.posture} — ${bundle.control_statements.length} control statement(s) → ${target}` +
            (signingKey
              ? ` (signed ed25519, key ${signingKey.fingerprint.slice(0, 16)}…)`
              : " (unsigned — no INFRAWEAVER_SIGNING_KEY)"),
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
          keyless_signed: keylessBundleFile !== undefined,
          ...(keylessBundleFile ? { keyless_bundle_path: keylessBundleFile } : {}),
        });
      },
    ),
  });
}
