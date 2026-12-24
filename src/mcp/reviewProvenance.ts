/**
 * Where each comment of a customer-PR review comes from, and what the review
 * owes the scan delta.
 *
 * A comment that cites an introduced finding's `finding_id` is SCANNER-BACKED:
 * it carries the scanner, the rule and the mapped controls, read from the delta
 * rather than from the comment. Any other comment is a REVIEW JUDGEMENT, which
 * the scanners cannot confirm, and says so. Both kinds are audited: a finding
 * with a blocking marker, and every scanner-backed comment, must carry the
 * pre-post audit or it is withheld.
 *
 * Every introduced finding must end up commented on or dismissed with a reason;
 * one that is neither is named in the summary as not addressed, so a silently
 * skipped finding is visible to the author rather than absent.
 */

import { packControlsForConcern } from "#app/mcp/crosswalk";
import { claimsBlockingSeverity, type WithheldFinding } from "#app/mcp/findingAudit";
import {
  controlsTouched,
  type DeltaVerdict,
  failsGate,
  gateCell,
  renderUndeclaredRenames,
  reviewedFindings,
} from "#app/mcp/terraform/deltaSummary";
import { neutralizeMarkup } from "#app/mcp/untrustedContent";
import { type DeltaFinding, type GateDelta, undeclaredRenames } from "#app/scan/index";
import { count } from "#app/utils/prose";

/** An introduced finding the reviewer decided needs no comment, and why. */
export interface Dismissal {
  finding_id: string;
  reason: string;
}

interface ProvenanceComment {
  path: string;
  line: number;
  body?: string | undefined;
  finding_id?: string | undefined;
  audit?: unknown;
}

export type CommentKind =
  { kind: "scanner"; finding: DeltaFinding } | { kind: "judgement"; unknownFindingId?: string };

export interface ClassifiedComments<T> {
  /** comments kept, each with its kind, in input order */
  comments: { comment: T; kind: CommentKind }[];
  /** comments withheld for lacking the audit their kind requires */
  withheld: WithheldFinding[];
}

/** Split review comments into scanner-backed and judgement, withholding the unaudited. */
export function classifyComments<T extends ProvenanceComment>(
  comments: T[],
  delta: GateDelta,
): ClassifiedComments<T> {
  const byId = new Map(delta.introduced.map((f) => [f.concern.id, f]));
  const kept: ClassifiedComments<T>["comments"] = [];
  const withheld: WithheldFinding[] = [];
  for (const comment of comments) {
    const finding = comment.finding_id ? byId.get(comment.finding_id) : undefined;
    const kind: CommentKind = finding
      ? { kind: "scanner", finding }
      : {
          kind: "judgement",
          ...(comment.finding_id ? { unknownFindingId: comment.finding_id } : {}),
        };
    if (!comment.audit && (kind.kind === "scanner" || claimsBlockingSeverity(comment.body))) {
      withheld.push({
        path: comment.path,
        line: comment.line,
        reasons: [
          kind.kind === "scanner"
            ? "a scanner-backed comment was submitted without the pre-post audit"
            : "a 🚨/⚠️ review judgement was submitted without the pre-post audit",
        ],
      });
      continue;
    }
    kept.push({ comment, kind });
  }
  return { comments: kept, withheld };
}

/** The findings handed to the reviewer (`reviewedFindings`) neither cited by a
 *  comment nor dismissed. One past the per-review limit was never the reviewer's
 *  to answer, so it is not counted against them. */
export function unaddressedFindings(
  delta: GateDelta,
  citedIds: Iterable<string>,
  dismissed: readonly Dismissal[],
): DeltaFinding[] {
  const covered = new Set([...citedIds, ...dismissed.map((d) => d.finding_id)]);
  return reviewedFindings(delta).filter((f) => !covered.has(f.concern.id));
}

const code = (text: string): string =>
  `\`${
    neutralizeMarkup(text)
      .replace(/[`\r\n]+/g, " ")
      .trim() || "—"
  }\``;

/**
 * The provenance line closing an inline comment.
 *
 * A scanner-backed comment carries two severities, and the line says which one
 * decides what. The marker it opens with (🚨 ⚠️ ℹ️) is the reviewer's reading of
 * the risk in this configuration; the gate counts the scanner's severity and
 * the required controls. When the two disagree, the line says so, so an ℹ️ that
 * still blocks the merge — or a 🚨 that does not — reads as intended.
 */
