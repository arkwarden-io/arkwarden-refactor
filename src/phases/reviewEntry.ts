import type { Octokit } from "@octokit/rest";
import { PRODUCT_NAME } from "#app/brand";
import type { LocalToolContext } from "#app/mcp/localContext";
import { deltaVerdict, renderDeltaSummary } from "#app/mcp/terraform/deltaSummary";
import { captureGateScan } from "#app/mcp/terraform/gateScanSession";
import { gateNotVerified, scanSessionOf } from "#app/mcp/terraform/scanSession";
import {
  isReviewedTerraformFile,
  type PullRequestRunContext,
  resolveToolSelection,
  run,
  type ScanScanners,
} from "#app/scan/index";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import type { ResolvedPayload } from "#app/utils/config/payload";
import { isApplyCommand } from "#app/utils/github/applyCommand";
import { ARKWARDEN_DIVIDER } from "#app/utils/github/buildArkwardenFooter";
import type { PrCommentRunContext } from "#app/utils/github/prCommentEvent";
import { getJobToken } from "#app/utils/github/token";
import { fetchReviewHistoryWithoutAgent } from "#app/utils/reviewHistory";
import { COUNTS_ONLY_NOTE, introducedDetailsShown } from "#app/utils/run/findingDetails";
import { findingsPresentationOf } from "#app/utils/run/findingsPresentation";
import type { MainResult } from "#app/utils/run/run";
import { finalizeWithoutAgent, inconclusiveGateFailure } from "#app/utils/run/runLifecycle";
import { sharedTempDirectory } from "#app/utils/setup/setup";

const DATA_FILES_NOTE =
  "No Terraform file changed, but a changed file may be read by the configuration, so it was " +
  "scanned without a model.";

/** The mode that reviews a human's Terraform pull request. */
const TERRAFORM_REVIEW_MODE = "TerraformCodeReview";

/**
 * How a pinned Terraform review of a native `pull_request` run proceeds, decided
 * before any credential is minted or any model called.
 *
 * - `skip` — a draft (the `ready_for_review` event reviews it later) or a diff
 *   with no Terraform and no scanner setting in it: nothing to review, nothing
 *   to spend. A diff with no Terraform still gets the secret scan when
 *   `tools_enabled` names betterleaks, with no model (see `scanSecretsOnly`).
 * - `scan-only` — a fork. Its token is read-only and its secrets are withheld,
 *   and its content is the least trusted the engine sees, so it gets the scan
 *   delta as annotations and a job summary and no model runs at all. Also a head
 *   commit the engine already reviewed (`reviewedIn`, a reopen): the gate is
 *   re-evaluated for the check, and the review is not written twice.
 *   Or a review that would have been served by the free hosted model on a private or
 *   Cloud-connected repository without `allow_free_model` (`withoutModel` says so): the same
 *   scan delta, and a note naming the ways to get the model review.
 *   Also a diff with no Terraform file but with files the configuration may read.
 * - `review` — scan the base and head, then run the review agent.
 * - `apply` — a comment asked for `@arkwarden apply`: commit the review's proven
 *   suggestions, with no model (see `applySuggestions.ts`).
 * - `none` — not a pinned review of a native PR run; the run proceeds as ever.
 */
export type ReviewEntry =
  | { kind: "none" }
  | { kind: "skip"; pr: PullRequestRunContext; reason: string; noTerraform?: true }
  | { kind: "scan-only"; pr: PullRequestRunContext; reviewedIn?: string; withoutModel?: string }
  | { kind: "review"; pr: PullRequestRunContext }
  | { kind: "apply"; comment: PrCommentRunContext };

/**
 * The settings files that make the scan cover every root module (`@arkwarden/scan`'s own list,
 * which it does not export). A workflow that happens to be named `trivy.yml` is not one.
 */
const SCANNER_SETTINGS =
  /^(?!\.github\/)(?:.*\/)?(?:\.checkov\.ya?ml|\.trivyignore(?:\.yaml)?|trivy\.ya?ml|\.tflint\.hcl|\.arkwarden(?:\.baseline)?\.(?:ya?ml|json)|\.terraformrc|terraform\.rc)$/;

