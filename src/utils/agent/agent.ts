import {
  BEDROCK_MODEL_ID_ENV,
  getModelProvider,
  isBedrockAnthropicId,
  isVertexAnthropicId,
  OPENAI_COMPATIBLE_MODEL_ID_ENV,
  resolveCliModel,
  resolveDisplayAlias,
  VERTEX_MODEL_ID_ENV,
} from "@arkwarden/models/catalog";
import type { ModelSource } from "@arkwarden/report-contract/enums";
import type { Agent } from "#app/agents/index";
import { agents } from "#app/agents/index";
import { DOC_LINKS } from "#app/brand";
import { BYOK_SLUG_MARKER } from "#app/utils/agent/apiKeys";
import {
  buildUnavailableModelError,
  FREE_FALLBACK_SLUG,
  hasProviderKeyForModel,
  selectFallbackModelIfNeeded,
} from "#app/utils/agent/byokFallback";
import { hasAnthropicFederation } from "#app/utils/agent/federationEnv";
import { isGatewayModelId } from "#app/utils/agent/gatewayModels";
import {
  isOpenAiCompatibleRoute,
  OPENAI_COMPATIBLE_BASE_URL_ENV,
} from "#app/utils/agent/openaiCompatible";
import { CLAUDE_CODE_ONLY_CREDENTIALS } from "#app/utils/agent/openCodeModels";
import { hasManagedProxySession } from "#app/utils/agent/proxyModel";
import { matchesRouteSentinel } from "#app/utils/agent/routeSentinel";
import { VERTEX_SERVICE_ACCOUNT_JSON_ENV } from "#app/utils/agent/vertex";
import { log } from "#app/utils/cli";
import { hasEnvVar } from "#app/utils/env";
import { actionEnv, readRawEnv } from "#app/utils/processEnv";

/**
 * Credentials the Claude Code harness can authenticate with.
 *
 * `ANTHROPIC_AUTH_TOKEN` is claude-code's gateway bearer. It belongs here and
 * NOWHERE else: the catalog's `anthropic.envVars` feeds `getModelEnvVars`,
 * which gates the OPENCODE path, and opencode cannot use this variable. Without
 * it an Anthropic-model run whose only credential is a gateway token fell
 * through to step 5 below, handed the run to opencode, and died on the
 * "no API key found" CTA — bypassing the user's gateway entirely rather than
 * merely failing to see it (upstream #1245).
 *
 * Workload identity federation (a rule and an organisation named, see
 * `federationEnv.ts`) is the keyless form of the same thing and belongs here for
 * the same reason: only claude-code can exchange the token.
 */
function hasClaudeCodeAuth(): boolean {
  return (
    hasEnvVar("CLAUDE_CODE_OAUTH_TOKEN") ||
    hasEnvVar("ANTHROPIC_API_KEY") ||
    hasEnvVar("ANTHROPIC_AUTH_TOKEN") ||
    hasAnthropicFederation()
  );
}

// the bearer token only: the agent job holds no cloud credential, so AWS access keys are not
// a Bedrock credential (validateBedrockSetup names the bearer token when they are all it finds)
function hasBedrockAuth(): boolean {
  return hasEnvVar("AWS_BEARER_TOKEN_BEDROCK");
}

function hasVertexAuth(): boolean {
  return hasEnvVar(VERTEX_SERVICE_ACCOUNT_JSON_ENV);
}

/**
 * resolve a single slug to its CLI-ready model string. routing aliases
 * (e.g. `bedrock/byok`) defer to their backing env var instead of the
 * sentinel stored in `resolve`. shared between ARKWARDEN_MODEL override
 * and repo-config slug resolution so both paths get the same routing
 * semantics — without this helper, `ARKWARDEN_MODEL=bedrock/byok` would
 * leak the literal sentinel string `"bedrock"` downstream.
 */
