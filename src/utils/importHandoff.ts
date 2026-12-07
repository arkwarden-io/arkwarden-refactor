import type { Octokit } from "@octokit/rest";
import { PRODUCT_NAME } from "#app/brand";
import { gitExec } from "#app/utils/gitExec";

/**
 * The opt-in hand-off from ArkWarden Import. After Import opens a pull request of freshly
 * imported Terraform it dispatches the user's own Refactor workflow, passing the PR's head
 * branch, its number and the stage to run. This module is the whole trust boundary for those
 * three values: they are parsed strictly, the pull request they name is verified against
 * GitHub, and the checkout the run starts from is compared with it, before anything is run.
 *
 * Only the stage `tidy` exists. It means Refactor mode, stacked on the import branch: the PR
 * the run opens targets the import branch instead of the default branch. Fixes are not part of
 * the hand-off; they come from the user's own Remediate runs once the import is merged.
 */

/** the only stage a hand-off may ask for. */
const IMPORT_STAGES = ["tidy"] as const;
type ImportStage = (typeof IMPORT_STAGES)[number];

/** the validated shape of the three `import_*` inputs. */
export interface ImportHandoff {
  /** head branch of the import PR; the run's checkout and its PR's base. */
  branch: string;
  /** number of the import PR; linked from the stacked PR and where a no-op is reported. */
  pr: number;
  stage: ImportStage;
}

export interface ImportHandoffInputs {
  import_branch?: string | undefined;
  import_pr?: string | undefined;
  import_stage?: string | undefined;
}

/** how a hand-off is named in logs and errors. */
export const IMPORT_HANDOFF_LABEL = `${PRODUCT_NAME} Import hand-off`;

/** the event a hand-off may arrive on: the user's workflow is dispatched by Import. */
export const IMPORT_HANDOFF_EVENT = "workflow_dispatch";

// letters, digits and . _ - / only: nothing a shell, a refspec or a URL path would read
// differently. A leading `-` would read as an option, so the first character is stricter.
const BRANCH_CHARS = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const PR_NUMBER = /^[1-9][0-9]{0,8}$/;
const MAX_BRANCH_LENGTH = 200;

/**
 * Why `branch` is not an acceptable import branch name, or undefined when it is. Stricter than
 * `git check-ref-format` on purpose: the name reaches `git`, the REST API and a PR body.
 */
export function importBranchProblem(branch: string): string | undefined {
  if (branch.length > MAX_BRANCH_LENGTH) return `longer than ${MAX_BRANCH_LENGTH} characters`;
  if (!BRANCH_CHARS.test(branch)) {
    return "only letters, digits and . _ - / are allowed, and it must start with a letter or digit";
  }
  if (branch.startsWith("refs/")) return "give the branch name, not a full ref";
  if (branch.includes("..") || branch.includes("//") || branch.endsWith("/")) {
    return "contains an empty or `..` path component";
  }
  for (const part of branch.split("/")) {
    if (part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock")) {
      return "a path component starts or ends with `.` or ends with `.lock`";
    }
  }
  return undefined;
}

/**
 * Parse the three `import_*` inputs. None set means no hand-off (undefined). A workflow that
 * forwards `${{ inputs.* }}` passes empty strings on an ordinary dispatch, which is the same
 * thing. Any other combination is a malformed hand-off and throws: a half-formed one must not
 * quietly turn into an ordinary run that opens its PR against the default branch.
 */
export function parseImportHandoff(inputs: ImportHandoffInputs): ImportHandoff | undefined {
  const branch = inputs.import_branch?.trim() ?? "";
  const pr = inputs.import_pr?.trim() ?? "";
  const stage = inputs.import_stage?.trim() ?? "";
  if (!branch && !pr && !stage) return undefined;

  const missing = [
    ["import_branch", branch],
    ["import_pr", pr],
    ["import_stage", stage],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new Error(
      `invalid ${IMPORT_HANDOFF_LABEL}: ${missing.join(", ")} not set. import_branch, import_pr and import_stage are given together, or not at all.`,
    );
  }

  const problem = importBranchProblem(branch);
  if (problem) throw new Error(`invalid import_branch "${branch}": ${problem}.`);
  if (!PR_NUMBER.test(pr)) {
    throw new Error(`invalid import_pr "${pr}": expected a pull request number such as 42.`);
  }
  if (!(IMPORT_STAGES as readonly string[]).includes(stage)) {
    throw new Error(
      `unsupported import_stage "${stage}": the only stage is ${IMPORT_STAGES.map((s) => `"${s}"`).join(", ")}. ` +
        "Fixes are not part of the hand-off; run Remediate on the default branch once the import is merged.",
    );
  }
  return { branch, pr: Number(pr), stage: stage as ImportStage };
}

/**
 * Resolve the effective run mode for a hand-off. A hand-off runs Refactor and nothing else, so
 * a workflow that pins another mode is refused instead of silently overridden.
 */
export function importHandoffMode(pinned: string | undefined): "Refactor" {
  if (pinned !== undefined && pinned !== "Refactor") {
    throw new Error(
      `an ${IMPORT_HANDOFF_LABEL} runs mode Refactor only, but this run is pinned to mode ${pinned}. ` +
        "Remove the mode input or set it to Refactor.",
    );
  }
  return "Refactor";
}

/**
 * The base branch of a hand-off run. The PR is stacked on the import branch, so an explicit
 * `base_branch` naming anything else is a contradiction and is refused.
 */
export function importHandoffBase(handoff: ImportHandoff, declared: string | undefined): string {
  if (declared !== undefined && declared !== handoff.branch) {
    throw new Error(
      `an ${IMPORT_HANDOFF_LABEL} stacks its PR on the import branch "${handoff.branch}", ` +
        `but base_branch is "${declared}". Remove base_branch from the workflow.`,
    );
  }
  return handoff.branch;
}

