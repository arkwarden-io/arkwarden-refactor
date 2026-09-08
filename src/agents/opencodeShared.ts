// Shared helpers for the OpenCode agent harness (`./opencode.ts`). Pure config
// / model-registry / install glue — nothing here touches the SDK event loop.
// Kept as a separate module so this config surface stays unit-testable in
// isolation (see `./opencodeShared.test.ts`).

import { getModelEnvVars, modelAliases } from "@infraweaver-io/models/catalog";
import { REVIEWER_AGENT_NAME, REVIEWER_SYSTEM_PROMPT } from "#app/agents/reviewer";
import { deriveSubagentModels } from "#app/agents/subagentModels";
import { PRIMARY_DOMAIN, PRODUCT_NAME } from "#app/brand";
import { getAuthorizedModels } from "#app/utils/agent/openCodeModels";
import { log } from "#app/utils/cli";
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
      description:
        "Read-only review subagent for lens-based code review (correctness, security, billing-subsystem, etc.). " +
        "Reads only — no writes, no state-changing shell or MCP calls, no nested subagent dispatch.",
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
// steps 1–2 of model resolution (INFRAWEAVER_MODEL env, slug resolution) happen
// in resolveModel() in utils/agent.ts before the agent runs. this is step 3:
// auto-select using the authorized model set captured in main.ts via
// `opencode models` introspection.

const AUTO_SELECT_WARNING = `select a model explicitly in the ${PRODUCT_NAME} console (https://${PRIMARY_DOMAIN}/console) to avoid this.`;

export function autoSelectModel(): string | undefined {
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
    const envVars = getModelEnvVars(a.resolve);
    return envVars.length === 0 || envVars.some((name) => process.env[name]);
  });
  const pick = (list: typeof servable) => list.find((a) => a.preferred) ?? list[0];
  // a catalog hit is the better evidence, but `opencode models` can exit 0
  // having printed only an alphabetical PREFIX of its catalog (upstream #1109),
  // so an absent alias is not proof we cannot serve it — same rescue
  // validateAgentApiKey applies. no empty-catalog arm is needed:
  // validateAgentApiKey throws on an empty `authorized` before the agent starts.
  const match = pick(servable.filter((a) => authorized.has(a.resolve))) ?? pick(servable);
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
