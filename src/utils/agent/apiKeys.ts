import {
  BEDROCK_MODEL_ID_ENV,
  OPENAI_COMPATIBLE_MODEL_ID_ENV,
  resolveDisplayAlias,
  VERTEX_MODEL_ID_ENV,
} from "@arkwarden/models/catalog";
import { DOC_LINKS, PRODUCT_NAME } from "#app/brand";
import { FEDERATION_SETUP_MARKER, hasAnthropicFederation } from "#app/utils/agent/federationEnv";
import { FREE_MODEL_MARKER } from "#app/utils/agent/freeModelPolicy";
import {
  isOpenAiCompatibleRoute,
  OPENAI_COMPATIBLE_API_KEY_ENV,
  OPENAI_COMPATIBLE_BASE_URL_ENV,
} from "#app/utils/agent/openaiCompatible";
import { getModelsFailure, getOpenCodeEnvVars } from "#app/utils/agent/openCodeModels";
import { matchesRouteSentinel } from "#app/utils/agent/routeSentinel";
import {
  GOOGLE_CLOUD_PROJECT_ENV,
  readProjectIdFromVertexServiceAccountJson,
  VERTEX_LOCATION_ENV,
  VERTEX_SERVICE_ACCOUNT_JSON_ENV,
} from "#app/utils/agent/vertex";
import { getApiUrl } from "#app/utils/cloud/apiUrl";
import { readRawEnv } from "#app/utils/processEnv";

/** marker prefix on the throw message for the catch-side reclassification path */
const MISSING_KEY_MARKER = "no API key found";
/** shared sentence in the routing-slug throws of `resolveSlug` (utils/agent/agent.ts). */
export const BYOK_SLUG_MARKER = "env var is required when the model is set to";
/** shared sentence in the three `validate*Setup` throws below. */
const BYOK_CONFIG_MARKER = "selected but required configuration is missing:";

/**
 * What an owned setup error looks like from character zero: an ALL-CAPS env var
 * name before the slug marker, or a capitalised provider name (up to four words,
 * for `Google Vertex AI model`) before the config marker. Neither marker contains
 * a regex metacharacter, so both interpolate literally.
 */
const BYOK_SETUP_PATTERN = new RegExp(
  `^(?:[A-Z][A-Z0-9_]+ ${BYOK_SLUG_MARKER}|[A-Z][\\w-]*(?: [\\w-]+){0,3} ${BYOK_CONFIG_MARKER}|${FEDERATION_SETUP_MARKER}|${FREE_MODEL_MARKER})`,
);

/**
 * A BYOK provider setup is incomplete, at either of the two points that catch it:
 * `resolveSlug` refusing a routing slug whose backing env var is unset, and the
 * per-provider `validate*Setup` check that runs once the slug resolves. All six
 * messages already name what is missing, the remedy and a docs page, so the
 * renderer passes them through rather than rewriting them. Before this they
 * matched no branch at all, and `renderRunError` writes `errorMessage` to the job
 * summary but not to the comment — so the answer existed on every one of these
 * runs and the customer's PR comment read `Run failed.` (upstream #1306).
 *
 * Matched from character zero rather than searched anywhere in the text, because
 * a match publishes the WHOLE message verbatim to a customer's PR and
 * `errorMessage` is not always ours: it can quote arbitrary text, such as the
 * output of a script the customer's repo runs. A
 * message that merely CONTAINS one of these errors is something quoting us, and
 * passing it through would republish everything around it.
 */
export function isByokSetupError(text: string): boolean {
  return BYOK_SETUP_PATTERN.test(text);
}

/** Markdown body used for both the thrown error and the formatted PR comment summary. */
function buildMissingApiKeyError(params: { owner: string; name: string }): string {
  const githubSecretsUrl = `https://github.com/${params.owner}/${params.name}/settings/secrets/actions`;
  const settingsUrl = `${getApiUrl()}/console/${params.owner}/${params.name}`;

  return [
    `**${MISSING_KEY_MARKER}** — ${PRODUCT_NAME} needs at least one LLM provider API key (e.g. \`ANTHROPIC_API_KEY\`, \`OPENAI_API_KEY\`, \`GEMINI_API_KEY\`) configured as a GitHub Actions secret.`,
    "",
    `[Open repo secrets →](${githubSecretsUrl}) · [Configure model →](${settingsUrl}) · [Setup docs →](${DOC_LINKS.providerKeys}) · [Ask in Discord →](https://discord.gg/8y96raFg8e)`,
  ].join("\n");
}

