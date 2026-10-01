/**
 * The scan delta as Markdown: the job summary of a review run, and the only
 * output of a fork PR's scan-only run.
 *
 * Everything in a row came out of a scanner run over the PR's own files — a
 * file name or a scanner message a fork author chose — so each cell is
 * neutralised and code-spanned before it reaches GitHub's renderer.
 */
import { packControlsForConcern, requiredControlViolations } from "#app/mcp/crosswalk";
import { evaluateGate } from "#app/mcp/terraform/baseline";
import type { DeltaFinding, GateDelta } from "#app/mcp/terraform/scanDelta";
import { SEVERITY_RANK } from "#app/mcp/terraform/types";
import { neutralizeMarkup } from "#app/mcp/untrustedContent";

/**
 * How many introduced findings one review answers individually. Past this the
 * rest are only counted: a review of hundreds of comments is read by no one,
 * and the reviewer's context runs out long before GitHub's limits do. The gate
 * still judges every introduced finding.
 */
export const MAX_REVIEWED_FINDINGS = 40;

/** The introduced findings a review answers one by one: the most severe first. */
export function reviewedFindings(delta: GateDelta): DeltaFinding[] {
  return [...delta.introduced]
    .sort((a, b) => SEVERITY_RANK[b.concern.severity] - SEVERITY_RANK[a.concern.severity])
    .slice(0, MAX_REVIEWED_FINDINGS);
}

/** Rows shown before the rest is summarised as a count; a job summary is capped at 1 MiB. */
const MAX_ROWS = 50;

export interface DeltaVerdict {
  pass: boolean;
  /** introduced findings at or above the gate severity */
  gating: number;
  /** introduced findings on a required control, any severity */
  required: number;
}

/** The gate's verdict on a delta: the same two halves `findings-gate` applies. */
export function deltaVerdict(delta: GateDelta, requiredControls: string[]): DeltaVerdict {
  const introduced = delta.introduced.map((f) => f.concern);
  const gate = evaluateGate(introduced, null);
  const required = requiredControlViolations(introduced, requiredControls);
  return {
    pass: gate.pass && required.length === 0,
    gating: gate.gating.length,
    required: required.length,
  };
}

/** Whether one introduced finding fails the gate on its own — the same two
 *  halves `deltaVerdict` applies to the whole delta. */
export function failsGate(finding: DeltaFinding, requiredControls: string[]): boolean {
  return (
    !evaluateGate([finding.concern], null).pass ||
    requiredControlViolations([finding.concern], requiredControls).length > 0
  );
}

/** The compliance controls the introduced findings touch, sorted and unique. */
export function controlsTouched(findings: readonly DeltaFinding[]): string[] {
  return [...new Set(findings.flatMap((f) => packControlsForConcern(f.concern)))].sort();
}

const cell = (text: string): string =>
  `\`${
    neutralizeMarkup(text)
      .replace(/[`|\r\n]+/g, " ")
      .trim() || "—"
  }\``;

export function renderDeltaSummary(input: {
  delta: GateDelta;
  verdict: DeltaVerdict;
  heading: string;
  /** a line under the heading, e.g. why no model ran. */
  note?: string;
}): string {
  const { delta, verdict } = input;
  const gate = verdict.pass ? "✅ pass" : "❌ fail";
  const lines = [
    `## ${input.heading}`,
    "",
    ...(input.note ? [`> ${input.note}`, ""] : []),
    `Compared \`${delta.headSha.slice(0, 7)}\` with its base \`${delta.baseSha.slice(0, 7)}\`.`,
    "",
    "| Introduced | Resolved | Unchanged | Gate |",
    "| ---: | ---: | ---: | --- |",
    `| ${delta.introduced.length} | ${delta.resolved.length} | ${delta.unchanged.length} | ${gate} |`,
  ];
  if (!verdict.pass) {
    const why = [
      verdict.gating ? `${verdict.gating} introduced high/critical finding(s)` : "",
      verdict.required ? `${verdict.required} on a required control` : "",
    ].filter(Boolean);
    lines.push("", `The gate fails on ${why.join(" and ")}.`);
  }
  const controls = controlsTouched(delta.introduced);
  if (controls.length > 0) lines.push("", `Controls touched: ${controls.map(cell).join(", ")}`);
  if (delta.introduced.length > 0) {
    lines.push(
      "",
      "### Introduced by this pull request",
      "",
      "| Severity | Rule | Location | Resource |",
      "| --- | --- | --- | --- |",
    );
    for (const f of delta.introduced.slice(0, MAX_ROWS)) {
      const c = f.concern;
      const where = c.location.line ? `${c.location.file}:${c.location.line}` : c.location.file;
      const resource = f.address
        ? `${cell(f.address)}${f.possiblyPreexisting ? " (possibly pre-existing: renamed without `moved`)" : ""}`
        : "—";
      lines.push(`| ${c.severity} | ${cell(c.rule_id)} | ${cell(where)} | ${resource} |`);
    }
    const rest = delta.introduced.length - MAX_ROWS;
    if (rest > 0) lines.push("", `…and ${rest} more.`);
  }
  return lines.join("\n");
}