export function provenanceLine(
  kind: CommentKind,
  opts: { requiredControls?: string[]; reviewerMarker?: string | null } = {},
): string {
  if (kind.kind === "judgement") {
    return "<sub>**Review judgement** — the scanners do not flag this; it is the reviewer's own reading.</sub>";
  }
  const c = kind.finding.concern;
  const controls = packControlsForConcern(c);
  const blocks = failsGate(kind.finding, opts.requiredControls ?? []);
  const reviewerBlocks = opts.reviewerMarker === "🚨";
  const disagreement = !opts.reviewerMarker
    ? ""
    : blocks && !reviewerBlocks
      ? " — the reviewer rates the risk here lower, but the gate counts the scanner's severity"
      : !blocks && reviewerBlocks
        ? " — the reviewer rates the risk here higher; the gate does not count it"
        : "";
  return (
    `<sub>**Scanner:** ${code(c.rule_id)} (${c.severity} · ${blocks ? "fails the gate" : "below the gate"}${disagreement})` +
    (controls.length ? ` · **Controls:** ${controls.map(code).join(", ")}` : "") +
    "</sub>"
  );
}

/** How a suggestion is rendered once the prover has judged it. */
export function renderSuggestion(
  suggestion: string,
  proof: { proven: boolean; reason: string },
): string {
  if (proof.proven) {
    return `\`\`\`suggestion\n${suggestion}\n\`\`\`\n\n✅ **Proven by re-scan** — ${proof.reason}`;
  }
  // a plain block, not `suggestion`: GitHub offers one-click commit only for
  // the latter, and an unproven change must not be one click from merging.
  return `\`\`\`hcl\n${suggestion}\n\`\`\`\n\n**Unproven** — ${proof.reason} Review it before applying; it is shown as code, not as a committable suggestion.`;
}

function where(f: DeltaFinding): string {
  const c = f.concern;
  return code(c.location.line ? `${c.location.file}:${c.location.line}` : c.location.file);
}

/**
 * The verdict opening a customer-PR review: whether the PR can merge as far as
 * the gate goes, why, and what the author can do next — in plain words, from
 * the delta and the posted comments, so it cannot disagree with the gate.
 */
export function renderReviewVerdict(input: {
  delta: GateDelta;
  verdict: DeltaVerdict;
  /** 🚨/⚠️ review judgements posted — concerns the gate does not count */
  concerns: number;
  /** suggestions a re-scan proved, committable with the apply command */
  proven: number;
  applyCommand: string;
  fixedThreads?: { resolved: number; unresolved: number } | undefined;
  /** the run's `required_controls`, so findings on renamed resources can be told
   *  apart among the ones the gate fails on. */
  requiredControls?: readonly string[];
  /** a passing delta that is not a pass (`gateNotVerified`) */
  notVerified?: boolean | undefined;
}): string {
  const { delta, verdict } = input;
  const introduced = delta.introduced.length;
  const { blocking } = verdict;
  const renamedBlocking = delta.introduced.filter(
    (f) => f.possiblyPreexisting && failsGate(f, [...(input.requiredControls ?? [])]),
  ).length;
  let lead: string;
  if (!verdict.pass && renamedBlocking > 0 && renamedBlocking === blocking) {
    // every blocker rides on a rename: one thing to do, not N findings to read
    lead =
      `**❌ Blocks merge** — the gate fails on ${count(blocking, "finding")}, all on resources ` +
      "that look renamed without a `moved` block. Adding the blocks named below should clear " +
      `${blocking === 1 ? "it" : "them"}.`;
  } else if (!verdict.pass) {
    lead =
      `**❌ Blocks merge** — this pull request introduces ${count(blocking, "finding")} ` +
      `the gate fails on${introduced > blocking ? `, and ${introduced - blocking} lesser` : ""}` +
      `${renamedBlocking > 0 ? `; ${renamedBlocking} of the blocking ones ${renamedBlocking === 1 ? "sits" : "sit"} on resources that look renamed without a \`moved\` block` : ""}.`;
  } else if (input.notVerified) {
    lead =
      "**⚠️ Not verified** — the gate could not check everything, so this is not a pass." +
      (introduced > 0
        ? ` What was checked shows ${count(introduced, "new finding")}, none the gate fails on.`
        : "") +
      " The run's log says which gate could not check.";
  } else if (introduced > 0) {
    lead = `**✅ Passes the gate** — ${count(introduced, "new finding")}, none the gate fails on.`;
  } else {
    lead = "**✅ Passes the gate** — this pull request introduces no scanner findings.";
  }
  const lines = [lead];
  // named whether or not the gate fails: a rename without `moved` is a destroy
  // and re-create at apply, which no severity threshold speaks to.
  const renames = renderUndeclaredRenames(undeclaredRenames(delta.introduced), code);
  if (renames) lines.push(renames);
  if (input.concerns > 0) {
    lines.push(
      `The review also raises ${count(input.concerns, "concern")} the scanners cannot see — the gate does not count ${input.concerns === 1 ? "it" : "them"}, so read before merging.`,
    );
  }
  if (input.proven > 0) {
    lines.push(
      `${input.proven === 1 ? "1 fix is" : `${input.proven} fixes are`} proven by re-scan: comment \`${input.applyCommand}\` to commit ${input.proven === 1 ? "it" : "them"} to this branch.`,
    );
  }
  const fixed = input.fixedThreads;
  if (fixed?.resolved) {
    lines.push(
      `Resolved ${count(fixed.resolved, "earlier thread")} whose finding this push fixed.`,
    );
  }
  if (fixed?.unresolved) {
    lines.push(
      `${count(fixed.unresolved, "earlier thread")} ${fixed.unresolved === 1 ? "is" : "are"} fixed but still open — this workflow's token may not resolve threads (\`contents: write\`).`,
    );
  }
  return `${lines.join("\n\n")}\n\n`;
}

