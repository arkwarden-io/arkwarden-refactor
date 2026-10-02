import { $ } from "@infraweaver-io/sandbox/shell";
import { type } from "arktype";
import type { GitHubWriteToolContext } from "#app/mcp/capabilityContext";
import { assertWritableMode } from "#app/mcp/git";
import {
  assertUnderOpenPrCaps,
  assertUnderPrCap,
  changedFilesSinceRunStart,
  REFACTOR_MODE,
  REMEDIATE_AND_REFACTOR_MODE,
  recordRemediationPrOpened,
  runStartSha,
} from "#app/mcp/guardrails";
import { parseModuleBlocks } from "#app/mcp/modules";
import { assertTargetInScope, recordCreatedTarget } from "#app/mcp/scope";
import { execute, tool } from "#app/mcp/shared";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import type { RunContextData } from "#app/utils/cloud/runContextData";
import type { ResolvedPayload } from "#app/utils/config/payload";
import { fixDoubleEscapedString } from "#app/utils/fixDoubleEscapedString";
import {
  buildInfraweaverFooter,
  stripExistingFooter,
} from "#app/utils/github/buildInfraweaverFooter";
import { patchWorkflowRunFields } from "#app/utils/github/patchWorkflowRunFields";
import { redactSecrets } from "#app/utils/redact";

/**
 * The slice `resolveBaseBranch` reads: the declared base-branch input, the
 * branch the run started on and the repository's default branch. Shared with
 * `terraform_change_summary`, which resolves the same base without needing the
 * rest of the GitHub surface.
 */
export interface BaseBranchContext {
  payload: ResolvedPayload;
  repo: RunContextData["repo"];
  toolState: Pick<ToolState, "initialHead">;
}

export const PullRequest = type({
  title: type.string.describe("the title of the pull request"),
  body: type.string.describe("the body content of the pull request"),
  "base?": type.string.describe(
    "the base branch to merge into (e.g. 'main'). Omit to use the run's resolved base branch: the `base_branch` input, else the branch the run started on, else the repository's default branch (main, or master).",
  ),
  "draft?": type.boolean.describe(
    "if true, create the pull request as a draft. use when the user explicitly asks for a draft PR.",
  ),
});

/**
 * Pure base-branch picker. Precedence: an explicit `base_branch` declaration
 * always wins; then the branch the run started on, so a run dispatched on
 * `develop` proposes into `develop`; then the repository's default branch
 * (GitHub reports it — normally `main`, sometimes `master`); otherwise prefer
 * `main`, then `master`; final fallback `main`. Split out from git/ctx so it's
 * exhaustively testable.
 */
export function pickBaseBranch(opts: {
  declared?: string | undefined;
  startBranch?: string | undefined;
  defaultBranch?: string | undefined;
  mainExists: boolean;
  masterExists: boolean;
}): string {
  if (opts.declared) return opts.declared;
  if (opts.startBranch) return opts.startBranch;
  if (opts.defaultBranch) return opts.defaultBranch;
  if (opts.mainExists) return "main";
  if (opts.masterExists) return "master";
  return "main";
}

