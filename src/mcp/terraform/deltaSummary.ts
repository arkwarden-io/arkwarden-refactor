/**
 * The scan delta as Markdown: the job summary of a review run, and the only
 * output of a fork PR's scan-only run.
 *
 * Everything in a row came out of a scanner run over the PR's own files — a
 * file name or a scanner message a fork author chose — so each cell is
 * neutralised and code-spanned before it reaches GitHub's renderer.
 */

import { packControlsForConcern, requiredControlViolations } from "#app/mcp/crosswalk";
import { neutralizeMarkup } from "#app/mcp/untrustedContent";
import {
  type DeltaFinding,
  evaluateGate,
  type GateDelta,
  SEVERITY_RANK,
  type UndeclaredRename,
  undeclaredRenames,
} from "#app/scan/index";
import { count } from "#app/utils/prose";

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
  /** introduced findings that fail either half, each counted once: a high
   *  finding on a required control is in both `gating` and `required`. */
  blocking: number;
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
    blocking: new Set([...gate.gating, ...required]).size,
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

/** Renames a paragraph names before summarising the rest as a count. */
const MAX_RENAMES_NAMED = 5;

/**
 * The undeclared renames in a delta as one paragraph — what happened, what it
 * costs at apply, and the one thing to do about it — or "" when there are none.
 * `fmt` code-spans a value the way the caller's surface does: every address and
 * directory came out of the PR's own files.
 */
export function renderUndeclaredRenames(
  renames: readonly UndeclaredRename[],
  fmt: (text: string) => string,
): string {
  if (renames.length === 0) return "";
  const one = renames.length === 1;
  const named = renames.slice(0, MAX_RENAMES_NAMED).map((r) => {
    const what =
      r.from.address === r.to.address
        ? `${fmt(r.to.address)} moved from ${fmt(r.from.dir || ".")} to ${fmt(r.to.dir || ".")}`
        : `${fmt(r.from.address)} → ${fmt(r.to.address)}`;
    return `${what} (${count(r.findings, "finding")})`;
  });
  const rest = renames.length - named.length;
  return (
    `**${count(renames.length, "resource")} ${one ? "looks" : "look"} renamed without a \`moved\` block:** ` +
    `${named.join(", ")}${rest > 0 ? `, and ${rest} more` : ""}. ` +
    `Without ${one ? "one" : "them"}, \`terraform apply\` destroys the old resource and creates the new one, ` +
    `and every finding on it counts as new. Add a \`moved { from = … to = … }\` block for ${one ? "it" : "each"} ` +
    "and those findings match their base instead."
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

/** The Gate column of a review or job summary table. */
export function gateCell(verdict: DeltaVerdict, notVerified?: boolean): string {
  if (!verdict.pass) return "❌ fail";
  return notVerified ? "⚠️ Not verified" : "✅ pass";
}

export function renderDeltaSummary(input: {
  delta: GateDelta;
  verdict: DeltaVerdict;
  /** a passing delta that is not a pass (`gateNotVerified`) */
  notVerified?: boolean | undefined;
  heading: string;
  /** a line under the heading, e.g. why no model ran. */
  note?: string;
  /**
   * Counts only: no rule, location, resource, rename or control is named, and this line says
   * why. Set on a public repository unless the workflow asked for the detail. Default: the full
   * summary.
   */
  countsOnly?: string;
}): string {
  const { delta, verdict } = input;
  const gate = gateCell(verdict, input.notVerified);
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
    // one finding can fail both halves, so the total is `blocking`, not their sum
    const why = [
      verdict.gating ? `${verdict.gating} high/critical` : "",
      verdict.required ? `${verdict.required} on a required control` : "",
    ].filter(Boolean);
    const n = verdict.blocking;
    lines.push(
      "",
      `The gate fails on ${n} introduced finding${n === 1 ? "" : "s"}: ${why.join(", ")}.`,
    );
  }
  if (input.countsOnly !== undefined) {
    lines.push("", `> ${input.countsOnly}`);
    return lines.join("\n");
  }
  const renames = renderUndeclaredRenames(undeclaredRenames(delta.introduced), cell);
  if (renames) lines.push("", renames);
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