/** Stands in for every scanner, so a gate scan runs the secret scan alone. */
const NO_SCANNERS: ScanScanners = {
  runScannersCached: async () => [],
  runScanners: async () => [],
  changedTerraformFiles: () => null,
};

/**
 * Files the PR changed, relative to the repo root; null when the base commit is
 * not in the clone, which is never read as "no Terraform".
 */
function changedPullRequestFiles(cwd: string, baseSha: string): string[] | null {
  const mergeBase = run("git", ["merge-base", baseSha, "HEAD"], cwd);
  if (mergeBase.status !== 0 || !mergeBase.stdout.trim()) return null;
  // `-z`: a non-ASCII path is printed as it is, not quoted and escaped
  // `--no-renames`: a `.tf` file renamed to something else is listed under its old name too
  const diff = run(
    "git",
    ["diff", "--no-renames", "--name-only", "-z", mergeBase.stdout.trim(), "HEAD"],
    cwd,
  );
  if (diff.status !== 0) return null;
  return diff.stdout.split("\0").filter(Boolean);
}

/** OpenTofu loads `.tofu.json`, which the scan package's list of reviewed files does not name. */
const isReviewedChange = (path: string) =>
  isReviewedTerraformFile(path) || path.toLowerCase().endsWith(".tofu.json");

/** prose a configuration does not read unless it names it */
const DOCUMENTATION = /(?:^|\/)(?:[^/]*\.(?:md|mdx)|LICENSE|NOTICE)$/i;

const CONFIGURATION = /\.(?:tf|tofu)(?:\.json)?$/i;
const CONFIGURATION_PATHSPECS = ["*.tf", "*.tofu", "*.tf.json", "*.tofu.json"].map(
  (glob) => `:(top)${glob}`,
);

/**
 * Whether one of the files can be data the configuration reads (`file()`, `templatefile()`,
 * `yamldecode()`, a module's sources): it lies in or under a directory that holds configuration,
 * or the configuration names it. Paths are from the repository root. True when git cannot say.
 */
export function configurationMayRead(cwd: string, files: string[]): boolean {
  if (files.length === 0) return false;
  const tracked = run(
    "git",
    ["ls-files", "-z", "--full-name", "--", ...CONFIGURATION_PATHSPECS],
    cwd,
  );
  if (tracked.status !== 0) return true;
  const dirs = tracked.stdout
    .split("\0")
    .filter((path) => CONFIGURATION.test(path))
    .map((path) => path.slice(0, path.lastIndexOf("/") + 1));
  const beside = (file: string) => dirs.some((dir) => file.startsWith(dir));
  if (files.some((file) => !DOCUMENTATION.test(file) && beside(file))) return true;
  const names = files.flatMap((file) => ["-e", file.slice(file.lastIndexOf("/") + 1)]);
  const named = run("git", ["grep", "-q", "-F", ...names, "--", ...CONFIGURATION_PATHSPECS], cwd);
  // 1 is no match; anything but that is a yes, or git failing to say
  return named.status !== 1;
}

export function classifyReviewEntry(
  payload: Pick<ResolvedPayload, "mode" | "pullRequest" | "prComment" | "cwd">,
  changedFiles: (cwd: string, baseSha: string) => string[] | null = changedPullRequestFiles,
  mayRead: (cwd: string, files: string[]) => boolean = configurationMayRead,
): ReviewEntry {
  if (payload.mode !== TERRAFORM_REVIEW_MODE) return { kind: "none" };
  if (payload.prComment && isApplyCommand(payload.prComment.body)) {
    return { kind: "apply", comment: payload.prComment };
  }
  const pr = payload.pullRequest;
  if (!pr) return { kind: "none" };
  if (pr.draft) {
    return {
      kind: "skip",
      pr,
      reason: "the pull request is a draft — it is reviewed once it is marked ready for review",
    };
  }
  const cwd = payload.cwd ?? process.cwd();
  const changed = changedFiles(cwd, pr.baseSha);
  if (changed && !changed.some((f) => isReviewedChange(f) || SCANNER_SETTINGS.test(f))) {
    if (!mayRead(cwd, changed)) {
      const reason = "the pull request changes no Terraform";
      return { kind: "skip", pr, reason, noTerraform: true };
    }
    // no `pass` without a scan; a fork keeps the fork's note
    return pr.fork
      ? { kind: "scan-only", pr }
      : { kind: "scan-only", pr, withoutModel: DATA_FILES_NOTE };
  }
  if (pr.fork) return { kind: "scan-only", pr };
  return { kind: "review", pr };
}

