import { type } from "arktype";
import { writerOf } from "#app/host/writer";
import { resolveBaseBranch } from "#app/mcp/baseBranch";
import type { GitHubWriteToolContext } from "#app/mcp/capabilityContext";
import { withDraftNotice } from "#app/mcp/draftNotice";
import { gitShowManyOrNull } from "#app/mcp/gitShow";
import {
  assertChangeValidatedAndProven,
  assertHeadPushedThisRun,
  assertNoFormattingChurn,
  assertNotAlreadyProposed,
  assertRefactorEquivalence,
  assertRemediationVerified,
  assertUnderOpenPrCaps,
  assertUnderPrCap,
  changedFilesSinceRunStart,
  enforceRequiredPrLabels,
  planDeferred,
  REFACTOR_MODE,
  REMEDIATE_AND_REFACTOR_MODE,
  recordRemediationPrOpened,
  runMode,
  runStartSha,
} from "#app/mcp/guardrails";
import { assertNoNewGatingFinding } from "#app/mcp/guardrails/newFindings";
import { requiredPrLabels } from "#app/mcp/guardrails/requiredLabels";
import { remediationGroupFor } from "#app/mcp/guardrails/terraformGates";
import { withNeedsHumanBanner } from "#app/mcp/needsHumanBanner";
import { defangRemoteImages } from "#app/mcp/remoteImages";
import { assertTargetInScope, recordCreatedTarget } from "#app/mcp/scope";
import { execute, tool } from "#app/mcp/shared";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { assertWritableMode } from "#app/mcp/writableMode";
import { parseModuleBlocks } from "#app/scan/index";
import { log } from "#app/utils/cli";
import { serialized } from "#app/utils/concurrency";
import { fixDoubleEscapedString } from "#app/utils/fixDoubleEscapedString";
import { gitExec } from "#app/utils/gitExec";
import { buildArkwardenFooter, stripExistingFooter } from "#app/utils/github/buildArkwardenFooter";
import {
  readConcernMarker,
  stripConcernMarkers,
  withConcernMarker,
} from "#app/utils/github/concernMarker";
import { patchWorkflowRunFields } from "#app/utils/github/patchWorkflowRunFields";
import { IMPORT_HANDOFF_LABEL, withImportPrLink } from "#app/utils/importHandoff";
import { redactSecrets } from "#app/utils/redact";

const PullRequest = type({
  title: type.string.describe("the title of the pull request"),
  body: type.string.describe("the body content of the pull request"),
  "base?": type.string.describe(
    "the base branch to merge into (e.g. 'main'). When the workflow pins `base_branch` only that branch is accepted. Omit to use the run's resolved base branch: the `base_branch` input, else the branch the run started on, else the repository's default branch (main, or master).",
  ),
  "draft?": type.boolean.describe(
    "if true, create the pull request as a draft. use when the user explicitly asks for a draft PR.",
  ),
});

/**
 * Append the extraction detector's `selection_reason` for each adopted module
 * the body does not already state — pure half, so the rule is testable without
 * git. Containment is checked whitespace-collapsed: the prompt says to paste
 * the reason verbatim, and a reflowed paste must not earn a duplicate section.
 */
export function appendSelectionReasons(
  body: string,
  adoptedSources: string[],
  reasons: Record<string, string>,
): string {
  const collapse = (s: string) => s.replace(/\s+/g, " ");
  const flatBody = collapse(body);
  const missing = [
    ...new Set(
      adoptedSources
        .map((s) => reasons[s])
        .filter((r): r is string => r !== undefined && !flatBody.includes(collapse(r))),
    ),
  ];
  if (missing.length === 0) return body;
  return `${body.replace(/\s+$/, "")}\n\n### Module selection\n\n${missing.join("\n\n")}\n`;
}

/**
 * The scope promises the module-selection reason is "stated in the PR", and the
 * detector generates that reason precisely so nobody has to trust a sentence
 * the agent composed — but pasting it into the body was itself only a prompt
 * instruction, the one unenforced inch. So the PR tools close it: when a
 * refactor-mode PR's diff adopts a module the detector ranked, and the body
 * does not carry its recorded reason, the reason is appended. Best-effort by
 * design — no recorded reasons, no baseline, or a git hiccup leaves the body
 * exactly as the agent wrote it.
 */
