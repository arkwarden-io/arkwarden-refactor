/**
 * Classify + render the error thrown out of the main run try-block into a
 * pair of user-facing markdown bodies — one for the GitHub Actions job
 * summary tab, one for the PR progress comment.
 *
 * Classifications, in dispatch order (first match wins; the api-key
 * branch additionally folds in the activity-timeout hang body as a
 * sub-source so a hang masking an api-key error still surfaces the api-key
 * CTA):
 *
 *   1. `BillingError` — either the proxy-token mint already threw one (402
 *      handled inline) or the agent runtime surfaced an OpenRouter
 *      "key budget exhausted" string mid-run. Both render via
 *      `formatBillingErrorSummary` so the user sees actionable copy.
 *
 *   2. BYOK provider billing-exhausted (#835) — DeepSeek "Insufficient
 *      Balance", Anthropic "credit balance is too low", OpenCode Zen
 *      `CreditsError`, Gemini "spending cap". Checked before api-key auth
 *      because billing-exhausted responses often carry 401 status codes
 *      that `isApiKeyAuthError` would otherwise mis-classify.
 *
 *   2b. OpenCode Zen free-tier gate — Zen 403s a free-tier request whose tool
 *      list is missing a built-in it expects. The fix is a model or config
 *      change, so it is checked ahead of the api-key branch.
 *
 *   3. API-key auth error — `isApiKeyAuthError` sniffs the raw error string
 *      (or the activity-timeout hang body when present, since that's where
 *      the underlying provider error often lands); `formatApiKeyErrorSummary`
 *      renders provider + console-link copy.
 *
 *   4. ProviderModelNotFoundError — stale free-fallback model id no longer
 *      in the OpenCode catalog; renders a nudge to add a BYOK key.
 *
 *   5. Activity-timeout hang — `errorMessage` starts with
 *      `"activity timeout"` or `"agent still pending"` AND none of the
 *      above matched. The harness keeps structured diagnostic state on
 *      `toolState.agentDiagnostic`; `formatAgentHangBody` renders that into
 *      the job summary. The PR comment instead collapses to a one-line
 *      `**Run failed.** [View the logs →]` — the watchdog jargon, event
 *      counts, and benign stderr tail are operator-grade detail that only
 *      alarm the average user. The one exception is a hang masking billing
 *      exhaustion (#778), where `formatAgentHangBody` emits an actionable
 *      top-up CTA that the comment keeps verbatim.
 *
 *   6. Default — the job summary gets a plain-English lead sentence plus the
 *      raw error in a fenced code block under the `### ❌ ArkWarden failed`
 *      banner; the PR comment collapses to the same one-line logs link as
 *      the hang case, since the raw internal string helps nobody on the PR.
 *
 * Net: the actionable classifications (billing, API-key, model-not-found)
 * render identical bodies on both surfaces; the non-actionable ones (hang,
 * generic) keep the forensics in the Actions job summary and show a calm
 * one-liner in the PR comment, whose footer already carries ArkWarden
 * branding + rerun links.
 */

import { DOC_LINKS, PRODUCT_NAME } from "#app/brand";
import type { AgentDiagnostic } from "#app/utils/agent/agentHangReport";
import { formatAgentHangBody } from "#app/utils/agent/agentHangReport";
import {
  formatApiKeyErrorSummary,
  isApiKeyAuthError,
  isByokSetupError,
} from "#app/utils/agent/apiKeys";
import {
  extractProviderId,
  isProviderBillingExhausted,
  isProviderMissingCredential,
  isRouterKeylimitExhaustedError,
} from "#app/utils/agent/providerErrors";
import { getApiUrl, isBackendConfigured } from "#app/utils/cloud/apiUrl";
import { BillingError, formatBillingErrorSummary } from "#app/utils/cloud/billingErrors";
import { runnerEnv } from "#app/utils/processEnv";
import { JOB_DEADLINE_ERROR_PREFIX } from "#app/utils/run/jobDeadline";

export type RenderedRunError = {
  summary: string;
  comment: string;
};

/**
 * The run ended itself ahead of the job's `timeout-minutes` (see `utils/run/jobDeadline`).
 * GitHub would have cancelled the job soon after and posted nothing, so this is the one place
 * the reason reaches the PR: both surfaces get the same body, naming the limit and the fix.
 */
function formatJobDeadlineStop(errorMessage: string): string {
  const minutes = /\((\d+(?:\.\d+)?)\)/.exec(errorMessage)?.[1];
  return [
    "**This run stopped ahead of the job's time limit.**",
    "",
    `The job sets \`timeout-minutes: ${minutes ?? "…"}\`, and GitHub cancels a job at that limit without letting it post anything. ${PRODUCT_NAME} stopped the run just before, so that this note could be posted. What the run had already posted or pushed stays; nothing after this point was done.`,
    "",
    `Raise \`timeout-minutes\` on the job, or lower this action's \`timeout\` input so the run plans for the time there is, then re-trigger ${PRODUCT_NAME}.`,
  ].join("\n");
}