/**
 * Finish a review run that needs no agent. A skip writes one line; a fork scans
 * its base and head and reports the delta — annotations on the introduced
 * findings, the job summary, the gate — with no credential minted and no model
 * called.
 */
export async function runReviewWithoutAgent(
  entry: Extract<ReviewEntry, { kind: "skip" | "scan-only" }>,
  input: { payload: ResolvedPayload; toolState: ToolState },
): Promise<MainResult> {
  const requiredControls = input.payload.requiredControls ?? [];
  // `noTerraform` is never set on a draft, so a draft stays unscanned until it is marked ready
  if (
    entry.kind === "skip" &&
    entry.noTerraform &&
    resolveToolSelection(input.payload).enabled("betterleaks")
  ) {
    return await scanSecretsOnly(entry.pr, input);
  }
  if (entry.kind === "skip") {
    log.info(`» ${TERRAFORM_REVIEW_MODE}: skipped — ${entry.reason}`);
    await finalizeWithoutAgent({
      toolState: input.toolState,
      requiredControls,
      summary: `## ${PRODUCT_NAME} Terraform review\n\nNot reviewed: ${entry.reason}.`,
      noTerraformChanged: entry.noTerraform === true,
      presentation: findingsPresentationOf(input.payload, input.toolState),
    });
    return { success: true };
  }

  log.info(
    entry.reviewedIn
      ? `» ${TERRAFORM_REVIEW_MODE}: head already reviewed in ${entry.reviewedIn} — re-evaluating the gate only`
      : entry.withoutModel
        ? `» ${TERRAFORM_REVIEW_MODE}: no model runs — scanning only`
        : `» ${TERRAFORM_REVIEW_MODE}: fork pull request — scanning only, no model runs`,
  );
  const unfetched = await fetchHistory(entry.pr, input);
  await captureGateScan(localContext(input), undefined, entry.pr);
  const session = scanSessionOf(input.toolState);
  const why = entry.reviewedIn
    ? `This commit was already reviewed (${entry.reviewedIn}), so the review is not repeated: the gate is re-evaluated below.`
    : entry.withoutModel
      ? entry.withoutModel
      : "This pull request comes from a fork, so no model ran: the scanners' findings are all it gets. " +
        "`terraform init`, `validate` and `plan` were **not run**: they execute provider plugins from the " +
        "pull request's code, so only the static scanners read it. That is neither a pass nor a failure.";
  const note = [why, unfetched].filter(Boolean).join(" ");
  const summary = session.gateDelta
    ? renderDeltaSummary({
        delta: session.gateDelta,
        verdict: deltaVerdict(session.gateDelta, requiredControls),
        notVerified: gateNotVerified(session),
        heading: `${PRODUCT_NAME} Terraform review (scan only)`,
        note,
        // the delta names only what the pull request introduced (`details`)
        ...(introducedDetailsShown(input.toolState) ? {} : { countsOnly: COUNTS_ONLY_NOTE }),
      })
    : [
        `## ${PRODUCT_NAME} Terraform review (scan only)`,
        "",
        `> ${note}`,
        "",
        session.gateConcerns
          ? "The base could not be scanned, so every finding in the changed tree is judged as new. " +
            "`fetch-depth: 0` on actions/checkout restores the comparison."
          : "No Terraform was scanned.",
      ].join("\n");
  return await finishScan(summary, input);
}

/**
 * The base-to-head history, fetched with the workflow's token when the checkout is too shallow for
 * the scan. Returns what to tell the reader when it could not be.
 */
