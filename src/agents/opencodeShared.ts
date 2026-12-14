// Shared helpers for the OpenCode agent harness (`./opencode.ts`). Pure config
// / model-registry / install glue — nothing here touches the SDK event loop.
// Kept as a separate module so this config surface stays unit-testable in
// isolation (see `./opencodeShared.test.ts`).

import { modelAliases } from "@arkwarden/models/catalog";
import {
  REVIEWER_AGENT_DESCRIPTION,
  REVIEWER_AGENT_NAME,
  REVIEWER_SYSTEM_PROMPT,
} from "#app/agents/reviewer";
import { deriveSubagentModels } from "#app/agents/subagentModels";
import { PRIMARY_DOMAIN, PRODUCT_NAME } from "#app/brand";
import { getAuthorizedModels, getOpenCodeEnvVars } from "#app/utils/agent/openCodeModels";
import { log } from "#app/utils/cli";
import { readRawEnv } from "#app/utils/processEnv";
import { installFromNpmTarball } from "#app/utils/setup/install";
import { getDevDependencyVersion } from "#app/utils/setup/version";

// ── config ─────────────────────────────────────────────────────────────────────

export type OpenCodeConfig = {
  mcp?: Record<string, unknown>;
  permission?: Record<string, unknown>;
  provider?: Record<string, unknown>;
  agent?: Record<string, unknown>;
  experimental?: Record<string, unknown>;
  model?: string;
  enabled_providers?: string[];
  [key: string]: unknown;
};

/**
 * Build the `provider.google.models[id].options` map that pins every direct-Google
 * Gemini alias to `thinkingLevel: "high"`. Sourced from the model registry so
 * adding/renaming a Google alias in `action/models.ts` flows through automatically.
 */
/**
 * Providers whose endpoint a BYOK run can re-point at a customer gateway, and
 * the env var that does it. Deliberately a short explicit map: `openai-compatible`
 * already owns its endpoint, and Bedrock/Vertex authenticate against a cloud SDK
 * rather than a URL. models.dev declares no base-URL env var for either of
 * these, so nothing reads them on opencode's side on its own.
 */
const PROVIDER_GATEWAY_URL_ENV: Record<string, string> = {
  anthropic: "ANTHROPIC_BASE_URL",
  openai: "OPENAI_BASE_URL",
};

/**
 * What each opencode SDK joins onto `options.baseURL`, reconciled against the
 * env var's own convention. `@ai-sdk/anthropic` posts to `${baseURL}/messages`,
 * but `ANTHROPIC_BASE_URL` is a bare host (claude-code and Anthropic's SDKs
 * append `/v1/messages` themselves), so the `/v1` is restored here or the
 * gateway answers 404. `@ai-sdk/openai` posts to `${baseURL}/responses`, which
 * the `/v1`-inclusive `OPENAI_BASE_URL` convention already satisfies.
 */
const OPENCODE_GATEWAY_PATH: Record<string, string> = { anthropic: "/v1" };

/**
 * Customer-gateway block for OPENCODE_CONFIG_CONTENT. opencode resolves a
 * provider's endpoint as `options.baseURL ?? model.api.url`, so a config
 * override is the only lever that re-points one. Declares no `npm` and no
 * models: the native provider and its catalog metadata stay as they are, and
 * only the host changes. `{}` when unset so the caller can spread it
 * unconditionally.
 *
 * `anthropic/*` normally never reaches opencode — `resolveAgent` routes it to
 * claude-code, which reads ANTHROPIC_BASE_URL natively — but keying off the
 * model rather than the harness keeps it right under `ARKWARDEN_AGENT=opencode`.
 */
export function providerGatewayOverride(
  model: string | undefined,
): Record<string, { options: { baseURL: string } }> {
  const slashIndex = model?.indexOf("/") ?? -1;
  if (!model || slashIndex <= 0) return {};
  const provider = model.slice(0, slashIndex);
  const envVar = PROVIDER_GATEWAY_URL_ENV[provider];
  // a trailing slash doubles up against the path opencode joins onto it
  const gatewayUrl = envVar ? readRawEnv(envVar)?.trim().replace(/\/$/, "") : undefined;
  if (!gatewayUrl) return {};
  // a URL that already carries the path (the OPENAI_BASE_URL habit) keeps it once
  const path = OPENCODE_GATEWAY_PATH[provider] ?? "";
  const baseURL = path && gatewayUrl.endsWith(path) ? gatewayUrl : `${gatewayUrl}${path}`;
  return { [provider]: { options: { baseURL } } };
}

