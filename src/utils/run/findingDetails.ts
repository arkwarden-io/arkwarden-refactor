/**
 * The `details` input on the Action's side: what a run shows of its findings to the people who
 * can read the repository's checks, given its visibility. The rule itself is
 * `showsFindingDetails` (`#app/host/visibility`), which `arkwarden assess --report-to` applies too.
 *
 * Under `details: auto` (the default), on a public repository (or one whose visibility the event
 * does not state), the findings a base comparison shows the pull request introduced are named in
 * the annotations, the scan delta in the job summary and the review, and everything else (the
 * backlog, suppressions and skips, waivers, the Assess report, the dashboard and the engine's log)
 * is counted. `details: counts` counts them all whatever the visibility, the introduced ones too,
 * and `details: full` names them all whatever the visibility. The `findings-*` outputs, the gate,
 * the SARIF file and the Cloud report are the same either way.
 *
 * The decision is made once, at the start of the run, and held on the tool state
 * (`ToolState.findingDetails`): a tool state that never had it decided names no finding.
 */
import { readFileSync } from "node:fs";
import * as core from "@actions/core";
import { PRODUCT_NAME } from "#app/brand";
import {
  type Concern,
  countsOnlyNote,
  type FindingDetails,
  type FindingDisclosure,
  findingDisclosure,
  parseVisibility,
  type RepositoryVisibility,
  type ScanContext,
} from "#app/scan/index";
import type { ToolState } from "#app/toolState";
import { buildFindingAnnotations } from "#app/utils/github/annotations";
import { redactSecrets } from "#app/utils/redact";
import { setTranscriptNamed } from "#app/utils/transcriptDetail";

/** The note a counts-only surface of the Action carries. */
export const COUNTS_ONLY_NOTE = countsOnlyNote("input");

/**
 * The visibility a repository object states (an event's `repository`, or the REST answer for
 * the repository): its `visibility`, else its `private` flag. `undefined` when it states neither.
 */
function visibilityOfRepository(repository: unknown): RepositoryVisibility | undefined {
  if (typeof repository !== "object" || repository === null) return undefined;
  const { visibility, private: isPrivate } = repository as {
    visibility?: unknown;
    private?: unknown;
  };
  const stated = parseVisibility(visibility);
  if (stated) return stated;
  if (isPrivate === true) return "private";
  if (isPrivate === false) return "public";
  return undefined;
}

/** The visibility an event payload states for its repository, `undefined` when it does not. */
export function visibilityFromEvent(raw: unknown): RepositoryVisibility | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  return visibilityOfRepository((raw as { repository?: unknown }).repository);
}

/**
 * The repository's visibility: from the event payload, else from the repository as the run
 * already read it with the job token at its start, else unknown. Never throws: a visibility
 * nobody could learn is unknown, which counts as public.
 */
export function resolveRepositoryVisibility(input: {
  eventPath: string | undefined;
  repository: unknown;
  readFile?: (path: string) => string;
}): RepositoryVisibility | undefined {
  if (input.eventPath) {
    try {
      const read = input.readFile ?? ((path: string) => readFileSync(path, "utf-8"));
      const stated = visibilityFromEvent(JSON.parse(read(input.eventPath)));
      if (stated) return stated;
    } catch {
      // an unreadable event: the repository decides
    }
  }
  return visibilityOfRepository(input.repository);
}

/**
 * Decide, once per run, which findings the run's human-readable surfaces may name, and whether
 * its log may carry the agent's text and tool calls (`transcriptDetail`).
 */
export function decideFindingDetails(
  toolState: ToolState,
  visibility: RepositoryVisibility | undefined,
  details: FindingDetails,
): FindingDisclosure {
  const disclosure = findingDisclosure(visibility, details);
  toolState.findingDetails = disclosure;
  // the agent's text and its tool calls can name any finding, the backlog included
  setTranscriptNamed(disclosure === "all");
  return disclosure;
}

/** What this run may name; a tool state that never decided names nothing. */
export function disclosureOf(toolState: Pick<ToolState, "findingDetails">): FindingDisclosure {
  return toolState.findingDetails ?? "none";
}

/**
 * Whether this run's surfaces may name every finding, the backlog included: the annotations of a
 * run with no base comparison, the job summary, the log, the Assess report and the dashboard.
 */
export function findingDetailsShown(toolState: Pick<ToolState, "findingDetails">): boolean {
  return disclosureOf(toolState) === "all";
}

/**
 * Whether this run may name the findings a base comparison shows the change introduced: in the
 * annotations of a compared run, the scan delta table and the review.
 */
export function introducedDetailsShown(toolState: Pick<ToolState, "findingDetails">): boolean {
  return disclosureOf(toolState) !== "none";
}

/**
 * The context a tool hands the read-only scan pipeline (`runAssessmentPipeline`): the run's
 * workspace and settings, and whether the pipeline's log may name findings.
 */
export function scanContextOf(
  ctx: ScanContext & { toolState: Pick<ToolState, "findingDetails"> },
): ScanContext {
  return {
    payload: ctx.payload,
    tmpdir: ctx.tmpdir,
    countsOnly: !findingDetailsShown(ctx.toolState),
  };
}

/**
 * The findings' annotations: one per finding with its file and line when they may be named;
 * otherwise one annotation that counts them, an error when any fails the gate. Nothing when
 * there is nothing to report. `introduced`: the judged findings are the ones a base comparison
 * shows the change introduced, which `details: auto` names on a public repository too.
 */
export function emitFindingAnnotations(
  toolState: Pick<ToolState, "findingDetails">,
  judged: Concern[],
  gatingIds: ReadonlySet<string>,
  introduced = false,
): void {
  if (introduced ? introducedDetailsShown(toolState) : findingDetailsShown(toolState)) {
    for (const a of buildFindingAnnotations(judged, gatingIds)) {
      const props = { title: a.title, file: a.file, startLine: a.startLine };
      if (a.level === "error") core.error(a.message, props);
      else core.warning(a.message, props);
    }
    return;
  }
  if (judged.length === 0) return;
  const gating = judged.filter((c) => gatingIds.has(c.id)).length;
  const message =
    `${count(judged.length, "finding")}` +
    (gating > 0 ? `, ${gating} of them failing the gate` : "") +
    `. ${COUNTS_ONLY_NOTE}`;
  const props = { title: `${PRODUCT_NAME} findings` };
  if (gating > 0) core.error(message, props);
  else core.warning(message, props);
}

/** A policy violation as the policy gate records it. */
interface PolicyViolationLike {
  rule_id: string;
  message: string;
  resource: string;
  reason: string;
  file?: string | null | undefined;
  line?: number | null | undefined;
}

/**
 * The policy gate's annotations: one per located violation when details are shown, otherwise
 * one error that counts the violations.
 */
export function emitPolicyAnnotations(
  toolState: Pick<ToolState, "findingDetails">,
  violations: readonly PolicyViolationLike[],
): void {
  if (findingDetailsShown(toolState)) {
    for (const v of violations) {
      if (!v.file) continue;
      core.error(redactSecrets(`${v.message} (${v.resource}: ${v.reason})`), {
        title: `policy ${v.rule_id}`,
        file: v.file,
        ...(v.line ? { startLine: v.line } : {}),
      });
    }
    return;
  }
  if (violations.length === 0) return;
  core.error(`${count(violations.length, "policy violation")}. ${COUNTS_ONLY_NOTE}`, {
    title: `${PRODUCT_NAME} policy`,
  });
}

const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;
