import { type } from "arktype";
import { packControlsForConcern } from "#app/mcp/crosswalk";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk, toolSkip } from "#app/mcp/shared";
import { reviewedFindings } from "#app/mcp/terraform/deltaSummary";
import type { DeltaFinding } from "#app/mcp/terraform/scanDelta";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { fenceUntrusted, UNTRUSTED_DATA_NOTICE } from "#app/mcp/untrustedContent";

/**
 * The scan delta the engine computed before the agent started: the findings
 * this pull request introduced, one entry per finding the review must either
 * comment on (citing its `finding_id`) or dismiss with a reason.
 *
 * Everything a finding carries came out of a scanner run over the PR's own
 * files, so the list is handed over inside the untrusted-data fence: a scanner
 * message or a file name is evidence of what the tool saw, never an instruction.
 */
export function ReviewScanDeltaTool(ctx: LocalToolContext) {
  return tool({
    name: "review_scan_delta",
    description:
      "The deterministic scan delta of the pull request under review: the base and the head were scanned with the same scanners before you started, and matched by rule and resource address (never by line). " +
      "Returns counts of introduced / resolved / unchanged findings and the INTRODUCED findings, each with a `finding_id`. " +
      "Every introduced finding must end up either as an inline comment that cites its `finding_id`, or in `dismissed` with a stated reason, in create_pull_request_review. " +
      "Resolved and unchanged findings are counts only: never comment on them.",
    parameters: type({}),
    execute: execute(async () => {
      const delta = scanSessionOf(ctx.toolState).gateDelta;
      if (!delta) {
        return toolSkip(
          "no_scan_delta",
          "no scan delta for this run: the base could not be scanned, or this is not a pull request review. " +
            "Review the diff yourself; every comment is then a review judgement.",
        );
      }
      const listed = reviewedFindings(delta).map(describe);
      return toolOk({
        base_sha: delta.baseSha,
        head_sha: delta.headSha,
        counts: {
          introduced: delta.introduced.length,
          resolved: delta.resolved.length,
          unchanged: delta.unchanged.length,
        },
        ...(delta.introduced.length > listed.length
          ? {
              truncated: `${delta.introduced.length - listed.length} more introduced finding(s), none more severe than those listed, are not listed and need no comment: the review summary counts them and the gate judges them.`,
            }
          : {}),
        notice: UNTRUSTED_DATA_NOTICE,
        introduced: fenceUntrusted("scanner findings", JSON.stringify(listed, null, 2)),
      });
    }),
  });
}

function describe(f: DeltaFinding) {
  const c = f.concern;
  return {
    finding_id: c.id,
    source: c.source,
    rule_id: c.rule_id,
    severity: c.severity,
    file: c.location.file,
    line: c.location.line,
    resource: f.address,
    ...(f.possiblyPreexisting
      ? {
          possibly_preexisting:
            "this resource appeared as another with the same finding vanished — likely a rename without a `moved` block",
          ...(f.renamedFrom
            ? { renamed_from: { resource: f.renamedFrom.address, file: f.renamedFrom.file } }
            : {}),
        }
      : {}),
    evidence: c.evidence,
    controls: packControlsForConcern(c),
    ...(c.remediation_hint ? { remediation_hint: c.remediation_hint } : {}),
  };
}