/** the facts of the import PR that the checks below read. */
export interface ImportPrFacts {
  state: string;
  head: { ref: string; sha: string; repo: { id: number } | null };
  base: { repo: { id: number } };
}

/**
 * Why the pull request cannot be the import PR, or undefined when it can: it must be open, in
 * this repository (a fork's branch is not the repository's own and its text is not ours to
 * stack on), and its head branch must be the one the workflow was handed.
 */
export function importPrRefusal(pr: ImportPrFacts, handoff: ImportHandoff): string | undefined {
  if (pr.state !== "open") {
    return `#${handoff.pr} is ${pr.state}, not open. Nothing to stack on.`;
  }
  if (pr.head.repo === null || pr.head.repo.id !== pr.base.repo.id) {
    return `#${handoff.pr} comes from a fork, not from a branch of this repository.`;
  }
  if (pr.head.ref !== handoff.branch) {
    return `#${handoff.pr} has head branch "${pr.head.ref}", not "${handoff.branch}".`;
  }
  return undefined;
}

/** the checkout the run started from: the branch HEAD is on (undefined when detached) and its commit. */
export interface CheckoutFacts {
  branch: string | undefined;
  sha: string;
}

/**
 * Why the checkout is not the import branch at the commit the PR now has, or undefined when it
 * is. The workflow's checkout step names the ref; this proves it did, and that the branch did
 * not move between the dispatch and the checkout.
 */
export function checkoutRefusal(
  checkout: CheckoutFacts,
  headSha: string,
  handoff: ImportHandoff,
): string | undefined {
  if (checkout.branch !== handoff.branch) {
    return (
      `the run is checked out on ${checkout.branch ? `"${checkout.branch}"` : "a detached commit"}, ` +
      `not on the import branch "${handoff.branch}". Give actions/checkout \`ref: \${{ inputs.arkwarden_import_branch }}\`.`
    );
  }
  if (checkout.sha !== headSha) {
    return `the checkout is at ${checkout.sha.slice(0, 7)} but #${handoff.pr} is now at ${headSha.slice(0, 7)}: the import branch moved after the checkout. Re-run the workflow.`;
  }
  return undefined;
}

/** Read the checkout in `cwd`: the branch HEAD is on (undefined when detached) and its commit. */
export function readCheckoutFacts(cwd?: string): CheckoutFacts {
  const options = { log: false, ...(cwd && { cwd }) };
  const name = gitExec(["rev-parse", "--abbrev-ref", "HEAD"], options).trim();
  return {
    branch: name === "HEAD" ? undefined : name,
    sha: gitExec(["rev-parse", "HEAD"], options).trim(),
  };
}

export interface VerifyImportHandoffParams {
  octokit: Pick<Octokit, "rest">;
  owner: string;
  repo: string;
  handoff: ImportHandoff;
  /** reads the checkout; injected so the check needs no git. */
  readCheckout: () => CheckoutFacts;
}

/**
 * Verify a hand-off against GitHub and the checkout; throws, refusing the run, when it does not
 * hold. One `pulls.get`, no listing.
 */
export async function verifyImportHandoff(params: VerifyImportHandoffParams): Promise<void> {
  const { octokit, owner, repo, handoff } = params;
  let pr: ImportPrFacts;
  try {
    const { data } = await octokit.rest.pulls.get({ owner, repo, pull_number: handoff.pr });
    pr = data;
  } catch (error) {
    const status = (error as { status?: number }).status;
    throw new Error(
      status === 404
        ? `refusing the ${IMPORT_HANDOFF_LABEL}: pull request #${handoff.pr} does not exist in ${owner}/${repo}.`
        : `refusing the ${IMPORT_HANDOFF_LABEL}: could not read pull request #${handoff.pr} (${error instanceof Error ? error.message : "unknown error"}).`,
    );
  }
  const refusal =
    importPrRefusal(pr, handoff) ?? checkoutRefusal(params.readCheckout(), pr.head.sha, handoff);
  if (refusal) throw new Error(`refusing the ${IMPORT_HANDOFF_LABEL}: ${refusal}`);
}

/**
 * Link the import PR from a stacked PR's body. Added by the engine rather than asked of the
 * model, so the link is always there; skipped when the body already references the PR.
 */
export function withImportPrLink(body: string, handoff: ImportHandoff): string {
  if (new RegExp(`(^|[^0-9A-Za-z])#${handoff.pr}(?![0-9])`).test(body)) return body;
  return `> Stacked on #${handoff.pr}, the ${PRODUCT_NAME} Import pull request. Merge that one first.\n\n${body}`;
}

/**
 * The engine-owned task text of a hand-off run. Appended to the vetted Refactor task, so it
 * narrows what the run does and where it reports without letting a workflow author the prompt.
 */
export function withImportHandoffDirective(prompt: string, handoff: ImportHandoff): string {
  return [
    prompt,
    "",
    `ARKWARDEN IMPORT HAND-OFF — this run was started by ${PRODUCT_NAME} Import's pull request #${handoff.pr} (stage: ${handoff.stage}).`,
    `The checkout is the import branch \`${handoff.branch}\`. Tidy that imported Terraform with ONE behaviour-preserving refactor; this is Refactor mode only, so do not fix findings.`,
    `The pull request you open is stacked on the import branch: its base is \`${handoff.branch}\`, which \`create_pull_request\` fills in when you omit \`base\`. Never target another branch.`,
    `Open a PR only with \`equivalent: true\` from the equivalence check. If there is nothing to refactor, or no proof, open NO pull request and say so with \`report_progress\`: that message is posted on #${handoff.pr}.`,
  ].join("\n");
}
