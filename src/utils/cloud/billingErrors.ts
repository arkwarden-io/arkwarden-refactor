/**
 * Billing-error classification + user-facing copy for `/api/proxy-token`
 * failures and OpenRouter mid-run exhaustion. Two error classes (Billing vs.
 * Transient) keep the framing honest: a card decline is *not* the same UX as
 * a 503 from the proxy service. Both originate in `utils/proxy.ts` (mint
 * failures) and `utils/runErrorRenderer.ts` (mid-run keylimit reclassify).
 *
 * Renderers return markdown bodies that are written into both the GitHub
 * Actions job summary and the PR progress comment.
 *
 * Lives outside `main.ts` so adding a new error `code` branch is a one-file
 * edit that does not retrigger the full LLM CI matrix (`action/main.ts` is
 * in `test/coverage.ts::ALWAYS_RUN_ALL`).
 */

import { PRIMARY_DOMAIN, PRODUCT_NAME, STATUS_URL } from "#app/brand";

/**
 * Billing-layer error surfaced from `/api/proxy-token` as a 402. User-actionable
 * — distinct from TransientError (503 / transient sync issue) so the job
 * summary + PR comment can use affirmative "you need to do X" copy rather than
 * the ambiguous "billing error" label that makes transient outages look like
 * the user's fault.
 *
 * `code` is the Cloud's discriminator (`router_requires_card`,
 * `prepaid_balance_empty`, `router_over_cap`, ...), or null for unclassified. `declineCode` is
 * Stripe's more specific sub-reason on `card_declined` (e.g.
 * `insufficient_funds`, `lost_card`). `needsReauthentication` is the 3DS case
 * broken out for convenience.
 */
export class BillingError extends Error {
  code: string | null;
  declineCode: string | null;
  needsReauthentication: boolean;
  /** True when `message` is the Cloud's own text for this failure, so it can be shown to the user as is. */
  fromCloud: boolean;

  constructor(
    message: string,
    opts: {
      code?: string | null;
      declineCode?: string | null;
      needsReauthentication?: boolean;
      fromCloud?: boolean;
    } = {},
  ) {
    super(message);
    this.name = "BillingError";
    this.code = opts.code ?? null;
    this.declineCode = opts.declineCode ?? null;
    this.needsReauthentication = opts.needsReauthentication ?? false;
    this.fromCloud = opts.fromCloud ?? false;
  }
}

/**
 * Transient service failures from `/api/proxy-token` (503: partial OpenRouter
 * usage sync, DB flake, in-flight payment intent). Not the user's fault — the
 * summary uses "temporarily unavailable" framing, and the non-zero exit lets
 * GH Actions apply whatever retry policy the workflow has configured.
 */
export class TransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransientError";
  }
}

/**
 * Link to the organisation's Billing page in the Cloud (`/o/<org>/billing`).
 * `owner` is the GitHub login of the repo's account, which is the Cloud's
 * organisation slug and the right scope for billing.
 */
function billingUrl(owner: string): string {
  return `https://${PRIMARY_DOMAIN}/o/${encodeURIComponent(owner)}/billing`;
}

/** Longest Cloud message shown verbatim, so an odd response cannot flood a PR comment. */
const MAX_CLOUD_MESSAGE_LENGTH = 600;

/** A Cloud-supplied message reduced to one trimmed line of bounded length, or null when blank. */
function cleanCloudMessage(raw: string): string | null {
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > MAX_CLOUD_MESSAGE_LENGTH
    ? `${text.slice(0, MAX_CLOUD_MESSAGE_LENGTH)}…`
    : text;
}

/**
 * Headlines for the codes the Cloud's `/api/proxy-token` returns on a billing stop. The sentence
 * under the headline is the Cloud's own message, which says what to do for that case. Plans,
 * models and prices are deliberately not named here: the Cloud owns them.
 */
const CLOUD_CODE_HEADLINES: Record<string, string> = {
  router_requires_card: "**Managed models need a payment method or a prepaid balance.**",
  prepaid_balance_empty: "**Your prepaid AI balance is not available for this run.**",
  router_over_cap: "**The monthly managed-model spend cap has been reached.**",
  managed_models_frozen: "**Managed models are paused for this organisation.**",
  router_requires_upgrade: "**Your plan does not include this managed model.**",
  model_not_in_zone: "**This model is not available in your organisation's inference zone.**",
  prepaid_repo_limit: "**This repository has too many managed-model runs waiting to start.**",
};