function isProviderModelNotFoundError(message: string): boolean {
  return message.includes("ProviderModelNotFoundError");
}

/**
 * Generic failure copy for any shape not caught by a more specific classifier
 * (billing / api-key / hang / model-not-found). A plain-English lead sentence
 * so the user isn't staring at a raw internal string like
 * `opencode prompt failed: fetch failed`, followed by the actual error in a
 * fenced code block for anyone who needs the detail. Shared by both surfaces;
 * the job summary adds the `### ❌ ArkWarden failed` banner on top.
 */
function formatGenericFailure(errorMessage: string): string {
  return [
    `${PRODUCT_NAME} ran into an unexpected error and couldn't finish this run. The underlying error is below — re-trigger ${PRODUCT_NAME} to try again, and reach out to support if it keeps happening.`,
    "",
    "```",
    errorMessage,
    "```",
  ].join("\n");
}

/**
 * Minimal PR-comment body for non-actionable failures (hangs, unexpected
 * errors). The forensic detail (event counts, stderr tail, raw error) stays
 * in the Actions job summary; the comment the average user sees is one calm
 * line plus a link to the logs. The footer appended by `reportErrorToComment`
 * already carries rerun / model context.
 */
function formatMinimalFailureComment(repo: { owner: string; name: string }): string {
  const runId = runnerEnv.GITHUB_RUN_ID;
  if (!runId) return "**Run failed.**";
  const server = runnerEnv.GITHUB_SERVER_URL ?? "https://github.com";
  const url = `${server}/${repo.owner}/${repo.name}/actions/runs/${runId}`;
  return `**Run failed.** [View the logs →](${url})`;
}

/**
 * Best-known billing top-up URL per provider. Conservative list: only
 * providers we've actually classified billing-exhaustion shapes for in
 * `providerErrors.ts`. Unknown providers fall through to a generic CTA.
 */
const PROVIDER_BILLING_URLS: Record<string, string> = {
  deepseek: "https://platform.deepseek.com/top_up",
  anthropic: "https://platform.claude.com/settings/billing",
  openai: "https://platform.openai.com/settings/organization/billing/overview",
  google: "https://aistudio.google.com/usage",
  opencode: "https://opencode.ai/zen",
};

/**
 * `extractProviderId` only fires when the harness emits `providerID=...`
 * (OpenCode log shape). Direct-provider errors (e.g. Anthropic SDK throwing
 * `"Your credit balance is too low to access the Anthropic API"`) carry no
 * such tag, so map their distinctive copy to a provider id here so the
 * dashboard link is reachable.
 *
 * Pattern is intentionally tight (Anthropic-specific phrasing only) to
 * avoid mis-tagging non-Anthropic billing-exhausted errors that happen to
 * mention `"Anthropic API"` in passing — the broader phrase appears in
 * fallback-chain agent prompt text and OpenCode harness logs.
 */
function detectProviderId(message: string): string | null {
  const harnessId = extractProviderId(message);
  if (harnessId) return harnessId;
  if (/credit balance is too low/i.test(message)) return "anthropic";
  return null;
}

function formatProviderBillingExhausted(input: { errorMessage: string }): string {
  const providerId = detectProviderId(input.errorMessage);
  const dashboardUrl = providerId ? PROVIDER_BILLING_URLS[providerId] : undefined;

  const headline = providerId
    ? `**Your \`${providerId}\` account is out of credit.**`
    : "**Your provider account is out of credit.**";
  const cta = dashboardUrl
    ? `[Top up \`${providerId}\` →](${dashboardUrl})`
    : `Top up your provider account, then re-trigger ${PRODUCT_NAME}.`;

  return [
    headline,
    "",
    `${PRODUCT_NAME} detected a billing-exhausted response from your provider — the agent stopped before completing this run.`,
    "",
    cta,
    "",
    `\`\`\`\n${input.errorMessage}\n\`\`\``,
  ].join("\n");
}

/**
 * The "Configure model" and docs links. The console is part of the hosted
 * backend: with no `API_URL` the fallback host serves no console, so the link
 * is left out rather than sent to a marketing page. Empty when nothing applies.
 */
function configureModelLinks(input: { owner: string; name: string }, withDocs: boolean): string {
  const links: string[] = [];
  if (isBackendConfigured()) {
    links.push(`[Configure model →](${getApiUrl()}/console/${input.owner}/${input.name})`);
  }
  if (withDocs) links.push(`[Setup docs →](${DOC_LINKS.providerKeys})`);
  return links.join(" · ");
}

