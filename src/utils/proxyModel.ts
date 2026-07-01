import * as core from "@actions/core";

import type { Agent } from "#app/agents/index";
import { type ModelGateResult, resolveModelWithGating } from "#app/utils/agent";
import { apiFetch } from "#app/utils/apiFetch";
import { BillingError } from "#app/utils/billingErrors";
import { resolveModelSlug } from "#app/models";
import { registerSecret } from "#app/utils/redact";
import type { AccountPlan } from "#app/utils/runContext";

/**
 * Managed-model routing (the engine half of Phase D). On a PAYG plan with no BYO
 * provider key, instead of the free fallback the engine mints a short-lived proxy
 * token from the Cloud (`POST /api/proxy-token`) and points the Anthropic-compatible
 * harness at the returned EU Bedrock proxy endpoint. The proxy meters usage out of
 * band (`/api/proxy-usage`) — the engine never bills.
 *
 * `resolveEffectiveModel` is the single entry point: it composes the BYOK model gate
 * with the managed-proxy decision and returns a complete `RoutedModel` — including the
 * env patch the caller must apply (`envToApply`) rather than mutating `process.env`
 * from inside, so the routing decision is fully described by its return value.
 */

// The Anthropic CLI / Claude Code harness reads these to route through a gateway:
// a base URL + a bearer token. NOT CLAUDE_CODE_USE_BEDROCK — the proxy speaks the
// Anthropic Messages API, not the Bedrock wire format.
const PROXY_BASE_URL_ENV = "ANTHROPIC_BASE_URL";
const PROXY_AUTH_TOKEN_ENV = "ANTHROPIC_AUTH_TOKEN";

/** A resolved model decision plus the env patch (if any) the caller must apply to
 *  route the run. `envToApply` is set only when the managed proxy engaged. */
export type RoutedModel = ModelGateResult & { envToApply?: Record<string, string> };

export type ProxyMintResult =
  | { ok: true; token: string; endpoint: string }
  | { ok: false; reason: "requires_card" | "requires_upgrade" | "unconfigured" | "transient" };

/**
 * The proxy `endpoint` becomes `ANTHROPIC_BASE_URL` and receives the bearer on every
 * model call, so it must be a well-formed **https** URL — never cleartext. It comes
 * from the authenticated Cloud (not directly attacker-controlled), but a
 * compromised/misconfigured Cloud response could otherwise redirect the proxy token.
 * Operators can additionally pin exact hosts via `TERRAMEND_MODEL_PROXY_ALLOWED_HOSTS`
 * (comma-separated); unset = trust any https host the Cloud returns.
 */
export function isSafeProxyEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  const pinned = (process.env.TERRAMEND_MODEL_PROXY_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return pinned.length === 0 || pinned.includes(url.hostname.toLowerCase());
}

/** Classify a `/api/proxy-token` response. Pure given the status + parsed body
 *  (aside from the optional `TERRAMEND_MODEL_PROXY_ALLOWED_HOSTS` host pin). */
export function classifyProxyMint(
  status: number,
  body: { token?: unknown; endpoint?: unknown } | null,
): ProxyMintResult {
  if (
    status === 200 &&
    body &&
    typeof body.token === "string" &&
    typeof body.endpoint === "string" &&
    // refuse to route the bearer to a cleartext / malformed / non-allowlisted host.
    isSafeProxyEndpoint(body.endpoint)
  ) {
    return { ok: true, token: body.token, endpoint: body.endpoint };
  }
  // 402 = router_requires_card (no payment method); 403 = the requested managed
  // model needs a higher plan (Opus / Sonnet run on OSS + Team, Claude Fable is
  // Enterprise); 501 = proxy not deployed yet.
  if (status === 402) return { ok: false, reason: "requires_card" };
  if (status === 403) return { ok: false, reason: "requires_upgrade" };
  if (status === 501) return { ok: false, reason: "unconfigured" };
  return { ok: false, reason: "transient" };
}

/** The env that points the Anthropic-compatible harness at the managed proxy. Pure. */
export function managedProxyEnv(token: string, endpoint: string): Record<string, string> {
  return { [PROXY_BASE_URL_ENV]: endpoint, [PROXY_AUTH_TOKEN_ENV]: token };
}

/** Apply a model-routing env patch to the process. The one place env is mutated, and
 *  the caller does it explicitly with a value it can see (no hidden side effect). */
