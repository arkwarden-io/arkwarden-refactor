import type { ModelSource } from "@arkwarden/report-contract/enums";
import type { Agent } from "#app/agents/index";
import { resolveAgent, resolveModelWithGating } from "#app/utils/agent/agent";
import { validateAgentApiKey } from "#app/utils/agent/apiKeys";
import { installCodexAuth } from "#app/utils/agent/codexHome";
import {
  captureAuthorizedModels,
  captureBaselineModels,
  getAuthorizedModels,
} from "#app/utils/agent/openCodeModels";
import { applyManagedProxy, applyModelEnv, type ProxyMint } from "#app/utils/agent/proxyModel";
import type { AccountPlan } from "#app/utils/cloud/runContext";

/**
 * The single owner of the model decision. "Which model runs, on which harness,
 * with what auth" used to be smeared across main.ts and four utils; the two
 * entry points here are the whole story:
 *
 *   1. {@link captureModelAuthority} — the ordered BYOK-authority capture
 *      (baseline → Codex auth.json → authorized set), returned as an explicit
 *      value instead of hidden module state the caller must remember to
 *      sequence correctly.
 *   2. {@link resolveRunModel} — BYOK gate → managed-proxy overlay → env
 *      patch → api-key validation, returning the routed model + harness.
 *
 * The building blocks stay where they are (catalog in models.ts, gate in
 * agent.ts, proxy overlay in proxyModel.ts); this module owns their
 * composition and ordering.
 */

/**
 * Capture the BYOK model authority in the one order that is correct:
 * the BASELINE set (what OpenCode can route from the runner's pre-existing
 * env alone) must be snapshotted BEFORE Codex auth.json is materialized, and
 * the AUTHORIZED set after — their diff is the Codex credential's
 * contribution, logged by the capture. Returns the authorized set, the
 * authoritative input for {@link resolveRunModel}.
 */
export function captureModelAuthority(opencodeCliPath: string): Set<string> {
  captureBaselineModels(opencodeCliPath);
  installCodexAuth();
  captureAuthorizedModels(opencodeCliPath);
  return getAuthorizedModels();
}

export interface RoutedRunModel {
  /** the effective model that will run (post-fallback); undefined → auto-select */
  model: string | undefined;
  /** the slug to surface in footers/logs */
  effectiveSlug: string | undefined;
  /** the harness resolved for the effective model */
  agent: Agent;
  /** set only when the free safety-net fallback engaged */
  fallback?: { from: string; to: string };
  /** operator warnings for the caller to log */
  warnings: string[];
  /** whose credential serves the model; absent when no model is named or the run chose the free model */
  modelSource?: ModelSource;
}

/**
 * Resolve the model + auth for this run in one call: the BYOK gate (resolve
 * slug → pick harness → free-fallback decision), the managed EU proxy
 * overlay (a no-op unless PAYG with no BYO key), the env patch the routing
 * needs, and the api-key validation the gate asks for. Throws the actionable
 * authorized-model list on an unavailable model, a `BillingError` when the
 * managed path needs a payment method, and the missing-key error when
 * validation fails — all before any agent runs.
 */
export async function resolveRunModel(input: {
  slug: string | undefined;
  plan: AccountPlan;
  credential: string;
  authorized: Set<string>;
  repo: { owner: string; name: string };
  mint?: ProxyMint;
}): Promise<RoutedRunModel> {
  const routed = await applyManagedProxy({
    gate: resolveModelWithGating({ slug: input.slug, authorized: input.authorized }),
    plan: input.plan,
    credential: input.credential,
    resolveAgent,
    ...(input.slug ? { slug: input.slug } : {}),
    ...(input.mint ? { mint: input.mint } : {}),
  });

  if (routed.envToApply) {
    applyModelEnv(routed.envToApply);
  }

  if (routed.validate) {
    validateAgentApiKey({
      agent: routed.agent,
      model: routed.model ?? routed.effectiveSlug,
      authorized: input.authorized,
      owner: input.repo.owner,
      name: input.repo.name,
    });
  }

  return {
    model: routed.model,
    effectiveSlug: routed.effectiveSlug,
    agent: routed.agent,
    warnings: routed.warnings,
    ...(routed.fallback ? { fallback: routed.fallback } : {}),
    ...(routed.modelSource ? { modelSource: routed.modelSource } : {}),
  };
}
