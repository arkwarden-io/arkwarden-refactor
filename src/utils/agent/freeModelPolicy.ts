import { DOC_LINKS, DOCS_URL, PRODUCT_NAME } from "#app/brand";
import type { RepositoryVisibility } from "#app/host/visibility";
import { FREE_FALLBACK_SLUG } from "#app/utils/agent/byokFallback";

/**
 * Whether a run may be served by the free hosted model (`opencode/big-pickle` on OpenCode Zen).
 *
 * That model is a third party's service: it receives the run's prompt and the Terraform the run
 * reads. On a public repository that is already public, so the free fallback stays the safety net it
 * always was. On a private repository, or one connected to ArkWarden Cloud, it is a disclosure the
 * owner has not agreed to, so there it is opt-in (`allow_free_model: true`).
 *
 * "Private" is read as "not known to be public": a visibility nobody could learn, and an `internal`
 * repository, count as private, the opposite of how the findings disclosure reads an unknown one.
 *
 * Only the FALLBACK is governed. A run that names a free model itself (`opencode/big-pickle`) has
 * chosen it.
 */
export type FreeModelPolicy =
  | { allowed: true; why: "opted-in" | "public" }
  | { allowed: false; why: "private" | "cloud" };

export function decideFreeModelPolicy(input: {
  /** the `allow_free_model` input */
  allow: boolean;
  /** the repository's visibility, `undefined` when nothing stated it */
  visibility: RepositoryVisibility | undefined;
  /** the run reports to, or reads its policy from, ArkWarden Cloud */
  cloudConnected: boolean;
}): FreeModelPolicy {
  if (input.allow) return { allowed: true, why: "opted-in" };
  if (input.visibility !== "public") return { allowed: false, why: "private" };
  if (input.cloudConnected) return { allowed: false, why: "cloud" };
  return { allowed: true, why: "public" };
}

/**
 * Is the run connected to ArkWarden Cloud: it holds a Cloud credential (the run token the Cloud
 * minted, or the `api_token` input), or it asked for one and the Cloud did not answer?
 */
export function isCloudConnected(input: {
  runToken: string | undefined;
  apiTokenInput: string | undefined;
  cloudUnreachable: boolean | undefined;
}): boolean {
  return Boolean(input.runToken || input.apiTokenInput || input.cloudUnreachable);
}

/** Start of the error a refused free model throws; `isByokSetupError` passes it through to the PR comment. */
export const FREE_MODEL_MARKER = "The free hosted model is not used here:";

/** The error for a run that would be served by the free model and may not be. Names the three ways out. */
export class FreeModelNotAllowedError extends Error {
  /** One line for a surface that runs model-free instead (the scan-only review's note). */
  readonly summary: string;

  constructor(policy: Extract<FreeModelPolicy, { allowed: false }>, from: string | undefined) {
    const reason =
      policy.why === "cloud"
        ? `this run is connected to ${PRODUCT_NAME} Cloud`
        : "this repository is private, or its visibility could not be read";
    const why = from
      ? `The configured model (${from}) has no key in this job`
      : "No model is configured and no model key is set";
    super(
      [
        `${FREE_MODEL_MARKER} ${reason}, and the free model (${FREE_FALLBACK_SLUG}, on OpenCode Zen) is a third-party service that receives the prompt and the Terraform the run reads. ${why}, so the run would fall back to it. Choose one:`,
        "",
        `1. Set a model key for your provider as a GitHub Actions secret, and pass it in the step's env (see ${DOC_LINKS.providerKeys}).`,
        `2. Use the managed models: connect the repository to ${PRODUCT_NAME} Cloud on a pay-as-you-go plan (see ${DOCS_URL}/models).`,
        "3. Accept the free model: set `allow_free_model: true` on the step.",
      ].join("\n"),
    );
    this.name = "FreeModelNotAllowedError";
    this.summary = `The free hosted model is not used on a private or ${PRODUCT_NAME} Cloud-connected repository unless \`allow_free_model: true\` is set, so no model reviewed this pull request. Set a model key, use the managed models, or set \`allow_free_model: true\` to get the model's review.`;
  }
}