function formatProviderMissingCredential(input: {
  owner: string;
  name: string;
  errorMessage: string;
}): string {
  return [
    "**No credential reached the model provider.**",
    "",
    "The run started without a key for the provider it ended up using, so the request was refused before any model work happened. Nothing was billed, and no key of yours was rejected — add a provider key, or pick a model you already have one for.",
    "",
    configureModelLinks(input, true),
    "",
    `\`\`\`\n${input.errorMessage}\n\`\`\``,
  ].join("\n");
}

/**
 * A BYOK provider setup is incomplete. The thrown message is already
 * customer-ready — what is missing, the remedy, a docs link — so it is passed
 * through verbatim under a headline and a console link rather than rewritten.
 */
function formatByokSetupSummary(input: { owner: string; name: string; raw: string }): string {
  return [
    "**This repo's model isn't fully set up yet.**",
    "",
    input.raw,
    "",
    configureModelLinks(input, false),
  ]
    .join("\n")
    .trimEnd();
}

function formatProviderModelNotFoundSummary(input: {
  owner: string;
  name: string;
  raw: string;
}): string {
  return (
    `${PRODUCT_NAME}'s free fallback model is no longer available in OpenCode's catalog. ` +
    `Add an API key for your configured model in the ${PRODUCT_NAME} console for \`${input.owner}/${input.name}\`, ` +
    `or contact support if this persists.\n\n` +
    `\`\`\`\n${input.raw}\n\`\`\``
  );
}

/**
 * OpenCode Zen's free-tier request-shape gate (`FreeTierError`): Zen refuses a
 * free-tier request whose tool list is missing any of the built-in tools it
 * expects — `bash`, `glob`, `grep` and `read` each trip it. The harness keeps
 * `bash` listed (blocked by the gate plugin) so the main turn passes, but
 * opencode's auto-compaction request carries no tools and trips the same gate
 * mid-run, and a repo-root `opencode.json` denying one of the four strips it
 * from the first call.
 */
function isZenFreeTierGateError(message: string): boolean {
  return /free tier can only be used from within OpenCode/i.test(message);
}

function formatZenFreeTierGateSummary(input: { owner: string; name: string; raw: string }): string {
  return [
    "**OpenCode Zen's free tier refused a request this run made.** Zen rejects free-model requests whose tool list is missing one of the built-in tools it expects. " +
      `${PRODUCT_NAME} sends all of them, but opencode's mid-run context-compaction request carries no tools at all, and a repo-level \`opencode.json\` that denies \`bash\`, \`glob\`, \`grep\` or \`read\` strips that tool from every request.`,
    "",
    `Pick a paid model for this repo, drop any \`"deny"\` on \`bash\`, \`glob\`, \`grep\` or \`read\` from the repo's \`opencode.json\` if it sets one, or split the PR so the run stays under the compaction threshold and re-trigger.`,
    "",
    configureModelLinks(input, true),
    "",
    `\`\`\`\n${input.raw}\n\`\`\``,
  ].join("\n");
}