function withSelectionReasons(ctx: GitHubWriteToolContext, body: string): string {
  const mode = runMode(ctx);
  if (mode !== REFACTOR_MODE && mode !== REMEDIATE_AND_REFACTOR_MODE) return body;
  const reasons = scanSessionOf(ctx.toolState).extractionSelectionReasons;
  if (!reasons) return body;
  const base = runStartSha(ctx);
  if (!base) return body;
  const adopted: string[] = [];
  try {
    const files = changedFilesSinceRunStart(ctx).filter(
      (file) => file.endsWith(".tf") || file.endsWith(".tofu"),
    );
    // HEAD, not the working tree: the PR presents what was pushed.
    const atHead = gitShowManyOrNull("HEAD", files);
    const atBase = gitShowManyOrNull(base, files);
    for (const file of files) {
      const now = atHead.get(file) ?? null;
      if (now === null) continue;
      const before = atBase.get(file) ?? "";
      const had = new Set(parseModuleBlocks(before).map((b) => b.source));
      for (const block of parseModuleBlocks(now)) {
        if (!had.has(block.source)) adopted.push(block.source);
      }
    }
  } catch {
    return body; // a failed diff must not fail the PR — the gate is best-effort.
  }
  return appendSelectionReasons(body, adopted, reasons);
}

/** The concern ids of the remediation group (or batch) this run's scans recorded for `branch`,
 *  or undefined when no scan of the run tied a group to it. */
function concernIdsForBranch(ctx: GitHubWriteToolContext, branch: string): string[] | undefined {
  const session = scanSessionOf(ctx.toolState);
  return remediationGroupFor(session, branch, runMode(ctx) === REMEDIATE_AND_REFACTOR_MODE)
    ?.concern_ids;
}

/** The concern ids an updated body carries: those of the PR's group when this run's scans know
 *  its branch, else the ones the PR's body already carries, so an edit never drops the link. */
async function concernIdsForUpdate(
  ctx: GitHubWriteToolContext,
  pullNumber: number,
): Promise<string[]> {
  const created = ctx.toolState.createdPullRequestHeads?.get(pullNumber);
  const fromRun = created ? concernIdsForBranch(ctx, created.headRef) : undefined;
  if (fromRun) return fromRun;
  const { data: pr } = await ctx.octokit.rest.pulls.get({
    owner: ctx.repo.owner,
    repo: ctx.repo.name,
    pull_number: pullNumber,
  });
  const head = pr.head?.ref;
  return (head ? concernIdsForBranch(ctx, head) : undefined) ?? readConcernMarker(pr.body ?? "");
}

function buildPrBodyWithFooter(
  ctx: GitHubWriteToolContext,
  body: string,
  concernIds: readonly string[],
): string {
  const footer = buildArkwardenFooter({
    triggeredBy: true,
    model: ctx.toolState.model,
    fallbackFrom: ctx.toolState.modelFallback?.from,
    language: ctx.payload.language,
  });

  // the concern marker is the engine's, never the model's: any copy in its body goes
  // images are defanged after the strip, which can join the pieces of one
  const bodyWithoutFooter = stripExistingFooter(
    defangRemoteImages(stripConcernMarkers(fixDoubleEscapedString(body))),
  );
  // LLM02: scrub any secret the agent echoed from a hostile repo before it lands in
  // a durable, public artifact. redactSecrets is idempotent + a no-op on clean text.
  // a stacked PR names the import PR it sits on, whatever the body says
  const stacked = ctx.payload.importHandoff
    ? withImportPrLink(bodyWithoutFooter, ctx.payload.importHandoff)
    : bodyWithoutFooter;
  const bannered = withNeedsHumanBanner(withSelectionReasons(ctx, stacked), requiredPrLabels(ctx));
  // appended after redaction: it holds only hex concern ids
  return withConcernMarker(redactSecrets(`${bannered}${footer}`), concernIds);
}