async function fetchHistory(
  pr: PullRequestRunContext,
  input: { payload: ResolvedPayload },
): Promise<string | undefined> {
  return await fetchReviewHistoryWithoutAgent({
    cwd: input.payload.cwd ?? process.cwd(),
    baseSha: pr.baseSha,
    headSha: pr.headSha,
    range: resolveToolSelection(input.payload).enabled("betterleaks"),
    token: getJobToken,
    tmpdir: sharedTempDirectory(),
  });
}

function localContext(input: { payload: ResolvedPayload; toolState: ToolState }): LocalToolContext {
  return {
    payload: input.payload,
    toolState: input.toolState,
    tmpdir: sharedTempDirectory(),
  } as LocalToolContext;
}

/**
 * A pull request with no Terraform can still add a secret, in any file. The
 * gate scan runs with every other scanner stubbed out: no Terraform tool and no
 * model, and a secret is judged and reported as on a Terraform pull request.
 */
async function scanSecretsOnly(
  pr: PullRequestRunContext,
  input: { payload: ResolvedPayload; toolState: ToolState },
): Promise<MainResult> {
  log.info(
    `» ${TERRAFORM_REVIEW_MODE}: the pull request changes no Terraform — scanning for secrets only, no model runs`,
  );
  const unfetched = await fetchHistory(pr, input);
  await captureGateScan(localContext(input), NO_SCANNERS, pr);
  const session = scanSessionOf(input.toolState);
  // the scan records nothing for a directory with no Terraform: that is not a pass
  if (!session.gateConcerns && !session.gateInconclusive) {
    session.gateInconclusive = [
      "betterleaks did not run: the scanned directory holds no Terraform configuration",
    ];
  }
  const heading = `${PRODUCT_NAME} Terraform review (secret scan only)`;
  const note = [
    "This pull request changes no Terraform, so only the secret scan ran and no model ran.",
    unfetched && `Secrets were not scanned. ${unfetched}`,
  ]
    .filter(Boolean)
    .join(" ");
  const summary = session.gateDelta
    ? renderDeltaSummary({
        delta: session.gateDelta,
        verdict: deltaVerdict(session.gateDelta, input.payload.requiredControls ?? []),
        notVerified: gateNotVerified(session),
        heading,
        note,
        ...(introducedDetailsShown(input.toolState) ? {} : { countsOnly: COUNTS_ONLY_NOTE }),
      })
    : [
        `## ${heading}`,
        "",
        `> ${note}`,
        "",
        "Secrets were not scanned, so the gate is Not verified. The job log says why.",
      ].join("\n");
  return await finishScan(summary, input);
}

/** The summary and gate outputs of a scan that ran with no model. */
async function finishScan(
  summary: string,
  input: { payload: ResolvedPayload; toolState: ToolState },
): Promise<MainResult> {
  await finalizeWithoutAgent({
    toolState: input.toolState,
    requiredControls: input.payload.requiredControls ?? [],
    summary,
    presentation: findingsPresentationOf(input.payload, input.toolState),
  });
  const blocked = inconclusiveGateFailure(input.toolState, input.payload.blockOnInconclusive);
  if (blocked) return { success: false, error: blocked };
  return { success: true };
}

/**
 * The URL of a review the engine already wrote on this exact head commit, if
 * any — a reopened PR, or a re-run. Decided here rather than by the model: a
 * reply the engine posts in a thread is recorded by GitHub as an empty review
 * on the head too, and it must not pass for one, or a push that fixed a
 * finding would never be reviewed.
 */
export async function findReviewOfHead(input: {
  octokit: Octokit;
  owner: string;
  name: string;
  pr: Pick<PullRequestRunContext, "number" | "headSha">;
}): Promise<string | undefined> {
  const reviews = await input.octokit.paginate(input.octokit.rest.pulls.listReviews, {
    owner: input.owner,
    repo: input.name,
    pull_number: input.pr.number,
    per_page: 100,
  });
  const own = reviews.find(
    (r) =>
      r.commit_id === input.pr.headSha &&
      r.user?.type === "Bot" &&
      (r.body ?? "").includes(ARKWARDEN_DIVIDER),
  );
  return own?.html_url;
}