export function renderRunError(input: {
  errorMessage: string;
  repo: { owner: string; name: string };
  agentDiagnostic: AgentDiagnostic | undefined;
  /** The error itself, when the run threw a `BillingError` (a 402/403 from the proxy-token mint).
   *  The message string alone cannot say which billing stop it was. */
  thrown?: unknown;
}): RenderedRunError {
  // reclassify mid-run OpenRouter "key budget exhausted" as BillingError so
  // the user gets the same actionable copy as a /api/proxy-token 402.
  const billingError =
    input.thrown instanceof BillingError
      ? input.thrown
      : isRouterKeylimitExhaustedError(input.errorMessage)
        ? new BillingError(input.errorMessage, {
            code: "router_keylimit_exhausted",
          })
        : null;

  if (billingError) {
    const body = formatBillingErrorSummary(billingError, input.repo.owner);
    return { summary: body, comment: body };
  }

  if (input.errorMessage.startsWith(JOB_DEADLINE_ERROR_PREFIX)) {
    const body = formatJobDeadlineStop(input.errorMessage);
    return { summary: `### ❌ ${PRODUCT_NAME} stopped\n\n${body}`, comment: body };
  }

  // gated on isHang because the harness sets `agentDiagnostic` on entry, so
  // any non-hang throw that hits the outer catch (e.g. post-success
  // output_schema validator, or a late cleanup throw after the run already
  // succeeded) would otherwise render "ArkWarden failed" with stale event
  // counts and silently drop the real errorMessage.
  const isHang =
    input.errorMessage.startsWith("activity timeout") ||
    input.errorMessage.startsWith("agent still pending");
  const hangBody = isHang
    ? formatAgentHangBody({
        diagnostic: input.agentDiagnostic,
        isHang: true,
        errorMessage: input.errorMessage,
      })
    : null;

  // BYOK provider billing-exhausted (DeepSeek "Insufficient Balance",
  // Anthropic "credit balance is too low", OpenCode Zen `CreditsError` /
  // `FreeUsageLimitError`, Gemini "spending cap"). distinct from the Router
  // billing branches above — Router uses `BillingError`, this uses the agent
  // log payload classified by `isProviderBillingExhausted`. see #835.
  //
  // checked BEFORE api-key auth: providers commonly return 401 (DeepSeek,
  // Gemini) or include `"API Error: 401"` in the error body for billing
  // exhaustion, which `isApiKeyAuthError` would otherwise match — surfacing
  // a "rotate your key" CTA when the actual fix is "top up credits".
  if (isProviderBillingExhausted(input.errorMessage)) {
    const body = formatProviderBillingExhausted({
      errorMessage: input.errorMessage,
    });
    return {
      summary: `### ❌ ${PRODUCT_NAME} failed\n\n${body}`,
      comment: body,
    };
  }

  // an ABSENT credential, not a rejected one — the remedies share nothing.
  // neither pattern matches `isApiKeyAuthError` today; both previously fell
  // through to the generic renderer with no CTA at all. checked ahead of the
  // api-key branch so a later widening there cannot start answering "rotate
  // your key" to a run that never held one (upstream #1256).
  if (isProviderMissingCredential(input.errorMessage)) {
    const body = formatProviderMissingCredential({
      owner: input.repo.owner,
      name: input.repo.name,
      errorMessage: input.errorMessage,
    });
    return { summary: `### ❌ ${PRODUCT_NAME} failed\n\n${body}`, comment: body };
  }

  // both BYOK setup layers — `resolveSlug`'s routing-slug refusal and the
  // per-provider `validate*Setup` checks — already name what is missing, the
  // remedy and the docs page. none carries provider or status text, so nothing
  // above matches them and the generic branch below collapsed the comment to
  // `Run failed.`, writing the answer to the job summary and nowhere the
  // customer looks (upstream #1306).
  if (isByokSetupError(input.errorMessage)) {
    const body = formatByokSetupSummary({
      owner: input.repo.owner,
      name: input.repo.name,
      raw: input.errorMessage,
    });
    return { summary: `### ❌ ${PRODUCT_NAME} failed\n\n${body}`, comment: body };
  }

  // a 403 whose fix is a model or config change, not a key — checked ahead of
  // the api-key branch so it can never read as "rotate your key".
  if (isZenFreeTierGateError(input.errorMessage)) {
    const body = formatZenFreeTierGateSummary({
      owner: input.repo.owner,
      name: input.repo.name,
      raw: input.errorMessage,
    });
    return { summary: `### ❌ ${PRODUCT_NAME} failed\n\n${body}`, comment: body };
  }

  const apiKeySource = hangBody ?? input.errorMessage;
  const apiKeyErrorSummary = isApiKeyAuthError(apiKeySource)
    ? formatApiKeyErrorSummary({
        owner: input.repo.owner,
        name: input.repo.name,
        raw: apiKeySource,
      })
    : null;

  if (apiKeyErrorSummary) {
    return { summary: apiKeyErrorSummary, comment: apiKeyErrorSummary };
  }

  if (isProviderModelNotFoundError(input.errorMessage)) {
    const body = formatProviderModelNotFoundSummary({
      owner: input.repo.owner,
      name: input.repo.name,
      raw: input.errorMessage,
    });
    return { summary: body, comment: body };
  }

  if (hangBody) {
    // a hang the harness can EXPLAIN keeps its body in the comment: a hang
    // masking billing exhaustion (#778) renders an actionable top-up CTA, and
    // every other classified provider error (rate limit, quota, usage cap)
    // names a cause and, often, a reset time — pinning this to one label gave
    // customers a blank comment while we held that message (upstream #1183).
    //
    // silence is explained too: whether opencode writes a `stream error`
    // inside the watchdog window is luck, so one throttling episode rendered
    // `rate limited` on one run and a blank comment on the next in the same
    // repo. `sawModelOutput === false` is the condition itself rather than a
    // trace of it (upstream #1258). an unexplained hang still collapses to a
    // one-liner — watchdog jargon, event counts and a benign stderr tail are
    // operator-grade detail that only alarm the average user.
    const explained =
      input.agentDiagnostic?.lastProviderError !== undefined ||
      input.agentDiagnostic?.sawModelOutput === false;
    return {
      summary: `### ❌ ${PRODUCT_NAME} failed\n\n${hangBody}`,
      comment: explained ? hangBody : formatMinimalFailureComment(input.repo),
    };
  }

  const genericBody = formatGenericFailure(input.errorMessage);
  return {
    summary: `### ❌ ${PRODUCT_NAME} failed\n\n${genericBody}`,
    comment: formatMinimalFailureComment(input.repo),
  };
}
