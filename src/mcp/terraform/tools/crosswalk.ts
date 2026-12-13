import { type } from "arktype";
import { buildCrosswalkReport, type ConcernForCrosswalk } from "#app/mcp/crosswalk";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { log } from "#app/utils/cli";

/** `terraform_compliance_crosswalk`, over the rule-pack in `mcp/crosswalk.ts`. */

const ComplianceCrosswalkParams = type({
  concerns: type({
    id: type.string,
    rule_id: type.string,
    evidence: type.string,
    "category?": type.string,
    "severity?": type.string,
  })
    .array()
    .describe("the concerns to map (pass the `concerns` array from terraform_scan/read_findings)."),
});

export function ComplianceCrosswalkTool(ctx: LocalToolContext) {
  void ctx;
  return tool({
    name: "terraform_compliance_crosswalk",
    description:
      "Map a scan's concerns to the UK public-sector + general compliance controls they touch — NCSC " +
      "Cloud Security Principles, Cyber Essentials, NHS DSPT, Secure by Design, CIS Controls, SOC 2, plus the " +
      "NIST SP 800-53 rev 5 spine, NIST CSF 2.0 pivot, DORA RTS (EU) 2024/1774 and the NCSC Cyber " +
      "Assessment Framework v4.0 — so a " +
      "remediation PR can be narrated to an ASSESSOR in their own framework. Pass the `concerns` from " +
      "terraform_scan/read_findings; returns a per-concern control mapping plus a `by_framework` index and an " +
      "honest `unmapped_concern_ids` list. The mapping is an INDICATIVE starter rule-pack (version + review " +
      "date included) keyed on the defect theme — cite it as 'indicative alignment', never an audit verdict.",
    parameters: ComplianceCrosswalkParams,
    execute: execute(async ({ concerns }) => {
      const report = buildCrosswalkReport(concerns as ConcernForCrosswalk[]);
      log.info(
        `» terraform_compliance_crosswalk: ${report.entries.length} mapped / ${report.unmapped_concern_ids.length} unmapped across ${Object.keys(report.by_framework).length} framework(s)`,
      );
      return toolOk({
        ...report,
        note: `Indicative crosswalk v${report.version} (reviewed ${report.reviewed}) — alignment guidance, not an audit verdict.`,
      });
    }),
  });
}