/** The engine-written section closing a customer-PR review body. */
export function renderReviewSummarySection(input: {
  delta: GateDelta;
  verdict: DeltaVerdict;
  dismissed: readonly Dismissal[];
  unaddressed: readonly DeltaFinding[];
  suggestions: { proven: number; unproven: number };
  /** a passing delta that is not a pass (`gateNotVerified`) */
  notVerified?: boolean | undefined;
}): string {
  const { delta, verdict } = input;
  const byId = new Map(delta.introduced.map((f) => [f.concern.id, f]));
  const lines = [
    "",
    "",
    "---",
    "",
    "| Introduced | Resolved | Unchanged | Gate |",
    "| ---: | ---: | ---: | --- |",
    `| ${delta.introduced.length} | ${delta.resolved.length} | ${delta.unchanged.length} | ${gateCell(verdict, input.notVerified)} |`,
    "",
    `<sub>Scanned \`${delta.headSha.slice(0, 7)}\` against its base \`${delta.baseSha.slice(0, 7)}\`; only findings this pull request introduced are commented on.</sub>`,
  ];
  const controls = controlsTouched(delta.introduced);
  if (controls.length) {
    lines.push(
      "",
      `<details><summary>Controls touched (${controls.length})</summary>`,
      "",
      controls.map(code).join(", "),
      "",
      "</details>",
    );
  }
  const { proven, unproven } = input.suggestions;
  if (proven + unproven > 0) {
    lines.push(
      "",
      `**Suggestions:** ${proven} proven by re-scan (committable), ${unproven} unproven (shown as code).`,
    );
  }
  const known = input.dismissed.filter((d) => byId.has(d.finding_id));
  if (known.length) {
    lines.push("", `<details><summary>Dismissed by the reviewer (${known.length})</summary>`, "");
    for (const d of known) {
      const f = byId.get(d.finding_id) as DeltaFinding;
      lines.push(`- ${code(f.concern.rule_id)} at ${where(f)} — ${neutralizeMarkup(d.reason)}`);
    }
    lines.push("", "</details>");
  }
  if (input.unaddressed.length) {
    lines.push(
      "",
      `<details><summary>Introduced but not addressed by the reviewer (${input.unaddressed.length})</summary>`,
      "",
    );
    for (const f of input.unaddressed) {
      lines.push(`- ${f.concern.severity} ${code(f.concern.rule_id)} at ${where(f)}`);
    }
    lines.push("", "</details>");
  }
  const beyond = delta.introduced.length - reviewedFindings(delta).length;
  if (beyond > 0) {
    lines.push(
      "",
      `<sub>${beyond} more introduced finding(s) were past this review's limit of the most severe and are not commented on; the gate counts all of them.</sub>`,
    );
  }
  return lines.join("\n");
}