function resolveSlug(slug: string): string | undefined {
  const alias = resolveDisplayAlias(slug);
  if (alias?.routing === "bedrock") {
    const bedrockId = readRawEnv(BEDROCK_MODEL_ID_ENV)?.trim();
    if (!bedrockId) {
      throw new Error(
        `${BEDROCK_MODEL_ID_ENV} ${BYOK_SLUG_MARKER} "${slug}". ` +
          `set it to an AWS Bedrock model ID from the Bedrock console. ` +
          `see ${DOC_LINKS.bedrock} for setup.`,
      );
    }
    return bedrockId;
  }
  if (alias?.routing === "vertex") {
    const vertexId = readRawEnv(VERTEX_MODEL_ID_ENV)?.trim();
    if (!vertexId) {
      throw new Error(
        `${VERTEX_MODEL_ID_ENV} ${BYOK_SLUG_MARKER} "${slug}". ` +
          `set it to a Google Vertex AI model ID from Model Garden. ` +
          `see ${DOC_LINKS.vertex} for setup.`,
      );
    }
    return vertexId;
  }
  if (alias?.routing === "openai-compatible") {
    const modelId = readRawEnv(OPENAI_COMPATIBLE_MODEL_ID_ENV)?.trim();
    if (!modelId) {
      throw new Error(
        `${OPENAI_COMPATIBLE_MODEL_ID_ENV} ${BYOK_SLUG_MARKER} "${slug}". ` +
          `set it to the model id your endpoint serves (and ${OPENAI_COMPATIBLE_BASE_URL_ENV} to the endpoint URL). ` +
          `see ${DOC_LINKS.openaiCompatible} for setup.`,
      );
    }
    return modelId;
  }
  return resolveCliModel(slug);
}

/**
 * resolve the effective model for this run.
 *
 * priority:
 *   1. ARKWARDEN_MODEL env var — resolved through the alias registry first,
 *      so values like "anthropic/claude-opus" become "anthropic/claude-opus-4-7".
 *      raw specifiers (e.g. "anthropic/claude-opus-4-6") pass through unchanged.
 *      always wins — bypasses Bedrock routing entirely. to test a different
 *      Bedrock model, change `BEDROCK_MODEL_ID`, not `ARKWARDEN_MODEL`.
 *   2. slug from repo config / payload → alias registry. routing slugs
 *      (e.g. `bedrock/byok`) defer to a separate env var (`BEDROCK_MODEL_ID`).
 *      a gateway-only id (`openai/gpt-6.3-astra`, …) passes through raw when
 *      the runner has no key for its provider (the managed route serves it).
 *   3. undefined — agent will auto-select.
 */
export function resolveModel(ctx: { slug?: string | undefined }): string | undefined {
  const envModel = actionEnv.ARKWARDEN_MODEL?.trim();
  if (envModel) {
    return resolveSlug(envModel) ?? envModel;
  }

  if (ctx.slug) {
    const resolved = resolveSlug(ctx.slug);
    if (resolved) {
      return resolved;
    }
    // a gateway-only model (see gatewayModels.ts) is kept as the raw id when the runner has no key
    // for its provider: the gate then falls back and the managed route can mint for it. With a key
    // present it stays an unknown slug, exactly as before.
    if (isGatewayModelId(ctx.slug) && !hasProviderKeyForModel(ctx.slug)) {
      return ctx.slug;
    }
    log.warning(`» unknown model slug "${ctx.slug}" — agent will auto-select`);
  }

  return undefined;
}