function buildBedrockSetupError(params: {
  owner: string;
  name: string;
  missing: string[];
  accessKeysPresent: boolean;
}): string {
  const githubSecretsUrl = `https://github.com/${params.owner}/${params.name}/settings/secrets/actions`;

  // the agent job holds no cloud credential, so access keys are never a Bedrock credential here
  const accessKeyNote = params.accessKeysPresent
    ? "AWS access keys are not a Bedrock credential here: this job must hold no cloud credentials, so remove them from its env and use `AWS_BEARER_TOKEN_BEDROCK` (a Bedrock API key)."
    : "Bedrock authenticates with `AWS_BEARER_TOKEN_BEDROCK` (a Bedrock API key); AWS access keys are not accepted, as this job must hold no cloud credentials.";

  return `Bedrock model ${BYOK_CONFIG_MARKER} ${params.missing.join(", ")}.

add the missing secret(s) to your GitHub repository at ${githubSecretsUrl}, then reference them in your workflow's \`env:\` block:

  AWS_BEARER_TOKEN_BEDROCK: \${{ secrets.AWS_BEARER_TOKEN_BEDROCK }}
  AWS_REGION: \${{ secrets.AWS_REGION }}
  ${BEDROCK_MODEL_ID_ENV}: \${{ secrets.${BEDROCK_MODEL_ID_ENV} }}

${accessKeyNote}

for full setup instructions, see ${DOC_LINKS.bedrock}`;
}

function buildVertexSetupError(params: { owner: string; name: string; missing: string[] }): string {
  const githubSecretsUrl = `https://github.com/${params.owner}/${params.name}/settings/secrets/actions`;

  return `Google Vertex AI model ${BYOK_CONFIG_MARKER} ${params.missing.join(", ")}.

add the missing secret(s) to your GitHub repository at ${githubSecretsUrl}, then reference them in your workflow's \`env:\` block:

  ${VERTEX_SERVICE_ACCOUNT_JSON_ENV}: \${{ secrets.${VERTEX_SERVICE_ACCOUNT_JSON_ENV} }}
  ${GOOGLE_CLOUD_PROJECT_ENV}: my-project
  ${VERTEX_LOCATION_ENV}: global
  ${VERTEX_MODEL_ID_ENV}: <vertex-model-id>

for full setup instructions, see ${DOC_LINKS.vertex}`;
}

function buildOpenAiCompatibleSetupError(params: {
  owner: string;
  name: string;
  missing: string[];
}): string {
  const githubSecretsUrl = `https://github.com/${params.owner}/${params.name}/settings/secrets/actions`;

  return `OpenAI-compatible endpoint ${BYOK_CONFIG_MARKER} ${params.missing.join(", ")}.

add the missing secret(s) to your GitHub repository at ${githubSecretsUrl}, then reference them in your workflow's \`env:\` block:

  ${OPENAI_COMPATIBLE_BASE_URL_ENV}: \${{ secrets.${OPENAI_COMPATIBLE_BASE_URL_ENV} }}
  ${OPENAI_COMPATIBLE_MODEL_ID_ENV}: <model-id-your-endpoint-serves>
  ${OPENAI_COMPATIBLE_API_KEY_ENV}: \${{ secrets.${OPENAI_COMPATIBLE_API_KEY_ENV} }}   # optional for keyless self-hosted servers

for full setup instructions, see ${DOC_LINKS.openaiCompatible}`;
}

function hasEnvVar(name: string): boolean {
  const value = readRawEnv(name);
  return typeof value === "string" && value.length > 0;
}

/**
 * Whether the model's OWN provider env var is set.
 *
 * This is the cross-check that stops a truncated `opencode models` catalog
 * reading as "you have no key" (upstream #1109). `opencode models` sometimes
 * exits 0 having printed only an alphabetical PREFIX of its catalog, so a run
 * passed or failed purely on where its configured slug sorted against the cut.
 * `getOpenCodeEnvVars` resolves from the provider table, not from that
 * catalog, so it is immune to the truncation. It asks the opencode question
 * because this rescues an OPENCODE run: a Claude subscription token would
 * otherwise wave through the very model opencode is about to reject.
 *
 * It THROWS on a slugless model, which every caller here has already excluded
 * (bedrock / vertex / openai-compatible return earlier), but the guard is kept
 * so a future caller can't turn a lookup miss into a crash on the error path.
 */