export function geminiHighThinkingOverrides(): Record<string, { options: object }> {
  return Object.fromEntries(
    modelAliases
      .filter((a) => a.provider === "google")
      .map((a) => [
        a.resolve.replace(/^google\//, ""),
        { options: { thinkingConfig: { thinkingLevel: "high" } } },
      ]),
  );
}

/**
 * Can this run's requests reach OpenCode Zen (or Go)? Those gateways refuse a request
 * whose tool list lacks the native `bash`, so the tool has to stay listed there, though
 * the gate plugin never lets it run. Everywhere else a listed-but-refused `bash` only
 * invites the model to try it and waste a turn, so it is left out.
 *
 * `undefined` is a run opencode picks the model for itself, which may land on Zen.
 */
export function reachesOpenCodeGateway(model: string | undefined): boolean {
  return model === undefined || model.startsWith("opencode/") || model.startsWith("opencode-go/");
}

/**
 * Read-only `loupe` subagent for lens-based review. Non-mutative +
 * non-recursive — enforced by the system prompt in reviewer.ts.
 *
 * Per-subagent `model:` override is driven by the registry in
 * `action/models.ts` via each alias's `subagentModel` field. Currently wired:
 * Anthropic opus → sonnet, OpenAI gpt-pro → gpt and gpt → gpt-5.4, Google
 * gemini-pro → gemini-flash. Other providers inherit (no override).
 */
export function buildReviewerAgentConfig(
  orchestratorModel: string | undefined,
): Record<string, unknown> {
  const overrides = deriveSubagentModels(orchestratorModel);
  return {
    [REVIEWER_AGENT_NAME]: {
      description: REVIEWER_AGENT_DESCRIPTION,
      mode: "subagent",
      prompt: REVIEWER_SYSTEM_PROMPT,
      ...(overrides.reviewer !== undefined ? { model: overrides.reviewer } : {}),
    },
  };
}

// ── install ────────────────────────────────────────────────────────────────────

/**
 * Install the opencode-ai npm tarball and return the path to the executable.
 *
 * The bin path differs by version: v1.4.x and earlier shipped `bin/opencode`;
 * v1.14+ renames the platform-specific binary to `bin/opencode.exe` for every
 * OS via the postinstall script. Callers pass the binPath that matches their
 * pinned version so a v1↔v2 swap can't silently install the wrong file.
 */
export async function installOpencodeCli(params: { binPath: string }): Promise<string> {
  return await installFromNpmTarball({
    packageName: "opencode-ai",
    version: getDevDependencyVersion("opencode-ai"),
    executablePath: params.binPath,
    installDependencies: true,
  });
}

// ── model auto-select fallback ──────────────────────────────────────────────────
//
// steps 1–2 of model resolution (ARKWARDEN_MODEL env, slug resolution) happen
// in resolveModel() in utils/agent.ts before the agent runs. this is step 3:
// auto-select using the authorized model set captured in main.ts via
// `opencode models` introspection.

const AUTO_SELECT_WARNING = `select a model explicitly in the ${PRODUCT_NAME} console (https://${PRIMARY_DOMAIN}/console) to avoid this.`;

/** The curated alias auto-select picks, with no logging and no side effect; undefined when none is servable. */
function pickAutoSelectAlias(): (typeof modelAliases)[number] | undefined {
  const authorized = getAuthorizedModels();
  // skip hidden aliases (internal subagent-tier targets like opencode/gpt-5.4)
  // and fallback aliases (deprecated or temporarily unavailable — they must
  // resolve through to their replacement, never run as-is). mirrors the
  // selectable-list filter in the Cloud's ModelSelector. `routing` joins the
  // filter because a routing alias resolves to a bare `bedrock`/`vertex`
  // sentinel only resolveModel can expand.
  //
  // `opencode models` lists a provider's catalog whether or not the run holds
  // that provider's credential, so `authorized` alone is not "servable": a
  // preferred OpenCode Zen alias won auto-select on repos with 43 working
  // OpenRouter models and then died at session start with `No provider
  // available` (upstream #1077). require the credential too — a model with no
  // declared env var stays eligible, so this only excludes candidates we can
  // already see we cannot serve.
  const selectable = modelAliases.filter((a) => !a.hidden && !a.fallback && !a.routing);
  const servable = selectable.filter((a) => {
    // `getOpenCodeEnvVars`, not `getModelEnvVars`: a Claude subscription token
    // is an Anthropic credential but not one OPENCODE can present, so counting
    // it here would pin a Claude model on a subscription-only account and hand
    // it to a harness that dies on `Model not found`.
    const envVars = getOpenCodeEnvVars(a.resolve);
    return envVars.length === 0 || envVars.some((name) => readRawEnv(name));
  });
  const pick = (list: typeof servable) => list.find((a) => a.preferred) ?? list[0];
  // a catalog hit is the better evidence, but `opencode models` can exit 0
  // having printed only an alphabetical PREFIX of its catalog (upstream #1109),
  // so an absent alias is not proof we cannot serve it — same rescue
  // validateAgentApiKey applies. no empty-catalog arm is needed:
  // validateAgentApiKey throws on an empty `authorized` before the agent starts.
  return pick(servable.filter((a) => authorized.has(a.resolve))) ?? pick(servable);
}

/**
 * Would a run with no configured model be served by a free hosted model? True when auto-select picks
 * a free alias, and when it picks none (OpenCode then chooses for itself, which with no credential is
 * its free model). The run's model gate asks this before the agent starts.
 */
export function autoSelectsFreeModel(): boolean {
  const alias = pickAutoSelectAlias();
  return alias === undefined || alias.isFree === true;
}

export function autoSelectModel(): string | undefined {
  const authorized = getAuthorizedModels();
  const match = pickAutoSelectAlias();
  if (match) {
    log.info(
      `» model: ${match.resolve} (auto-selected${match.preferred ? " — preferred" : ""} curated match)`,
    );
    log.warning(`» model auto-selected. ${AUTO_SELECT_WARNING}`);
    return match.resolve;
  }
  log.info(
    `» opencode has ${authorized.size} models but none match curated aliases and none hold a credential — letting OpenCode auto-select: ${[...authorized].join(", ")}`,
  );

  log.warning(`» no model resolved. letting OpenCode auto-select. ${AUTO_SELECT_WARNING}`);
  return undefined;
}
