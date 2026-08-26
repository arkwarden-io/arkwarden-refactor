/**
 * GitHub PR inline annotations (2d).
 *
 * Turns the active scan concerns into GitHub Actions annotation descriptors so
 * they show up inline on the PR's "Files changed" view and in the check summary.
 * A NEW high/critical finding (the gate set) is an `error` annotation; everything
 * else active is a `warning`. The list is capped (GitHub only renders the first
 * handful per level, and a flood of annotations is noise) — the SARIF upload +
 * the dashboard carry the full set.
 *
 * Pure: returns descriptors; the caller emits them via `@actions/core`.
 */
import { PRODUCT_NAME } from "#app/brand";
import type { Concern } from "#app/mcp/terraform/types";
import { redactSecrets } from "#app/utils/redact";

/** Max annotations emitted per run (GitHub throttles display well below this). */
export const MAX_ANNOTATIONS = 50;

export interface FindingAnnotation {
  level: "error" | "warning";
  message: string;
  title: string;
  file: string;
  startLine: number;
}

/**
 * Build annotation descriptors for the active concerns. `gatingIds` is the set of
 * concern ids that fail the gate (new high/critical) — those become `error`s,
 * sorted first so they survive the cap. Concerns with no file location are skipped
 * (an annotation needs a file to anchor to).
 */
export function buildFindingAnnotations(
  active: Concern[],
  gatingIds: ReadonlySet<string>,
  max: number = MAX_ANNOTATIONS,
): FindingAnnotation[] {
  const anchored = active.filter((c) => c.location.file && c.location.file !== "-");
  // Gate-failing findings first so they're never dropped by the cap.
  const ordered = [...anchored].sort((a, b) => {
    const ga = gatingIds.has(a.id) ? 0 : 1;
    const gb = gatingIds.has(b.id) ? 0 : 1;
    return ga - gb;
  });
  return ordered.slice(0, max).map((c) => ({
    level: gatingIds.has(c.id) ? "error" : "warning",
    // LLM02: redact repo-derived evidence before it renders as a durable PR annotation.
    message: redactSecrets(
      c.remediation_hint ? `${c.evidence} — ${c.remediation_hint}` : c.evidence,
    ),
    title: `${PRODUCT_NAME}: ${c.rule_id}`,
    file: c.location.file,
    startLine: c.location.line ?? 1,
  }));
}