function hasOwnProviderEnvVar(model: string): boolean {
  try {
    return getOpenCodeEnvVars(model).some(hasEnvVar);
  } catch {
    return false;
  }
}

/**
 * The single-vendor Claude harness accepts one API key, one gateway token or
 * one subscription credential, so "can this agent authenticate at all" is a
 * fixed-env-var check.
 *
 * `ANTHROPIC_AUTH_TOKEN` is Claude Code's gateway credential — the same value
 * as `ANTHROPIC_API_KEY` but sent as `Authorization: Bearer` rather than
 * `x-api-key`, and the one Anthropic points gateway users at first. It is
 * recognised HERE only, never in the catalog's `anthropic.envVars`: that list
 * feeds `getModelEnvVars`, so adding it there would wave an OPENCODE run
 * through validation on a variable opencode cannot use (upstream #1245).
 */
function hasClaudeProviderAuth(): boolean {
  return (
    hasEnvVar("ANTHROPIC_API_KEY") ||
    hasEnvVar("ANTHROPIC_AUTH_TOKEN") ||
    hasEnvVar("CLAUDE_CODE_OAUTH_TOKEN") ||
    hasAnthropicFederation()
  );
}

function validateOpenAiCompatibleSetup(params: { owner: string; name: string }): void {
  // base URL + model id are required; the API key is optional (keyless self-hosted
  // endpoints like a local Ollama don't need one).
  const missing: string[] = [];
  if (!hasEnvVar(OPENAI_COMPATIBLE_BASE_URL_ENV)) missing.push(OPENAI_COMPATIBLE_BASE_URL_ENV);
  if (!hasEnvVar(OPENAI_COMPATIBLE_MODEL_ID_ENV)) missing.push(OPENAI_COMPATIBLE_MODEL_ID_ENV);

  if (missing.length > 0) {
    throw new Error(
      buildOpenAiCompatibleSetupError({ owner: params.owner, name: params.name, missing }),
    );
  }
}

function validateBedrockSetup(params: { owner: string; name: string }): void {
  // the agent job holds no cloud credential (cloudCredentialGuard), so access keys are not a
  // Bedrock credential here: the bearer token is the only one, and the error says so.
  const missing: string[] = [];
  if (!hasEnvVar("AWS_BEARER_TOKEN_BEDROCK")) missing.push("AWS_BEARER_TOKEN_BEDROCK");
  if (!hasEnvVar("AWS_REGION")) missing.push("AWS_REGION");
  if (!hasEnvVar(BEDROCK_MODEL_ID_ENV)) missing.push(BEDROCK_MODEL_ID_ENV);

  if (missing.length > 0) {
    throw new Error(
      buildBedrockSetupError({
        owner: params.owner,
        name: params.name,
        missing,
        accessKeysPresent: hasEnvVar("AWS_ACCESS_KEY_ID") || hasEnvVar("AWS_SECRET_ACCESS_KEY"),
      }),
    );
  }
}

function validateVertexSetup(params: { owner: string; name: string }): void {
  const hasAuth = hasEnvVar(VERTEX_SERVICE_ACCOUNT_JSON_ENV);
  const hasProject =
    hasEnvVar(GOOGLE_CLOUD_PROJECT_ENV) ||
    readProjectIdFromVertexServiceAccountJson() !== undefined;

  const missing: string[] = [];
  if (!hasAuth) missing.push(VERTEX_SERVICE_ACCOUNT_JSON_ENV);
  if (!hasProject) missing.push(GOOGLE_CLOUD_PROJECT_ENV);
  if (!hasEnvVar(VERTEX_LOCATION_ENV)) missing.push(VERTEX_LOCATION_ENV);
  if (!hasEnvVar(VERTEX_MODEL_ID_ENV)) missing.push(VERTEX_MODEL_ID_ENV);

  if (missing.length > 0) {
    throw new Error(
      buildVertexSetupError({
        owner: params.owner,
        name: params.name,
        missing,
      }),
    );
  }
}

/**
 * Validate that the resolved model can actually be served by the chosen
 * agent. For routing slugs (Bedrock / Vertex) the auth shape is multi-var
 * (auth + region/location + model-id) and `opencode models` doesn't catch
 * gaps in the latter two — keep dedicated setup validators. For the
 * opencode path, the authoritative answer comes from OpenCode's own model
 * introspection (`authorized` set captured in `openCodeModels.ts`). For
 * the claude path, fall back to the static check (`ANTHROPIC_API_KEY` /
 * `CLAUDE_CODE_OAUTH_TOKEN`).
 */
