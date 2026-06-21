import type { Agent } from "#app/agents/index";
import type { ModelGateResult } from "#app/utils/agent";
import { apiFetch } from "#app/utils/apiFetch";
import { BillingError } from "#app/utils/billingErrors";
import type { AccountPlan } from "#app/utils/runContext";

/**
 * Managed-model routing (the engine half of Phase D). On a PAYG plan with no BYO
 * provider key, instead of the free fallback the engine mints a short-lived proxy
 * token from the Cloud (`POST /api/proxy-token`) and points the Anthropic-compatible
 * harness at the returned EU Bedrock proxy endpoint. The proxy meters usage out of
 * band (`/api/proxy-usage`) — the engine never bills.
 *
 * Pure/injectable so the mint classification + the route decision unit-test without
 * the Cloud or the heavy agent harness. `applyManagedProxy` takes `resolveAgent`
 * injected (and only type-imports the agent types) to stay out of that import graph.
 */

// The Anthropic CLI / Claude Code harness reads these to route through a gateway:
// a base URL + a bearer token. NOT CLAUDE_CODE_USE_BEDROCK — the proxy speaks the
// Anthropic Messages API, not the Bedrock wire format.
const PROXY_BASE_URL_ENV = "ANTHROPIC_BASE_URL";
const PROXY_AUTH_TOKEN_ENV = "ANTHROPIC_AUTH_TOKEN";

export type ProxyMintResult =
  | { ok: true; token: string; endpoint: string }
  | { ok: false; reason: "requires_card" | "unconfigured" | "transient" };

/** Classify a `/api/proxy-token` response. Pure given the status + parsed body. */
export function classifyProxyMint(
  status: number,
  body: { token?: unknown; endpoint?: unknown } | null,
): ProxyMintResult {
  if (
    status === 200 &&
    body &&
    typeof body.token === "string" &&
    typeof body.endpoint === "string"
  ) {
    return { ok: true, token: body.token, endpoint: body.endpoint };
  }
  // 402 = router_requires_card (no payment method); 501 = proxy not deployed yet.
  if (status === 402) return { ok: false, reason: "requires_card" };
  if (status === 501) return { ok: false, reason: "unconfigured" };
  return { ok: false, reason: "transient" };
}

/** The env that points the Anthropic-compatible harness at the managed proxy. Pure. */
export function managedProxyEnv(token: string, endpoint: string): Record<string, string> {
  return { [PROXY_BASE_URL_ENV]: endpoint, [PROXY_AUTH_TOKEN_ENV]: token };
}

function setProcessEnv(env: Record<string, string>): void {
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
}

/** Mint a managed-model proxy token from the Cloud. Never throws — network/parse
 *  failures classify as `transient` so the caller can fall back to the free model. */
export async function mintProxyToken(opts: {
  credential: string;
  model?: string | undefined;
  fetchImpl?: typeof apiFetch;
}): Promise<ProxyMintResult> {
  const doFetch = opts.fetchImpl ?? apiFetch;
  try {
    const res = await doFetch({
      path: "/api/proxy-token",
      method: "POST",
      headers: { Authorization: `Bearer ${opts.credential}`, "content-type": "application/json" },
      body: JSON.stringify(opts.model ? { model: opts.model } : {}),
    });
    let body: { token?: unknown; endpoint?: unknown } | null = null;
    try {
      body = (await res.json()) as { token?: unknown; endpoint?: unknown };
    } catch {
      body = null;
    }
    return classifyProxyMint(res.status, body);
  } catch {
    return { ok: false, reason: "transient" };
  }
}

/**
 * Adjust the model gate for the managed path. A no-op unless the free fallback
 * engaged (no BYO key) AND the org is on PAYG. On a successful mint it sets the
 * proxy env and routes the originally-requested model through the proxy; a
 * `requires_card` mint surfaces a `BillingError`; `unconfigured`/`transient` keep
 * the free fallback the gate already chose.
 */
export async function applyManagedProxy(input: {
  gate: ModelGateResult;
  plan: AccountPlan;
  credential: string;
  resolveAgent: (ctx: { model?: string | undefined }) => Agent;
  mint?: typeof mintProxyToken;
  setEnv?: (env: Record<string, string>) => void;
}): Promise<ModelGateResult> {
  const { gate } = input;
  if (!gate.fallback || input.plan !== "payg" || !input.credential) return gate;

  const mintFn = input.mint ?? mintProxyToken;
  const result = await mintFn({ credential: input.credential, model: gate.fallback.from });

  if (result.ok) {
    (input.setEnv ?? setProcessEnv)(managedProxyEnv(result.token, result.endpoint));
    const model = gate.fallback.from;
    return {
      model,
      effectiveSlug: model,
      agent: input.resolveAgent({ model }),
      warnings: [
        `» routing ${model} through the managed EU Bedrock proxy (no BYO key on a PAYG plan)`,
      ],
      validate: false,
    };
  }

  if (result.reason === "requires_card") {
    throw new BillingError("Managed models require a payment method on this organisation.", {
      code: "router_requires_card",
    });
  }

  return {
    ...gate,
    warnings: [
      ...gate.warnings,
      `» managed-model proxy ${result.reason}; using the free fallback model`,
    ],
  };
}
