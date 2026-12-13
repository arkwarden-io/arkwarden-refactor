import { type Suppression, suppressConcerns } from "#app/mcp/terraform/suppressions";
import {
  type Concern,
  dedupe,
  isTerraformConcern,
  SEVERITY_RANK,
  sortConcerns,
} from "#app/mcp/terraform/types";

/**
 * The reported set: in-scope Terraform concerns ≥ threshold, sorted, with
 * suppressions annotated (not removed). Pure apart from reading the run's
 * suppression policy — no session state — so the findings gate can compute the
 * same set without touching the agent's verify baseline.
 */
export function annotateConcerns(
  rawConcerns: Concern[],
  opts: {
    cwd: string;
    minRank: number;
    inScope?: (c: Concern) => boolean;
    /** which files count as Terraform; the fix loop's `isTerraformConcern` by default. */
    isTerraform?: ((c: Concern) => boolean) | undefined;
    /** which inline directives may suppress; all of them when absent. */
    inlineAccepted?: ((directive: Suppression) => boolean) | undefined;
  },
): Concern[] {
  const inScope = opts.inScope ?? (() => true);
  return suppressConcerns(
    sortConcerns(dedupe(rawConcerns))
      .filter(opts.isTerraform ?? isTerraformConcern)
      .filter(inScope)
      .filter((c) => SEVERITY_RANK[c.severity] >= opts.minRank),
    opts.cwd,
    undefined,
    opts.inlineAccepted,
  );
}

/** The diff-scope predicate: `changed` null (full scope, or no base branch to
 *  diff against) keeps every concern. */
export function inChangedFiles(changed: Set<string> | null): (c: Concern) => boolean {
  return (c) =>
    changed === null ? true : changed.has(c.location.file.replace(/\\/g, "/").replace(/^\.\//, ""));
}
