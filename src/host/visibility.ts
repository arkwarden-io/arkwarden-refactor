// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Who may read what a run writes about its findings, given the repository's visibility.
 *
 * On a public repository anyone can read a check's annotations, a run's job summary and log,
 * and the comments on a pull or merge request. A finding's title, rule, file and resource are a
 * map of where the repository is weak, so `details` (`--details` on the command line) decides
 * what these surfaces say:
 *
 * - `auto` (the default): on a public repository, or one whose visibility the host does not
 *   state, the findings a base comparison shows the change introduced are named and everything
 *   else is counted; a private or internal one gets the full detail.
 * - `counts`: counts only, whatever the visibility, the introduced findings too.
 * - `full`: the full detail, whatever the visibility.
 *
 * Machine outputs (the `findings-*` outputs, the gate verdict, the SARIF file) and the Cloud
 * report never change with it: only text a person reads is reduced.
 */

export type RepositoryVisibility = "public" | "private" | "internal";

/** The values of the `details` input and the `--details` flag. */
export const FINDING_DETAILS = ["auto", "counts", "full"] as const;
export type FindingDetails = (typeof FINDING_DETAILS)[number];

/**
 * What the human-readable surfaces may name:
 *
 * - `all`: every finding (`full`, or `auto` on a private or internal repository).
 * - `introduced`: only the findings a base comparison shows the change introduced, which its
 *   diff already shows and its author needs to fix it; the backlog, the suppressions and skips
 *   and the waivers are counted (`auto` on a public repository, or one nobody stated).
 * - `none`: every finding is counted, the introduced ones too (`counts`).
 */
export type FindingDisclosure = "all" | "introduced" | "none";

/** What a run with this `details` on a repository of this visibility may name. */
export function findingDisclosure(
  visibility: RepositoryVisibility | undefined,
  details: FindingDetails,
): FindingDisclosure {
  if (details === "full") return "all";
  if (details === "counts") return "none";
  return visibility === "private" || visibility === "internal" ? "all" : "introduced";
}

/**
 * Whether the human-readable surfaces may name every finding, the backlog included. `undefined`
 * is a visibility nobody stated, which counts as public.
 */
export function showsFindingDetails(
  visibility: RepositoryVisibility | undefined,
  details: FindingDetails,
): boolean {
  return findingDisclosure(visibility, details) === "all";
}

/** Reads a visibility word as a host spells it; anything else is unknown. */
export function parseVisibility(value: unknown): RepositoryVisibility | undefined {
  return value === "public" || value === "private" || value === "internal" ? value : undefined;
}

/**
 * The line a counts-only surface carries, saying why and how to get the detail. It names both
 * reasons a run counts (`auto` on a public or unknown repository, and `counts`), which reads true
 * whichever applied.
 */
export function countsOnlyNote(option: "input" | "flag"): string {
  const [counts, full] =
    option === "input"
      ? ["`details: counts`", "`details: full`"]
      : ["`--details counts`", "`--details full`"];
  return (
    "Findings are counted, not listed: this repository is public (or its visibility is unknown), " +
    `or ${counts} is set. Set ${full} to list them, or read the SARIF file.`
  );
}