export function validateAgentApiKey(params: {
  agent: { name: string };
  model: string | undefined;
  authorized: Set<string>;
  owner: string;
  name: string;
}): void {
  if (params.model) {
    const alias = resolveDisplayAlias(params.model);
    // OpenAI-compatible BYOK route: detected by env sentinel because the resolved
    // id is the raw model (not the slug), and a HuggingFace id can contain a `/` —
    // so this must come before BOTH the no-slash routing block and the opencode
    // `authorized` check (a custom endpoint never appears in `opencode models`).
    if (isOpenAiCompatibleRoute(params.model)) {
      validateOpenAiCompatibleSetup({ owner: params.owner, name: params.name });
      return;
    }
    if (alias?.routing === "bedrock") {
      validateBedrockSetup({ owner: params.owner, name: params.name });
      return;
    }
    if (alias?.routing === "vertex") {
      validateVertexSetup({ owner: params.owner, name: params.name });
      return;
    }

    // raw backend model IDs (post-resolveModel for routing slugs) have no
    // `/`. discriminate by the env-var sentinel, then run the matching
    // setup validator — `opencode models` doesn't help here because the
    // Bedrock/Vertex provider plugins need region/location/model-id wired
    // through env regardless of CLI-side auth.
    // both sentinels are checked, because `resolveSlug` returns the env var's
    // value verbatim — so a slash-less model matching NEITHER did not come from
    // a routing slug at all. It is an unknown slug `resolveModel` passed through
    // (having already warned "agent will auto-select"), and answering that with
    // "Bedrock model selected but required configuration is missing" is advice
    // about a provider the user never picked. Falling through sends it to the
    // ordinary checks below (upstream #1306).
    if (!params.model.includes("/")) {
      if (matchesRouteSentinel(VERTEX_MODEL_ID_ENV, params.model)) {
        validateVertexSetup({ owner: params.owner, name: params.name });
        return;
      }
      if (matchesRouteSentinel(BEDROCK_MODEL_ID_ENV, params.model)) {
        validateBedrockSetup({ owner: params.owner, name: params.name });
        return;
      }
    }

    if (params.agent.name === "opencode") {
      if (params.authorized.has(params.model)) return;
      // an EMPTY catalog usually means opencode itself failed to start (a
      // strict-schema repo config is the common cause), which is fatal and has
      // nothing to do with secrets. prefer opencode's own reason over sending
      // the user to their secrets page.
      const reason = getModelsFailure();
      if (reason) throw new Error(reason);
      // a NON-empty catalog can still be truncated — see hasOwnProviderEnvVar.
      if (hasOwnProviderEnvVar(params.model)) return;
      throw new Error(buildMissingApiKeyError({ owner: params.owner, name: params.name }));
    }

    // claude: single-provider check on the Anthropic auth shapes.
    if (hasClaudeProviderAuth()) return;
    throw new Error(buildMissingApiKeyError({ owner: params.owner, name: params.name }));
  }

  // no model configured (auto-select path).
  if (params.agent.name === "opencode") {
    if (params.authorized.size > 0) return;
    // an empty catalog is far likelier to be opencode failing to load than a
    // genuine absence of every provider key — name the real reason if it has
    // one (upstream #1109).
    const reason = getModelsFailure();
    if (reason) throw new Error(reason);
    throw new Error(buildMissingApiKeyError({ owner: params.owner, name: params.name }));
  }
  if (hasClaudeProviderAuth()) return;
  throw new Error(buildMissingApiKeyError({ owner: params.owner, name: params.name }));
}

/**
 * Detect agent-runtime auth failures that should be reformatted as an actionable
 * key-fix CTA before being shown to the user. Covers the shapes we see:
 *   - missing key (validateAgentApiKey throw): contains MISSING_KEY_MARKER
 *   - revoked / invalid key (Claude CLI 401 surfaced via api_error_status):
 *     "Invalid API key · Fix external API key" + similar provider variants
 *   - direct-Anthropic 401 (`Failed to authenticate. API Error: 401 ...
 *     {"type":"error","error":{"type":"authentication_error", ...
 *     "Invalid bearer token"}}`) emitted by the Claude CLI for revoked /
 *     mistyped / rotated `ANTHROPIC_API_KEY`. see #782.
 */
