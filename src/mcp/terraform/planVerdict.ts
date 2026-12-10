/**
 * The deterministic verdict on a plan bundle: what `plan-verdict` decides and says.
 *
 * No credential, no model. It applies the same judgement `terraform_plan` records
 * ([[judgePlans]]: stateful destroy/replace against `allow_replace`, blast radius,
 * idempotency) to the redacted plans a credentials job wrote, and renders the result
 * for a person (the PR comment) and for a machine (the JSON).
 *
 * TWO LEVELS, deliberately unequal. `verdict` is `fail` for what the push-time destroy
 * gate would have blocked (a stateful destroy/replace `allow_replace` does not cover)
 * and for a plan that disagrees with itself; everything else that wants a person
 * (a high blast radius, a covered stateful replace) is `needs_human` on a `pass`.
 * A pull request is ready for review only when it passes AND needs no one.
 *
 * Pure.
 */

import { bundleRootFacts, type PlanBundle } from "#app/mcp/terraform/planBundle";
import { judgePlans } from "#app/mcp/terraform/planJudgement";

/** how a re-run finds the comment it posted last time. */
export const VERDICT_MARKER = "<!-- arkwarden-plan-verdict -->";

export interface PlanVerdict {
  verdict: "pass" | "fail";
  needs_human: boolean;
  /** the commit the plan was taken of. */
  sha: string;
  fingerprint: string;
  /** why the verdict is `fail`; empty on a pass. */
  reasons: string[];
  /** why a person must look, pass or fail. */
  needs_human_reasons: string[];
  roots_planned: string[];
  totals: { to_add: number; to_change: number; to_destroy: number; destructive: number };
  blocked_destructive: { address: string; action: string; type: string }[];
  stateful_destructive: { address: string; action: string; type: string }[];
  blast_radius: { tier: string; resource_count: number; modules: string[] };
  idempotent: boolean;
  idempotency_warnings: string[];
}

export function buildVerdict(bundle: PlanBundle, allowReplace: string[]): PlanVerdict {
  const facts = bundle.roots.map((root) => ({ root, ...bundleRootFacts(root) }));
  const judged = judgePlans(
    facts.map((f) => ({ dir: f.root.dir, summary: f.summary, stable: f.stable })),
    allowReplace,
  );
  const warnings = facts
    .filter((f) => !f.stable)
    .map(
      (f) =>
        `${f.root.dir}: ${f.stabilityReason ?? "a second plan produced a different change set"}`,
    );
  const reasons: string[] = [];
  if (judged.blockedDestructive.length > 0) {
    reasons.push(
      `${judged.blockedDestructive.length} stateful resource(s) would be destroyed or replaced and \`allow_replace\` does not cover them: ${judged.blockedDestructive
        .slice(0, 10)
        .map((b) => b.address)
        .join(", ")}${judged.blockedDestructive.length > 10 ? ", …" : ""}`,
    );
  }
  if (!judged.agg.idempotent) {
    reasons.push("the plan is not deterministic: a second plan of the same state differed");
  }
  return {
    verdict: reasons.length === 0 ? "pass" : "fail",
    needs_human: judged.escalationReasons.length > 0,
    sha: bundle.sha,
    fingerprint: bundle.fingerprint,
    reasons,
    needs_human_reasons: judged.escalationReasons,
    roots_planned: bundle.roots.map((r) => r.dir),
    totals: {
      to_add: judged.agg.add,
      to_change: judged.agg.change,
      to_destroy: judged.agg.destroy,
      destructive: judged.agg.destructive.length,
    },
    blocked_destructive: judged.blockedDestructive,
    stateful_destructive: judged.classified.stateful,
    blast_radius: {
      tier: judged.blastRadius.tier,
      resource_count: judged.blastRadius.resourceCount,
      modules: judged.blastRadius.modules,
    },
    idempotent: judged.agg.idempotent,
    idempotency_warnings: warnings,
  };
}

const LIST_CAP = 25;

/** an address as inline code that cannot end its span, start a table cell or inject markup. */
function code(address: string): string {
  const safe = address
    .replace(/[\r\n]+/g, " ")
    .replace(/[`|<>]/g, "")
    .slice(0, 200);
  return `\`${safe}\``;
}

/** free text carrying plan-derived words (an address, a reason) as one line of plain text. */
const plain = (text: string): string => text.replace(/[\r\n]+/g, " ").replace(/[`|<>]/g, "");

function list(items: string[]): string[] {
  const shown = items.slice(0, LIST_CAP).map((i) => `- ${i}`);
  if (items.length > LIST_CAP) shown.push(`- … and ${items.length - LIST_CAP} more`);
  return shown;
}

/** the PR comment body: the verdict, why, and what to do next. */
export function verdictMarkdown(v: PlanVerdict): string {
  const lines = [VERDICT_MARKER];
  lines.push(
    v.verdict === "pass"
      ? `### Plan verdict: pass${v.needs_human ? " (needs a person to look)" : ""}`
      : "### Plan verdict: fail",
  );
  lines.push(
    "",
    `Judged by rule from the redacted plan of commit \`${v.sha.slice(0, 12)}\` (${v.roots_planned.length} root(s)): no model, no cloud credentials.`,
    "",
    "| to add | to change | to destroy | destructive | blast radius |",
    "| --- | --- | --- | --- | --- |",
    `| ${v.totals.to_add} | ${v.totals.to_change} | ${v.totals.to_destroy} | ${v.totals.destructive} | ${v.blast_radius.tier} (${v.blast_radius.resource_count} resources, ${v.blast_radius.modules.length} module(s)) |`,
  );
  if (v.reasons.length > 0) {
    lines.push("", "**Why it fails**", ...list(v.reasons.map(plain)));
  }
  if (v.blocked_destructive.length > 0) {
    lines.push(
      "",
      "**Stateful destroy or replace not covered by `allow_replace`**",
      ...list(v.blocked_destructive.map((b) => `${code(b.address)} (${b.action})`)),
      "",
      "Restore the resource, or, only if the replacement is intended, add its address to the `allow_replace` input.",
    );
  }
  const covered = v.stateful_destructive.filter(
    (s) => !v.blocked_destructive.some((b) => b.address === s.address),
  );
  if (covered.length > 0) {
    lines.push(
      "",
      "**Stateful destroy or replace covered by `allow_replace`**",
      ...list(covered.map((b) => `${code(b.address)} (${b.action})`)),
    );
  }
  if (v.idempotency_warnings.length > 0) {
    lines.push("", "**Unstable plan**", ...list(v.idempotency_warnings.map(plain)));
  }
  if (v.needs_human_reasons.length > 0) {
    lines.push("", "**Needs a person**", ...list(v.needs_human_reasons.map(plain)));
  }
  return `${lines.join("\n")}\n`;
}