export function applyModelEnv(env: Record<string, string>): void {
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
    const result = classifyProxyMint(res.status, body);
    // register the minted `tmpx_` proxy token for log masking the moment we
    // receive it — exactly like every other bearer the engine handles (gitAuth,
    // token.ts, payload.ts). It is about to be placed in `ANTHROPIC_AUTH_TOKEN`
    // (managedProxyEnv → applyModelEnv); GitHub only masks REGISTERED secrets, so
    // without this any later env dump / error line would print it in cleartext.
    // also register it with the sink-independent redactor so it's masked on the
    // stderr / local sinks `core.setSecret` doesn't cover.
    if (result.ok) {
      core.setSecret(result.token);
      registerSecret(result.token);
    }
    return result;
  } catch {
    return { ok: false, reason: "transient" };
  }
}

/**
 * Resolve the effective model + auth for this run in one call: the BYOK model gate
 * (resolve slug → pick harness → free-fallback decision), then the managed-proxy
 * overlay. Returns a `RoutedModel` whose `envToApply` (when set) the caller applies
 * with {@link applyModelEnv}. Throws the actionable authorized-model list on an
 * unavailable model, or a `BillingError` when the managed path needs a payment method.
 */
export async function resolveEffectiveModel(input: {
  slug?: string | undefined;
  plan: AccountPlan;
  credential: string;
  authorized: Set<string>;
  resolveAgent: (ctx: { model?: string | undefined }) => Agent;
  mint?: typeof mintProxyToken;
}): Promise<RoutedModel> {
  return applyManagedProxy({
    gate: resolveModelWithGating({ slug: input.slug, authorized: input.authorized }),
    plan: input.plan,
    credential: input.credential,
    resolveAgent: input.resolveAgent,
    ...(input.slug ? { slug: input.slug } : {}),
    ...(input.mint ? { mint: input.mint } : {}),
  });
}

/**
 * The model the managed EU Bedrock proxy should serve for this run. The managed
 * gateway is Anthropic-on-Bedrock, and unlike a BYOK key it can serve the whole
 * Claude family — including Claude Fable, which the BYOK catalog deprecates to Opus
 * (many BYOK Anthropic keys can't invoke Fable). So for an `anthropic/*` selection
 * we mint for the slug's *undeprecated* resolve (e.g. `anthropic/claude-fable`
 * stays Fable) rather than the fallback-collapsed model the BYOK gate produced.
 * Non-Anthropic selections keep the gate's resolved model (the proxy maps anything
 * else to its default Claude model anyway). Returns undefined when there is no
 * usable Anthropic override, so the caller keeps `gate.fallback.from`.
 */
export function managedProxyModel(slug: string | undefined): string | undefined {
  if (!slug || !slug.startsWith("anthropic/")) return undefined;
  return resolveModelSlug(slug);
}

/**
 * Overlay the managed proxy onto a model gate. A no-op (returns the gate unchanged)
 * unless the free fallback engaged (no BYO key) AND the org is on PAYG. On a
 * successful mint it routes the originally-requested model through the proxy and sets
 * `envToApply`; a `requires_card` mint surfaces a `BillingError`;
 * `unconfigured`/`transient` keep the free fallback the gate already chose.
 */
export async function applyManagedProxy(input: {
  gate: ModelGateResult;
  plan: AccountPlan;
  credential: string;
  resolveAgent: (ctx: { model?: string | undefined }) => Agent;
  /** the originally-requested model slug (before BYOK fallback), when known */
  slug?: string | undefined;
  mint?: typeof mintProxyToken;
}): Promise<RoutedModel> {
  const { gate } = input;
  if (!gate.fallback || input.plan !== "payg" || !input.credential) return gate;

  // Prefer the user's chosen managed Claude model (Fable survives here) over the
  // BYOK fallback-collapsed model — see {@link managedProxyModel}.
  const requested = managedProxyModel(input.slug) ?? gate.fallback.from;
  const mintFn = input.mint ?? mintProxyToken;
  const result = await mintFn({ credential: input.credential, model: requested });

  if (result.ok) {
    const model = requested;
    return {
      model,
      effectiveSlug: model,
      agent: input.resolveAgent({ model }),
      warnings: [
        `» routing ${model} through the managed EU Bedrock proxy (no BYO key on a PAYG plan)`,
      ],
      validate: false,
      envToApply: managedProxyEnv(result.token, result.endpoint),
    };
  }

  if (result.reason === "requires_card") {
    throw new BillingError("Managed models require a payment method on this organisation.", {
      code: "router_requires_card",
    });
  }

  if (result.reason === "requires_upgrade") {
    throw new BillingError(
      `The managed model ${requested} needs a higher plan — Claude Opus and Sonnet run on OSS + Team, ` +
        `Claude Fable is on Enterprise. Upgrade, or pick a managed model your plan includes.`,
      { code: "router_requires_upgrade" },
    );
  }

  return {
    ...gate,
    warnings: [
      ...gate.warnings,
      `» managed-model proxy ${result.reason}; using the free fallback model`,
    ],
  };
}