export function isApiKeyAuthError(text: string): boolean {
  if (!text) return false;
  return (
    text.includes(MISSING_KEY_MARKER) ||
    /Invalid API key/i.test(text) ||
    /\bUser not found\b/i.test(text) ||
    /\bInvalid authentication\b/i.test(text) ||
    /authentication_error/i.test(text) ||
    /Invalid bearer token/i.test(text) ||
    /api_error_status\s*=\s*401/i.test(text) ||
    /API Error:\s*401/i.test(text) ||
    // upstream #931: covers the direct-Anthropic AND managed-Bedrock 403 shape
    // (`Failed to authenticate. API Error: 403 … has expired`) — a short-lived
    // bearer/OAuth credential that lapsed mid-run, not just a 401-rejected key.
    /Failed to authenticate\. API Error:/i.test(text) ||
    // upstream #960: DeepSeek's invalid-key shape, anchored so it can't collide
    // with its separate `Insufficient balance` billing message.
    /Your api key:.*is invalid/i.test(text) ||
    isOAuthCredentialExpiredError(text)
  );
}

/**
 * A subscription/OAuth credential (Claude `CLAUDE_CODE_OAUTH_TOKEN`, Codex OAuth, or a
 * short-lived Bedrock bearer) that has EXPIRED — distinct from a rejected/mistyped key.
 * The fix is to refresh/re-mint the credential, not rotate an API key, so it gets its
 * own CTA in {@link formatApiKeyErrorSummary}.
 */
function isOAuthCredentialExpiredError(text: string): boolean {
  if (!text) return false;
  return (
    /authentication token has expired/i.test(text) ||
    /Token refresh failed/i.test(text) ||
    /API Error:\s*403[\s\S]*has expired/i.test(text)
  );
}

/**
 * Friendly Markdown summary for both the missing-key and invalid-key cases.
 * Used in the catch / result-failure paths in `main.ts` to overwrite the raw
 * agent error before it's posted to the PR progress comment.
 */
export function formatApiKeyErrorSummary(params: {
  owner: string;
  name: string;
  raw: string;
}): string {
  if (params.raw.includes(MISSING_KEY_MARKER)) {
    return buildMissingApiKeyError({ owner: params.owner, name: params.name });
  }

  const githubSecretsUrl = `https://github.com/${params.owner}/${params.name}/settings/secrets/actions`;
  const settingsUrl = `${getApiUrl()}/console/${params.owner}/${params.name}`;

  // An EXPIRED subscription/OAuth/Bedrock-bearer credential needs RE-ISSUING, not key
  // rotation — give it its own CTA (upstream #931).
  if (isOAuthCredentialExpiredError(params.raw)) {
    return [
      `**Your credential expired.** A subscription/OAuth token or short-lived Bedrock bearer ${PRODUCT_NAME} used is no longer valid — refreshing it (not rotating an API key) is the fix. Re-issue it and update the matching GitHub Actions secret:`,
      "",
      `- \`CLAUDE_CODE_OAUTH_TOKEN\` — re-mint the Claude subscription token, then update the secret.`,
      `- Bedrock \`AWS_BEARER_TOKEN_BEDROCK\` — re-issue the bearer and update the secret.`,
      "",
      `[Update repo secret →](${githubSecretsUrl}) · [Setup docs →](${DOC_LINKS.providerKeys}) · [Ask in Discord →](https://discord.gg/8y96raFg8e)`,
    ].join("\n");
  }

  // keyless: there is no key to rotate. Anthropic refused the token exchange or the token.
  if (hasAnthropicFederation()) {
    return [
      `**Anthropic rejected the workload identity federation credential (401/403).** There is no API key to rotate: check that the federation rule matches this repository and ref, that \`ANTHROPIC_FEDERATION_RULE_ID\` and \`ANTHROPIC_ORGANIZATION_ID\` are the rule's own ids, and that the rule is attached to a workspace.`,
      "",
      `[Setup docs →](${DOC_LINKS.providerKeys}) · [Ask in Discord →](https://discord.gg/8y96raFg8e)`,
    ].join("\n");
  }

  return [
    `**Your LLM provider API key was rejected (401/403).** Rotate the key in your provider dashboard, then update the matching GitHub Actions secret.`,
    "",
    `[Update repo secret →](${githubSecretsUrl}) · [Model settings →](${settingsUrl}) · [Setup docs →](${DOC_LINKS.providerKeys}) · [Ask in Discord →](https://discord.gg/8y96raFg8e)`,
  ].join("\n");
}