const UpdatePullRequestBody = type({
  pull_number: type.number.describe("the pull request number to update"),
  body: type.string.describe("the new body content for the pull request"),
});

export function UpdatePullRequestBodyTool(ctx: GitHubWriteToolContext) {
  return tool({
    mutates: true,
    reach: "github",
    name: "update_pull_request_body",
    description: "Update the body/description of an existing pull request",
    parameters: UpdatePullRequestBody,
    execute: execute(async (params) => {
      assertTargetInScope(ctx, params.pull_number, "update the body of");
      const bodyWithFooter = buildPrBodyWithFooter(
        ctx,
        params.body,
        await concernIdsForUpdate(ctx, params.pull_number),
      );

      const result = await writerOf(ctx).updatePullRequest(params.pull_number, {
        body: bodyWithFooter,
      });
      log.info(`» updated pull request #${result.number}`);

      ctx.toolState.wasUpdated = true;

      return {
        success: true,
        number: result.number,
        url: result.url,
      };
    }),
  });
}

export function CreatePullRequestTool(ctx: GitHubWriteToolContext) {
  return tool({
    mutates: true,
    reach: "github",
    name: "create_pull_request",
    description: "Create a pull request from the current branch",
    parameters: PullRequest,
    execute: execute((params) =>
      // the PR cap and the duplicate checks await GitHub before the PR is
      // recorded, so two parallel calls would both pass them. One at a time.
      serialized(ctx.toolState, "create-pull-request", async () => {
        // permission gate: opening a PR is a repo write. `push: disabled` means the
        // repository is configured for read-only access, so block it here the same
        // way push_branch/create_issue do — an injected or read-only-intended agent
        // must not be able to open PRs.
        if (ctx.payload.push === "disabled") {
          throw new Error(
            "Creating a pull request is disabled. This repository is configured for read-only access (push: disabled).",
          );
        }
        assertWritableMode(ctx, "create_pull_request");

        // Remediate-mode guardrail: stop at the configured max_prs. No-op otherwise.
        assertUnderPrCap(ctx);
        // Cross-run flood guards: cap simultaneously-open and per-hour remediation
        // PRs (queries GitHub). Complements the per-run max_prs cap above. No-op
        // outside guarded mode or when both limits are disabled.
        await assertUnderOpenPrCaps(ctx);

        const currentBranch = gitExec(["rev-parse", "--abbrev-ref", "HEAD"], {
          log: false,
        });
        // the PR presents what this run pushed, or nothing
        assertHeadPushedThisRun(
          ctx,
          currentBranch,
          gitExec(["rev-parse", "HEAD"], { log: false }).trim(),
        );
        // the equivalence proof is a claim about the tree it compared: the PR presents the
        // pushed tree, so a proof the tree has since outgrown must not stand behind it.
        // Same gate the push ran, so an edit made after the push is caught here.
        assertRefactorEquivalence(ctx);
        // likewise the ✗→✓ re-scan: the PR must not present a fix the scanners did not clear on it
        assertRemediationVerified(ctx, () => currentBranch);
        // and validate (plus the proof) for the modes with no re-scan, on the tree the PR presents
        assertChangeValidatedAndProven(ctx);
        await assertNoNewGatingFinding(ctx);
        assertNoFormattingChurn(ctx, () => currentBranch);
        // an Import hand-off stacks on the import branch, whatever base the model asks for, and
        // only while that branch is where the run started: the equivalence proof covers that tree.
        const handoff = ctx.payload.importHandoff;
        if (handoff && params.base !== undefined && params.base !== handoff.branch) {
          throw new Error(
            `An ${IMPORT_HANDOFF_LABEL} opens its pull request against ${handoff.branch} only, not ${params.base}.`,
          );
        }
        // the operator's `base_branch` is a pin, not a default: a base the model names (its own
        // choice, or text it was steered by) must not move the PR off it. The hand-off rule above
        // is the same rule for the hand-off's own base.
        const pinned = ctx.payload.baseBranch?.trim() || undefined;
        if (!handoff && pinned && params.base !== undefined && params.base !== pinned) {
          throw new Error(
            `PR blocked (base branch pin): this workflow pins the base branch to '${pinned}' (\`base_branch\`), so the pull request cannot target '${params.base}'. Omit \`base\` to open it against '${pinned}'.`,
          );
        }
        const base = handoff ? handoff.branch : (params.base ?? resolveBaseBranch(ctx));
        if (handoff) {
          const { data: importPr } = await ctx.octokit.rest.pulls.get({
            owner: ctx.repo.owner,
            repo: ctx.repo.name,
            pull_number: handoff.pr,
          });
          const started = runStartSha(ctx);
          if (importPr.state !== "open" || !started || importPr.head.sha !== started) {
            throw new Error(
              `#${handoff.pr} changed since this run started (now ${importPr.state} at ${importPr.head.sha.slice(0, 7)}), so the equivalence proof no longer covers it. Re-run the workflow.`,
            );
          }
        }
        log.debug(`Current branch: ${currentBranch}; PR base: ${base}`);
        // one change, one PR: not another over files an open one already changes
        await assertNotAlreadyProposed(ctx, {
          branch: currentBranch,
          base,
          changed: changedFilesSinceRunStart(ctx),
        });

        // a change whose plan was not taken here (the agent job holds no cloud credential) opens
        // as a draft, whatever the model asked for: the verdict job takes it out of draft
        const planWasDeferred = planDeferred(ctx);
        const draft = params.draft === true || planWasDeferred;
        // the body says why it is a draft and what makes it ready, when the engine forced the draft
        const bodyWithFooter = buildPrBodyWithFooter(
          ctx,
          planWasDeferred ? withDraftNotice(params.body) : params.body,
          concernIdsForBranch(ctx, currentBranch.trim()) ?? [],
        );

        const writer = writerOf(ctx);
        // a host that takes labels with the create call gets them there; enforceRequiredPrLabels
        // below still verifies them (adding one that is already on changes nothing)
        const requiredLabels = writer.capabilities.prLabelsOnCreate ? requiredPrLabels(ctx) : [];
        const result = await writer.createPullRequest({
          // title bypasses buildPrBodyWithFooter, so redact it on its own (LLM02).
          title: redactSecrets(params.title),
          body: bodyWithFooter,
          head: currentBranch,
          base,
          draft,
          labels: requiredLabels,
        });
        log.info(`» created pull request #${result.number} (id ${result.id})`);

        // record so the agent may update THIS PR's body / comment on it later even
        // though its number differs from the run's triggering issue_number.
        recordCreatedTarget(ctx, result.number);
        ctx.toolState.createdPullRequests ??= new Set();
        ctx.toolState.createdPullRequests.add(result.number);
        ctx.toolState.createdPullRequestHeads ??= new Map();
        ctx.toolState.createdPullRequestHeads.set(result.number, {
          headRef: result.head,
          headSha: result.headSha,
          nodeId: result.nodeId,
        });

        // the labels the run's own evidence requires (needs-human, proposed-unproven) are put on
        // by the engine, not left to the model; a PR that cannot carry them is closed again
        await enforceRequiredPrLabels(ctx, result.number);

        // best-effort: request review from the user who triggered the workflow
        // (the triggerer is a login; a host that wants identity ids is skipped, not guessed at)
        const reviewer = ctx.payload.triggerer;
        if (reviewer && writer.capabilities.reviewersByLogin) {
          try {
            log.debug(`requesting review from ${reviewer} on PR #${result.number}`);
            await writer.requestReviewers(result.number, [reviewer]);
          } catch {
            log.info(`failed to request review from ${reviewer} on PR #${result.number}`);
          }
        }

        if (result.nodeId !== undefined) {
          await patchWorkflowRunFields(ctx, {
            prNodeId: result.nodeId,
          });
        }

        // count this toward the per-run remediation PR cap (Remediate mode only).
        recordRemediationPrOpened(ctx);

        return {
          success: true,
          pullRequestId: result.id,
          number: result.number,
          url: result.url,
          title: result.title,
          head: result.head,
          base: result.base,
          draft,
        };
      }),
    ),
  });
}