/**
 * Render a BillingError as user-facing markdown (shared between GH job summary
 * and the PR progress comment). Goals:
 *
 *   - quiet, not alarmist: bold first line instead of an `### ❌` H3, since
 *     the comment already has ArkWarden branding in the footer
 *   - actionable: every branch ends in a single link to the organisation's
 *     Billing page in the Cloud
 *   - honest: say what actually went wrong (balance empty, cap reached, card
 *     needed, plan), using the Cloud's own message when it sent one, rather
 *     than lumping every 402 under one instruction
 *
 * Branches:
 *   - a Cloud code from the proxy-token mint (`router_requires_card`,
 *     `prepaid_balance_empty`, `router_over_cap`, `managed_models_frozen`,
 *     `router_requires_upgrade`, `model_not_in_zone`, `prepaid_repo_limit`, or one we do not know
 *     yet) with a message:
 *     the code's headline (or a neutral one) and the Cloud's message verbatim.
 *   - `router_keylimit_exhausted`: OpenRouter rejected mid-run because the
 *     per-run key budget was exhausted while the agent was working.
 *   - `needsReauthentication`: issuer requires 3DS on every off-session
 *     charge, so the only escape is a manual top-up.
 *   - `declineCode` set: Stripe declined a real charge.
 *   - default: balance hit zero with no in-flight charge.
 */
export function formatBillingErrorSummary(error: BillingError, owner: string): string {
  const link = billingUrl(owner);

  if (error.code === "router_keylimit_exhausted") {
    return [
      `**This run was cut short: your ${PRODUCT_NAME} balance ran out mid-run.**`,
      "",
      "The model provider stopped the agent because the per-run budget was exhausted. Top up your balance or enable auto-reload to keep runs flowing.",
      "",
      `[Manage billing →](${link})`,
    ].join("\n");
  }

  // A zone or unused-token refusal is not an empty balance, so neither may fall through to that
  // copy when the Cloud sent no message of its own: the engine's sentence says what to do.
  const ownSentence = error.code === "model_not_in_zone" || error.code === "prepaid_repo_limit";
  const cloudMessage = error.fromCloud || ownSentence ? cleanCloudMessage(error.message) : null;
  if (cloudMessage) {
    return [
      (error.code && CLOUD_CODE_HEADLINES[error.code]) ??
        `**${PRODUCT_NAME} could not start this run.**`,
      "",
      cloudMessage,
      "",
      `[Manage billing →](${link})`,
    ].join("\n");
  }

  if (error.needsReauthentication) {
    const code = error.declineCode ?? "authentication_required";
    return [
      `**Your card issuer requires 3D Secure on every charge** (\`${code}\`).`,
      "",
      `${PRODUCT_NAME} can't complete a 3DS challenge from inside a workflow. Top up your balance once in Stripe Checkout; later runs draw from the prepaid balance without re-triggering 3DS.`,
      "",
      `[Top up balance →](${link})`,
    ].join("\n");
  }

  if (error.declineCode) {
    return [
      `**Your card was declined** (\`${error.declineCode}\`).`,
      "",
      `Update your payment method and ${PRODUCT_NAME} will retry on the next run.`,
      "",
      `[Update payment method →](${link})`,
    ].join("\n");
  }

  return [
    `**Your ${PRODUCT_NAME} balance is empty.**`,
    "",
    "Top up your balance or enable auto-reload to keep runs flowing.",
    "",
    `[Manage billing →](${link})`,
  ].join("\n");
}

/**
 * Render a TransientError as user-facing markdown. Distinct framing from
 * BillingError so the user doesn't read an alarm and assume their card
 * failed — this branch is "our fault, retry shortly", not theirs.
 */
export function formatTransientErrorSummary(error: TransientError, owner: string): string {
  return [
    `**${PRODUCT_NAME} billing is temporarily unavailable.**`,
    "",
    error.message,
    "",
    `Usually transient — the next dispatch should succeed. If it persists, check [status.${PRIMARY_DOMAIN}](${STATUS_URL}) or [your billing page](${billingUrl(owner)}).`,
  ].join("\n");
}