/** true when `branch` exists as a remote-tracking or local ref. */
function branchExists(branch: string): boolean {
  for (const ref of [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`]) {
    try {
      $("git", ["rev-parse", "--verify", "--quiet", ref], { log: false });
      return true;
    } catch {
      // ref absent — try the next form
    }
  }
  return false;
}

/**
 * The branch the run started on, while HEAD is somewhere else. A run that is
 * still on its starting branch is proposing or summarising that branch itself,
 * so it cannot be the base; the run started detached (a pull request's merge
 * ref) has no branch to offer.
 */
function startBranchOf(ctx: BaseBranchContext): string | undefined {
  const head = ctx.toolState.initialHead;
  if (head?.kind !== "branch") return undefined;
  let current: string;
  try {
    current = $("git", ["rev-parse", "--abbrev-ref", "HEAD"], { log: false });
  } catch {
    return undefined;
  }
  return current === head.name ? undefined : head.name;
}

/**
 * Deterministically resolve the branch a PR targets, so the base is never left
 * to the agent's guess: the `base_branch` input, else the branch the run
 * started on, else the repository's default branch (`main`, or `master`). Git
 * is only probed for main/master in the last-resort case where none of those is
 * available (essentially never).
 */
export function resolveBaseBranch(ctx: BaseBranchContext): string {
  const declared = ctx.payload.baseBranch?.trim() || undefined;
  const startBranch = declared ? undefined : startBranchOf(ctx);
  const defaultBranch = ctx.repo.data.default_branch?.trim() || undefined;
  const needsProbe = !declared && !startBranch && !defaultBranch;
  return pickBaseBranch({
    declared,
    startBranch,
    defaultBranch,
    mainExists: needsProbe && branchExists("main"),
    masterExists: needsProbe && branchExists("master"),
  });
}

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
  const mode = ctx.toolState.selectedMode;
  if (mode !== REFACTOR_MODE && mode !== REMEDIATE_AND_REFACTOR_MODE) return body;
  const reasons = scanSessionOf(ctx.toolState).extractionSelectionReasons;
  if (!reasons) return body;
  const base = runStartSha(ctx);
  if (!base) return body;
  const adopted: string[] = [];
  try {
    for (const file of changedFilesSinceRunStart(ctx)) {
      if (!file.endsWith(".tf") && !file.endsWith(".tofu")) continue;
      // HEAD, not the working tree: the PR presents what was pushed.
      const now = $("git", ["show", `HEAD:${file}`], { log: false, onError: () => null });
      if (now === null) continue;
      const before =
        $("git", ["show", `${base}:${file}`], { log: false, onError: () => null }) ?? "";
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

function buildPrBodyWithFooter(ctx: GitHubWriteToolContext, body: string): string {
  const footer = buildInfraweaverFooter({
    triggeredBy: true,
    model: ctx.toolState.model,
    fallbackFrom: ctx.toolState.modelFallback?.from,
    language: ctx.payload.language,
  });

  const bodyWithoutFooter = stripExistingFooter(fixDoubleEscapedString(body));
  // LLM02: scrub any secret the agent echoed from a hostile repo before it lands in
  // a durable, public artifact. redactSecrets is idempotent + a no-op on clean text.
  return redactSecrets(`${withSelectionReasons(ctx, bodyWithoutFooter)}${footer}`);
}

const UpdatePullRequestBody = type({
  pull_number: type.number.describe("the pull request number to update"),
  body: type.string.describe("the new body content for the pull request"),
});

export function UpdatePullRequestBodyTool(ctx: GitHubWriteToolContext) {
  return tool({
    mutates: true,
    name: "update_pull_request_body",
    description: "Update the body/description of an existing pull request",
    parameters: UpdatePullRequestBody,
    execute: execute(async (params) => {
      assertTargetInScope(ctx, params.pull_number, "update the body of");
      const bodyWithFooter = buildPrBodyWithFooter(ctx, params.body);

      const result = await ctx.octokit.rest.pulls.update({
        owner: ctx.repo.owner,
        repo: ctx.repo.name,
        pull_number: params.pull_number,
        body: bodyWithFooter,
      });
      log.info(`» updated pull request #${result.data.number}`);

      ctx.toolState.wasUpdated = true;

      return {
        success: true,
        number: result.data.number,
        url: result.data.html_url,
      };
    }),
  });
}

export function CreatePullRequestTool(ctx: GitHubWriteToolContext) {
  return tool({
    mutates: true,
    name: "create_pull_request",
    description: "Create a pull request from the current branch",
    parameters: PullRequest,
    execute: execute(async (params) => {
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

      const currentBranch = $("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        log: false,
      });
      const base = params.base ?? resolveBaseBranch(ctx);
      log.debug(`Current branch: ${currentBranch}; PR base: ${base}`);

      const bodyWithFooter = buildPrBodyWithFooter(ctx, params.body);

      const result = await ctx.octokit.rest.pulls.create({
        owner: ctx.repo.owner,
        repo: ctx.repo.name,
        // title bypasses buildPrBodyWithFooter, so redact it on its own (LLM02).
        title: redactSecrets(params.title),
        body: bodyWithFooter,
        head: currentBranch,
        base,
        draft: params.draft ?? false,
      });
      log.info(`» created pull request #${result.data.number} (id ${result.data.id})`);

      // record so the agent may update THIS PR's body / comment on it later even
      // though its number differs from the run's triggering issue_number.
      recordCreatedTarget(ctx, result.data.number);

      // best-effort: request review from the user who triggered the workflow
      const reviewer = ctx.payload.triggerer;
      if (reviewer) {
        try {
          log.debug(`requesting review from ${reviewer} on PR #${result.data.number}`);
          await ctx.octokit.rest.pulls.requestReviewers({
            owner: ctx.repo.owner,
            repo: ctx.repo.name,
            pull_number: result.data.number,
            reviewers: [reviewer],
          });
        } catch {
          log.info(`failed to request review from ${reviewer} on PR #${result.data.number}`);
        }
      }

      if (typeof result.data.node_id === "string" && result.data.node_id.length > 0) {
        await patchWorkflowRunFields(ctx, {
          prNodeId: result.data.node_id,
        });
      }

      // count this toward the per-run remediation PR cap (Remediate mode only).
      recordRemediationPrOpened(ctx);

      return {
        success: true,
        pullRequestId: result.data.id,
        number: result.data.number,
        url: result.data.html_url,
        title: result.data.title,
        head: result.data.head.ref,
        base: result.data.base.ref,
      };
    }),
  });
}