export function resolveAgent(ctx: { model?: string | undefined }): Agent {
  // 0. managed proxy engaged: the proxy speaks the Anthropic Messages API and only Claude Code
  //    reads ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN. opencode ignores both, so a gateway-only
  //    model (openai/…, google/…) there would bypass the proxy. Whatever the model is.
  if (hasManagedProxySession()) {
    return agents.claude;
  }

  // 1. explicit env var override (escape hatch)
  const envAgent = actionEnv.ARKWARDEN_AGENT?.trim();
  if (envAgent) {
    if (envAgent in agents) {
      return agents[envAgent as keyof typeof agents];
    }
    log.warning(`» unknown ARKWARDEN_AGENT="${envAgent}" — falling through to auto-select`);
  }

  // 2. Bedrock routing: when BEDROCK_MODEL_ID is the resolved model, route
  //    Anthropic IDs through claude-code (which supports Bedrock natively
  //    once CLAUDE_CODE_USE_BEDROCK=1) and everything else through opencode's
  //    `amazon-bedrock` provider.
  if (ctx.model && hasBedrockAuth() && matchesRouteSentinel(BEDROCK_MODEL_ID_ENV, ctx.model)) {
    return isBedrockAnthropicId(ctx.model) ? agents.claude : agents.opencode;
  }

  // 3. Vertex routing: same shape as Bedrock, but Anthropic Vertex IDs are
  //    anchored `claude-*` IDs and non-Anthropic models use opencode's
  //    `google-vertex` provider.
  if (ctx.model && hasVertexAuth() && matchesRouteSentinel(VERTEX_MODEL_ID_ENV, ctx.model)) {
    return isVertexAnthropicId(ctx.model) ? agents.claude : agents.opencode;
  }

  // 3b. OpenAI-compatible BYOK endpoint: always opencode (the custom-provider
  //     block speaks the OpenAI wire format; claude-code is never involved).
  //     Checked before the Anthropic branch so an endpoint whose model id starts
  //     with "anthropic/" can't be mis-routed to claude-code.
  if (ctx.model && isOpenAiCompatibleRoute(ctx.model)) {
    return agents.opencode;
  }

  // 4. if model is Anthropic and Claude Code credentials are available, use Claude Code
  if (ctx.model) {
    try {
      const provider = getModelProvider(ctx.model);
      if (provider === "anthropic" && hasClaudeCodeAuth()) {
        return agents.claude;
      }
    } catch {
      // invalid model format — fall through
    }
  }

  // 5. auto-select with no configured model. an account whose only Anthropic
  //    credential is one claude-code alone can present (the
  //    `ANTHROPIC_AUTH_TOKEN` gateway variable, or a `CLAUDE_CODE_OAUTH_TOKEN`
  //    subscription) has to take claude-code: opencode cannot use either, so its
  //    auto-select would rank a catalog it cannot authenticate and the run dies
  //    on a missing key or `Model not found`. the model is still unknown here —
  //    auto-select runs INSIDE the harness — so this is the last point at which
  //    the credential can pick the harness that matches it. a plain API key
  //    stays on opencode, whose ranking across providers beats guessing.
  if (
    !ctx.model &&
    !hasEnvVar("ANTHROPIC_API_KEY") &&
    (CLAUDE_CODE_ONLY_CREDENTIALS.some(hasEnvVar) || hasAnthropicFederation())
  ) {
    return agents.claude;
  }

  // 6. default: OpenCode (universal, supports all providers)
  return agents.opencode;
}

/**
 * The single BYOK model gate: resolve the slug, pick the harness, and run the
 * fallback decision in one place. Throws the actionable authorized-model list
 * on the `unavailable` decision (key present but model unroutable — fail loudly,
 * never silently downgrade).
 */
export interface ModelGateResult {
  /** the effective model that will run (post-fallback); undefined → auto-select */
  model: string | undefined;
  /** the slug to surface in footers/logs */
  effectiveSlug: string | undefined;
  /** the harness resolved for the effective model */
  agent: Agent;
  /** set only when the free safety-net fallback engaged */
  fallback?: { from: string; to: string };
  /** operator warnings to log at the orchestration layer */
  warnings: string[];
  /** whether the caller should still run `validateAgentApiKey` */
  validate: boolean;
  /** whose credential serves the model; absent when no model is named or the run chose the free model */
  modelSource?: ModelSource;
}

export function resolveModelWithGating(input: {
  slug?: string | undefined;
  authorized: Set<string>;
}): ModelGateResult {
  const initialModel = resolveModel({ slug: input.slug });
  const initialAgent = resolveAgent({ model: initialModel });

  const decision = selectFallbackModelIfNeeded({
    resolvedModel: initialModel,
    authorized: input.authorized,
    providerKeyPresent: initialModel ? hasProviderKeyForModel(initialModel) : false,
    agentName: initialAgent.name,
  });

  if (decision.kind === "unavailable") {
    throw new Error(
      buildUnavailableModelError({
        model: decision.model,
        authorized: input.authorized,
      }),
    );
  }

  if (decision.kind === "fallback") {
    return {
      model: decision.to,
      effectiveSlug: decision.to,
      agent: resolveAgent({ model: decision.to }),
      fallback: { from: decision.from, to: decision.to },
      warnings: [
        `» fell back from ${decision.from} to ${decision.to} — no provider key present in runner env. add a provider key in repo secrets to use ${decision.from} instead.`,
      ],
      validate: false,
      modelSource: "free_fallback",
    };
  }

  return {
    model: initialModel,
    effectiveSlug: input.slug,
    agent: initialAgent,
    warnings: [],
    validate: true,
    // The user's own key serves any model the run named but the free one, which needs none.
    ...(initialModel && initialModel !== FREE_FALLBACK_SLUG
      ? { modelSource: "own_key" as const }
      : {}),
  };
}
