import { autoSelectsFreeModel } from "#app/agents/opencodeShared";
import type { Agent } from "#app/agents/shared";
import { PRODUCT_NAME } from "#app/brand";
import type { ToolState } from "#app/toolState";
import {
  FreeModelNotAllowedError,
  freeModelNotice,
  isFreeHostedModel,
} from "#app/utils/agent/freeModelPolicy";
import { resolveRunModel } from "#app/utils/agent/modelResolver";
import { materializeVertexCredentials, type VertexCredentials } from "#app/utils/agent/vertex";
import { log } from "#app/utils/cli";
import type { RunContextData } from "#app/utils/cloud/runContextData";
import type { ResolvedPayload } from "#app/utils/config/payload";

/**
 * Phase 2 of the run — decide which model and harness this run gets, and
 * materialize the credentials that decision needs.
 *
 * One call to {@link resolveRunModel} carries the whole routing pipeline (BYOK
 * gate → managed EU proxy overlay → env patch → api-key validation) and
 * may throw a `BillingError` before any agent runs; this phase adds the
 * run-scoped bookkeeping around it: surfacing the routing warnings, recording a
 * free-model fallback on the tool state so the report can say so, materializing
 * the Vertex service-account file when the route needs one, and stamping the
 * EFFECTIVE model onto `toolState.model` — `payload.model` is just the stored
 * slug, often undefined when the agent auto-selects.
 *
 * Ordering inside the phase is load-bearing: Vertex credentials are
 * materialized only after routing succeeds, so a routing throw leaves nothing
 * on disk to clean up — which is why `main()` assigns its `vertexCredentials`
 * (the handle its `finally` cleans) from this phase's RETURN value rather than
 * through a mutable handle: the only statement that creates the secret is the
 * last one that can fail.
 */
export type RoutedModel = {
  agent: Agent;
  /** The concrete model id, or undefined when the harness auto-selects. */
  resolvedModel: string | undefined;
  /** The slug to surface in footers/logs; undefined → auto-select. */
  effectiveSlug: string | undefined;
  /** Set only on a Vertex route with a service-account blob in the env —
   *  `main()`'s `finally` owns the cleanup. */
  vertexCredentials: VertexCredentials | undefined;
};

export async function resolveModelAndAuth(params: {
  payload: ResolvedPayload;
  runContext: RunContextData;
  authorizedModels: Set<string>;
  toolState: ToolState;
}): Promise<RoutedModel> {
  const { payload, runContext, toolState } = params;

  // Resolve the model + auth in one call: BYOK gate → managed EU proxy
  // overlay → env patch → api-key validation. Surfaces a BillingError if the org
  // has no payment method; keeps the free fallback if the proxy isn't live.
  const routed = await resolveRunModel({
    slug: payload.model,
    plan: runContext.plan,
    credential: runContext.apiToken,
    authorized: params.authorizedModels,
    repo: { owner: runContext.repo.owner, name: runContext.repo.name },
  });
  // The free fallback engaged and the run-context request kept failing: the org's plan is
  // unknown, and the org may be pay-as-you-go with a managed model it chose. Moving it to a free
  // third-party model on one outage is not a degradation it agreed to, so the run stops.
  if (routed.fallback && runContext.cloudUnreachable) {
    throw new Error(
      `${PRODUCT_NAME} Cloud could not be reached after retries, so this run's plan is unknown and it is not moved to the free fallback model (${routed.fallback.to}). Run it again once ${PRODUCT_NAME} Cloud is reachable, or give it a provider key of your own.`,
    );
  }
  // A free hosted model is a third party that receives the prompt and the Terraform. Where the
  // repository is private (or unknown) or Cloud-connected it serves a run only when the workflow
  // said so. Every way a run lands on one is covered: the fallback (a pinned model with no key, or
  // a free-tier org with none), auto-select with nothing better to pick, and a model the run named.
  const named =
    !routed.fallback && routed.model !== undefined && isFreeHostedModel(routed.model)
      ? routed.model
      : undefined;
  const usesFreeModel =
    routed.fallback !== undefined ||
    named !== undefined ||
    (routed.model === undefined && routed.agent.name === "opencode" && autoSelectsFreeModel());
  const policy = toolState.freeModelPolicy ?? { allowed: false as const, why: "private" as const };
  if (usesFreeModel && !policy.allowed) {
    throw new FreeModelNotAllowedError(policy, routed.fallback?.from, named);
  }
  if (usesFreeModel) log.warning(freeModelNotice(routed.model));
  for (const warning of routed.warnings) {
    log.warning(warning);
  }
  if (routed.fallback) {
    toolState.modelFallback = { from: routed.fallback.from };
  }

  const resolvedModel = routed.model;
  const effectiveSlug = routed.effectiveSlug;

  const vertexCredentials = materializeVertexCredentials({ model: resolvedModel });

  // surface the effective model in comment/review footers. payload.model is
  // just the stored slug (often undefined when the agent auto-selects).
  toolState.model = resolvedModel ?? effectiveSlug;
  // the harness and whose credential serves the model, for the Cloud report
  toolState.harness = routed.agent.name;
  toolState.modelSource = routed.modelSource;

  return { agent: routed.agent, resolvedModel, effectiveSlug, vertexCredentials };
}
