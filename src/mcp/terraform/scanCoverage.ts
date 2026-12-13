import type { ScannerOutcome } from "#app/mcp/terraform/types";

/**
 * The `partial` check name for a scanner that ran but reported that it could not
 * read part of the tree (tflint's `errors`, Checkov's `parsing_errors`). What it
 * could not read it did not check, so unlike the native pack's schema-backed
 * blind spots this is a coverage gap for the gate.
 */
export const READ_ERRORS_CHECK = "scanner-read-errors";

/**
 * The `partial` check name for planned cloud names that break a rule and cannot be placed in
 * source ([[planCloudNames]]). Like a scanner's read errors it is a place the scan did not
 * look: a finding there is absent from a re-scan because nothing could be matched, not
 * because it was fixed.
 */
export const PLAN_NAMES_UNPLACED_CHECK = "plan-names-unplaced";

/**
 * The {@link PLAN_NAMES_UNPLACED_CHECK} gap as a surface that counts findings without naming them
 * says it (a public repository's checks and log): the gap's own reason lists the resources whose
 * planned names break a rule, which are findings.
 */
export const PLAN_NAMES_UNPLACED_COUNTED =
  "the supplied plan gives resources a name that breaks a naming rule, but they could not be " +
  "placed in source, so nothing was reported or cleared for them";

const BLIND_CHECKS: ReadonlySet<string> = new Set([READ_ERRORS_CHECK, PLAN_NAMES_UNPLACED_CHECK]);

function readErrors(o: ScannerOutcome, countsOnly = false): string[] {
  return (o.partial ?? [])
    .filter((g) => BLIND_CHECKS.has(g.check))
    .map((g) =>
      countsOnly && g.check === PLAN_NAMES_UNPLACED_CHECK ? PLAN_NAMES_UNPLACED_COUNTED : g.reason,
    );
}

/**
 * What a scan did not look at. A scanner that did not run found nothing because
 * it never looked, and a count of zero from it is "not checked", never "clean".
 *
 * An empty list means every scanner the run enabled ran and (for validate)
 * parsed. A scanner the run turned off (`tools_enabled`, a licence gate) is a
 * configuration choice and is not a gap; one that was on but could not run (a
 * missing binary, a timeout, output that failed its shape check) is.
 *
 * With `countsOnly` a gap whose reason names findings says it without naming them.
 */
export function coverageGaps(
  outcomes: readonly ScannerOutcome[],
  initFailures: readonly { root: string; error: string }[] = [],
  { countsOnly = false }: { countsOnly?: boolean } = {},
): string[] {
  const gaps: string[] = [];
  for (const o of outcomes) {
    if (!o.ran) {
      if (o.disabled) continue;
      gaps.push(`${o.source} did not run${o.skipped_reason ? `: ${o.skipped_reason}` : ""}`);
    } else {
      if ((o.unvalidated ?? 0) > 0) {
        gaps.push(`${o.source} could not validate ${o.unvalidated} root module(s)`);
      }
      for (const reason of readErrors(o, countsOnly)) gaps.push(`${o.source} ${reason}`);
    }
  }
  for (const f of initFailures) {
    gaps.push(`terraform init failed in ${f.root}, so its validate result is shallow: ${f.error}`);
  }
  return gaps;
}

/** The scanners that actually ran, as a stable comparable key. */
export function ranSet(outcomes: readonly ScannerOutcome[]): string {
  return outcomes
    .filter((o) => o.ran)
    .map((o) => o.source)
    .sort()
    .join(",");
}

/**
 * Sources a re-scan could not vouch for, with why: a scanner that did not run,
 * or `terraform-validate` when a root could not be validated or its init failed.
 * A finding from one of these is absent from the re-scan because nothing looked,
 * not because it was fixed.
 */
export function unverifiableSources(
  outcomes: readonly ScannerOutcome[],
  initFailures: readonly { root: string; error: string }[] = [],
): Map<string, string> {
  const out = new Map<string, string>();
  for (const o of outcomes) {
    if (!o.ran) out.set(o.source, o.skipped_reason ?? "did not run");
    else if ((o.unvalidated ?? 0) > 0) {
      out.set(o.source, `${o.unvalidated} root module(s) could not be validated`);
    } else if (readErrors(o).length > 0) {
      out.set(o.source, readErrors(o).join("; "));
    }
  }
  if (initFailures.length > 0 && !out.has("terraform-validate")) {
    out.set(
      "terraform-validate",
      `terraform init failed in ${initFailures.map((f) => f.root).join(", ")}`,
    );
  }
  return out;
}
