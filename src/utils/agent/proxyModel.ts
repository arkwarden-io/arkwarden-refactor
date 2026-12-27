import * as core from "@actions/core";
import { isTransientServerError, parseRetryAfter, retry } from "@arkwarden/core/retry";
import { resolveModelSlug } from "@arkwarden/models/catalog";
import type { Agent } from "#app/agents/index";
import { PRODUCT_NAME } from "#app/brand";
import type { ModelGateResult } from "#app/utils/agent/agent";
import { isGatewayModelId } from "#app/utils/agent/gatewayModels";
import { apiFetch } from "#app/utils/cloud/apiFetch";
import { BillingError } from "#app/utils/cloud/billingErrors";
import type { AccountPlan } from "#app/utils/cloud/runContext";
import { cloudEnv, setEnvVar } from "#app/utils/processEnv";
import { registerSecret } from "#app/utils/redact";
import { STARTUP_RETRY_DELAYS_MS } from "#app/utils/startupRetry";

/**
 * Managed-model routing (the engine half of Phase D). On a PAYG plan with no BYO
 * provider key, instead of the free fallback the engine mints a short-lived proxy
 * token from the Cloud (`POST /api/proxy-token`) and points the Anthropic-compatible
 * harness at the returned EU proxy endpoint (Vercel AI Gateway behind it). The proxy meters usage out of
 * band (`/api/proxy-usage`) — the engine never bills.
 *
 * `applyManagedProxy` overlays this decision onto a BYOK model gate and returns a
 * complete `RoutedModel` — including the env patch the caller must apply
 * (`envToApply`) rather than mutating `process.env` from inside, so the routing
 * decision is fully described by its return value. The composition with the gate
 * and validation lives in modelResolver.ts (`resolveRunModel`).
 */

// The Anthropic CLI / Claude Code harness reads these to route through a gateway:
// a base URL + a bearer token. NOT CLAUDE_CODE_USE_BEDROCK — the proxy speaks the
// Anthropic Messages API, not the Bedrock wire format.
const PROXY_BASE_URL_ENV = "ANTHROPIC_BASE_URL";
const PROXY_AUTH_TOKEN_ENV = "ANTHROPIC_AUTH_TOKEN";

/** A resolved model decision plus the env patch (if any) the caller must apply to
 *  route the run. `envToApply` is set only when the managed proxy engaged. */
export type RoutedModel = ModelGateResult & {
  envToApply?: Record<string, string>;
};

export type ProxyMintResult =
  | {
      ok: true;
      token: string;
      endpoint: string;
      /** When the token stops verifying (epoch ms), from the mint's `expires_at`. Absent when the
       *  Cloud did not send a readable one. */
      expiresAtMs?: number;
      /** The factor the Cloud says a run's reported cost is metered at (the mint's `cost_scale`).
       *  Opaque data: the engine applies it and never derives it. Absent when the Cloud sent none. */
      costScale?: number;
      /** The model the Cloud resolved the request to (the mint's `model`), the specifier to run.
       *  Present on a gateway model; absent when the Cloud sent none. */
      model?: string;
    }
  | {
      ok: false;
      reason:
        | "requires_card"
        | "requires_upgrade"
        | "unconfigured"
        | "model_unavailable"
        | "model_not_in_zone"
        | "prepaid_repo_limit"
        | "transient";
      /** The Cloud's own `code` and `message` on a billing stop, when it sent them. They say which
       *  stop this is (balance empty, cap reached, card needed, plan, unused tokens), so they are
       *  carried to the user instead of one fixed sentence per status. */
      cloudCode?: string;
      cloudMessage?: string;
    };

/**
 * The proxy `endpoint` becomes `ANTHROPIC_BASE_URL` and receives the bearer on every
 * model call, so it must be a well-formed **https** URL — never cleartext. It comes
 * from the authenticated Cloud (not directly attacker-controlled), but a
 * compromised/misconfigured Cloud response could otherwise redirect the proxy token.
 * Operators can additionally pin exact hosts via `ARKWARDEN_MODEL_PROXY_ALLOWED_HOSTS`
 * (comma-separated); unset = trust any https host the Cloud returns.
 */
function isSafeProxyEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  const pinned = (cloudEnv.ARKWARDEN_MODEL_PROXY_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return pinned.length === 0 || pinned.includes(url.hostname.toLowerCase());
}

/** The mint's `expires_at` (an ISO timestamp) as epoch ms, or undefined when absent or unreadable. */
function parseExpiry(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

/** The mint's `cost_scale` as a usable factor, or undefined when absent or not a finite positive number. */
function parseCostScale(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

/** The Cloud's `code` and `message` from a refusal body, each only when it is a non-empty string. */
function cloudBillingFields(body: { code?: unknown; message?: unknown } | null): {
  cloudCode?: string;
  cloudMessage?: string;
} {
  const out: { cloudCode?: string; cloudMessage?: string } = {};
  if (typeof body?.code === "string" && body.code) out.cloudCode = body.code;
  if (typeof body?.message === "string" && body.message.trim()) out.cloudMessage = body.message;
  return out;
}

/** Classify a `/api/proxy-token` response. Pure given the status + parsed body
 *  (aside from the optional `ARKWARDEN_MODEL_PROXY_ALLOWED_HOSTS` host pin). */
export function classifyProxyMint(
  status: number,
  body: {
    token?: unknown;
    endpoint?: unknown;
    code?: unknown;
    message?: unknown;
    expires_at?: unknown;
    cost_scale?: unknown;
    model?: unknown;
  } | null,
): ProxyMintResult {
  if (
    status === 200 &&
    body &&
    typeof body.token === "string" &&
    typeof body.endpoint === "string" &&
    // refuse to route the bearer to a cleartext / malformed / non-allowlisted host.
    isSafeProxyEndpoint(body.endpoint)
  ) {
    const expiresAtMs = parseExpiry(body.expires_at);
    const costScale = parseCostScale(body.cost_scale);
    const model =
      typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined;
    return {
      ok: true,
      token: body.token,
      endpoint: body.endpoint,
      ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
      ...(costScale === undefined ? {} : { costScale }),
      ...(model === undefined ? {} : { model }),
    };
  }
  // An Admin moved the org's inference zone and the model is not served there. The Cloud says so
  // with its own code, whatever the status it chose, and it is a stop for the run like a plan one.
  if (status !== 200 && body?.code === "model_not_in_zone") {
    return { ok: false, reason: "model_not_in_zone", ...cloudBillingFields(body) };
  }
  // A prepaid repository already holds as many unused tokens as it may. Only this code: any other
  // 429 is a rate limit, and transient.
  if (status === 429 && body?.code === "prepaid_repo_limit") {
    return { ok: false, reason: "prepaid_repo_limit", ...cloudBillingFields(body) };
  }
  // 402 = a billing stop (no payment method, prepaid balance empty, spend cap reached,
  // managed models paused); 403 = the requested managed model needs a higher plan. The body's
  // `code` and `message` say which, and are kept. 501 covers two different things, and they read
  // very differently in a job log, so split them on the body's `code`: the
  // managed proxy not being deployed at all, versus it being deployed and simply
  // not serving the model that was asked for.
  if (status === 402) return { ok: false, reason: "requires_card", ...cloudBillingFields(body) };
  if (status === 403) return { ok: false, reason: "requires_upgrade", ...cloudBillingFields(body) };
  if (status === 501) {
    return body?.code === "managed_model_unavailable"
      ? { ok: false, reason: "model_unavailable" }
      : { ok: false, reason: "unconfigured" };
  }
  return { ok: false, reason: "transient" };
}

/** What the job log says when a mint failed in a way the run can degrade through.
 *  Prose, not the enum: the reader is looking at a run that quietly changed model. */
const PROXY_FALLBACK_NOTES: Record<"unconfigured" | "model_unavailable" | "transient", string> = {
  unconfigured: "the managed-model proxy is not configured",
  model_unavailable: "the managed proxy does not serve that model",
  transient: "the managed-model proxy could not be reached",
};

/**
 * What Claude Code needs on any managed run. A token is minted for ONE model and the proxy refuses
 * another with a 403, so every request must name it: the main model, the alias-resolved models
 * (`haiku` is also its background model), and every subagent. Pure.
 */
export function managedOneModelEnv(model: string): Record<string, string> {
  return {
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    ANTHROPIC_DEFAULT_FABLE_MODEL: model,
    ANTHROPIC_SMALL_FAST_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
  };
}

/**
 * The same for a non-Claude model, with the Claude-only request shapes its gateway would reject
 * switched off: pre-release `anthropic-beta` headers and body fields, the `thinking` parameter and
 * structured-output fields. Pure.
 */
export function managedGatewayClaudeEnv(model: string): Record<string, string> {
  return {
    ...managedOneModelEnv(model),
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
    CLAUDE_CODE_DISABLE_STRUCTURED_OUTPUTS: "1",
    CLAUDE_CODE_DISABLE_THINKING: "1",
  };
}

/** The env that points the Anthropic-compatible harness at the managed proxy. Pure. */
export function managedProxyEnv(token: string, endpoint: string): Record<string, string> {
  return { [PROXY_BASE_URL_ENV]: endpoint, [PROXY_AUTH_TOKEN_ENV]: token };
}

/** Apply a model-routing env patch to the process. The one place env is mutated, and
 *  the caller does it explicitly with a value it can see (no hidden side effect). */
export function applyModelEnv(env: Record<string, string>): void {
  for (const [key, value] of Object.entries(env)) setEnvVar(key, value);
}

const MINT_RETRY_DELAYS_MS = [1_000, 3_000] as const;

/** how many times a mint answered with a 429 is asked for in all */
const MINT_ATTEMPTS_ON_429 = 3;

/** The mint answers retried. A 501 is not among them: it is the Cloud saying the managed proxy
 *  is not set up or does not serve the model, which {@link classifyProxyMint} turns into the
 *  documented fallback. */
const MINT_RETRY_STATUSES: ReadonlySet<number> = new Set([429, 500, 502, 503, 504]);

/** Mint a managed-model proxy token from the Cloud. Never throws — network/parse
 *  failures classify as `transient` so the caller can fall back to the free model. */
export async function mintProxyToken(opts: {
  credential: string;
  model?: string | undefined;
  fetchImpl?: typeof apiFetch;
  /** the waits before each retry of a 5xx, a 429 or a dropped connection */
  delaysMs?: readonly number[];
}): Promise<ProxyMintResult> {
  const doFetch = opts.fetchImpl ?? apiFetch;
  let refusals = 0;
  try {
    // a blip must not move a paying run to another model, so a transient answer is retried
    const res = await retry(
      async () => {
        const r = await doFetch({
          path: "/api/proxy-token",
          method: "POST",
          headers: {
            Authorization: `Bearer ${opts.credential}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(opts.model ? { model: opts.model } : {}),
        });
        if (MINT_RETRY_STATUSES.has(r.status)) {
          const error = new Error(`proxy-token HTTP ${r.status}`) as Error & {
            status: number;
            retryAfterMs?: number | undefined;
            refused?: Response;
          };
          error.status = r.status;
          error.refused = r;
          error.retryAfterMs = parseRetryAfter(r.headers?.get?.("retry-after"));
          throw error;
        }
        return r;
      },
      {
        delaysMs: opts.delaysMs ?? MINT_RETRY_DELAYS_MS,
        label: "proxy token",
        // a status thrown above is one worth retrying; anything else thrown is the connection
        shouldRetry: (error) => {
          const status = (error as { status?: number }).status ?? 0;
          // a 429 can be a stop (the repository's cap) and only its body says so: ask twice more,
          // not for as long as an outage is waited out
          if (status === 429) return ++refusals < MINT_ATTEMPTS_ON_429;
          return MINT_RETRY_STATUSES.has(status) || isTransientServerError(error);
        },
      },
    ).catch((error: unknown) => {
      // still a 429 after the retries: its body says whether this is a stop rather than a blip
      const refused = (error as { refused?: Response }).refused;
      if (refused?.status === 429) return refused;
      throw error;
    });
    // `code` is carried too: it is what separates the two 501s (see classifyProxyMint).
    let body: Parameters<typeof classifyProxyMint>[1] = null;
    try {
      body = (await res.json()) as Parameters<typeof classifyProxyMint>[1];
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

/** The mint seam `applyManagedProxy` / `resolveRunModel` accept for tests. */
export type ProxyMint = typeof mintProxyToken;

/**
 * The managed route this run engaged, kept so the token can be minted again.
 *
 * A `tmpx_` token lives one hour and a run can outlast it (the job allows 90
 * minutes), after which every model call is refused with a 401. The harness reads
 * the token from its environment when it is spawned, so the engine cannot swap it
 * under a running process; what it can do is mint a fresh one before it spawns the
 * next process (a resume after a transient failure, or after the 401 itself) and
 * hand that one over. The credential stays in this module, which already held it
 * for the first mint.
 */
type ManagedProxySession = {
  credential: string;
  model: string;
  /** the model the Cloud named for a gateway-only model, which Claude Code must be told by name */
  gatewayModel: string | undefined;
  expiresAtMs: number | undefined;
  costScale: number | undefined;
  inflight: Promise<boolean> | undefined;
};

let managedSession: ManagedProxySession | undefined;

/** Re-mint once a token has less than this left, so a spawn never starts on one about to lapse. */
const REMINT_BEFORE_EXPIRY_MS = 5 * 60_000;

/** True once the managed proxy has been engaged for this run. */
export function hasManagedProxySession(): boolean {
  return managedSession !== undefined;
}

/**
 * The model of a run on the managed gateway (an OpenAI or Google model over the Anthropic Messages
 * route), as the Cloud resolved it; undefined on a Claude model or without a managed route.
 */
export function managedGatewayModel(): string | undefined {
  return managedSession?.gatewayModel;
}

/**
 * The factor that turns the cost the harness reports into the cost the run is metered at, as the
 * Cloud returned it with the token. On the managed route it is that value; on a BYO key, or when the
 * Cloud sent none, it is 1: the reported cost as it stands. The cost quota counts the scaled figure,
 * so the limit a user sets is in the units they are billed in; the Cloud enforces the real limit.
 */
export function usageCostScale(): number {
  return managedSession?.costScale ?? 1;
}

/** Forget the managed route (tests, and a new run in the same process). */
export function resetManagedProxySession(): void {
  managedSession = undefined;
}

/**
 * Mint a fresh proxy token for the run's managed route and put it in `process.env`,
 * so the next spawn carries it. Without `force` it does nothing unless the current
 * token expires within five minutes (or its expiry is unknown, which counts as fine).
 * `force` is for a 401: the token was refused, so mint whatever its clock says.
 *
 * Never throws. Resolves true when a new token is in place; false when there is no
 * managed route, no refresh was due, or the mint failed (the old token stays).
 * Concurrent calls share one mint.
 */
export async function refreshManagedProxyToken(
  opts: { force?: boolean; now?: number; mint?: ProxyMint } = {},
): Promise<boolean> {
  const session = managedSession;
  if (!session) return false;
  if (session.inflight) return session.inflight;
  const now = opts.now ?? Date.now();
  if (
    !opts.force &&
    (session.expiresAtMs === undefined || session.expiresAtMs - now > REMINT_BEFORE_EXPIRY_MS)
  ) {
    return false;
  }
  const mintFn = opts.mint ?? mintProxyToken;
  session.inflight = (async () => {
    try {
      const result = await mintFn({ credential: session.credential, model: session.model });
      if (!result.ok) return false;
      // Only the token: the endpoint is the one the run started on.
      applyModelEnv({ [PROXY_AUTH_TOKEN_ENV]: result.token });
      session.expiresAtMs = result.expiresAtMs;
      session.costScale = result.costScale ?? session.costScale;
      return true;
    } catch {
      return false;
    } finally {
      session.inflight = undefined;
    }
  })();
  return session.inflight;
}

/**
 * The model the managed EU proxy should serve for this run. For an
 * `anthropic/*` selection we mint for the slug's *undeprecated* resolve rather
 * than the fallback-collapsed model the BYOK gate produced: the gate collapses
 * Claude models a BYOK key often cannot invoke, and that collapse is about the
 * user's key, not about the gateway. Asking for what the user actually chose is
 * also what lets the Cloud REFUSE a model the proxy does not serve — a refusal
 * degrades to the free model with a warning, whereas silently minting a
 * collapsed model would answer under a name nobody asked for.
 * A gateway-only model (`openai/gpt-6.3-astra`, `google/gemini-4-neon`, …) is sent
 * to the proxy as the full id the user chose; the proxy forwards it to Vercel AI
 * Gateway and the Cloud's mint decides whether the plan includes it and names the model to run.
 * Other selections keep the gate's resolved model (the proxy maps anything else to
 * its default Claude model). Returns undefined when there is no override, so the
 * caller keeps `gate.fallback.from`.
 */
export function managedProxyModel(slug: string | undefined): string | undefined {
  if (slug && isGatewayModelId(slug)) return slug;
  if (!slug?.startsWith("anthropic/")) return undefined;
  return resolveModelSlug(slug);
}

/**
 * Overlay the managed proxy onto a model gate. A no-op (returns the gate unchanged)
 * unless the free fallback engaged (no BYO key) AND the org is on PAYG. On a
 * successful mint it routes the originally-requested model through the proxy and sets
 * `envToApply`; a `requires_card`, `requires_upgrade`, `model_not_in_zone` or `prepaid_repo_limit`
 * mint surfaces a `BillingError` carrying the Cloud's message;
 * `unconfigured`/`transient` keep the free fallback the gate already chose.
 */
export async function applyManagedProxy(input: {
  gate: ModelGateResult;
  plan: AccountPlan;
  credential: string;
  resolveAgent: (ctx: { model?: string | undefined }) => Agent;
  /** the originally-requested model slug (before BYOK fallback), when known */
  slug?: string | undefined;
  mint?: ProxyMint;
}): Promise<RoutedModel> {
  const { gate } = input;
  if (!gate.fallback || input.plan !== "payg" || !input.credential) return gate;

  // Prefer the user's chosen managed Claude model (Fable survives here) over the
  // BYOK fallback-collapsed model — see {@link managedProxyModel}.
  const requested = managedProxyModel(input.slug) ?? gate.fallback.from;
  const mintFn = input.mint ?? mintProxyToken;
  const result = await mintFn({
    credential: input.credential,
    model: requested,
    delaysMs: STARTUP_RETRY_DELAYS_MS,
  });

  if (result.ok) {
    // On a gateway model the Cloud names the model to run, so a response without it stops the run
    // rather than guessing at an id the gateway may not serve.
    const gateway = isGatewayModelId(requested);
    if (gateway && !result.model) {
      throw new Error(
        `${PRODUCT_NAME} Cloud did not say which model serves ${requested}, so this run was not started. Try again, or pick another model.`,
      );
    }
    const model = gateway && result.model ? result.model : requested;
    managedSession = {
      credential: input.credential,
      model: requested,
      gatewayModel: gateway ? model : undefined,
      expiresAtMs: result.expiresAtMs,
      costScale: result.costScale,
      inflight: undefined,
    };
    return {
      model,
      effectiveSlug: model,
      agent: input.resolveAgent({ model }),
      warnings: [`» routing ${model} through the managed EU proxy (no BYO key on a PAYG plan)`],
      validate: false,
      modelSource: "managed",
      envToApply: managedProxyEnv(result.token, result.endpoint),
    };
  }

  if (result.reason === "requires_card") {
    throw new BillingError(
      result.cloudMessage ?? "Managed models require a payment method on this organisation.",
      {
        code: result.cloudCode ?? "router_requires_card",
        fromCloud: result.cloudMessage !== undefined,
      },
    );
  }

  if (result.reason === "requires_upgrade") {
    throw new BillingError(
      result.cloudMessage ??
        `The managed model ${requested} is not included in this organisation's plan.`,
      {
        code: result.cloudCode ?? "router_requires_upgrade",
        fromCloud: result.cloudMessage !== undefined,
      },
    );
  }

  if (result.reason === "model_not_in_zone") {
    throw new BillingError(
      result.cloudMessage ??
        `The managed model ${requested} is not served in this organisation's inference zone. An organisation Admin can change the zone, or you can pick a model that is served there.`,
      {
        code: result.cloudCode ?? "model_not_in_zone",
        fromCloud: result.cloudMessage !== undefined,
      },
    );
  }

  if (result.reason === "prepaid_repo_limit") {
    throw new BillingError(
      result.cloudMessage ??
        "This repository already has as many unused managed-model tokens as it may hold. Wait for one of those runs to make a model call or to finish, then run again, or set your own model key (BYO).",
      { code: "prepaid_repo_limit", fromCloud: result.cloudMessage !== undefined },
    );
  }

  if (result.reason === "transient") {
    // the plan is PAYG and a managed route was wanted: another model, another provider and region
    // is not a degradation the customer chose, so the run stops and can be started again
    throw new Error(
      `${PROXY_FALLBACK_NOTES.transient} after retries, so this pay-as-you-go run is not moved to the free fallback model. Run it again once ${PRODUCT_NAME} Cloud is reachable, or give it a provider key of your own.`,
    );
  }

  return {
    ...gate,
    warnings: [
      ...gate.warnings,
      `» ${PROXY_FALLBACK_NOTES[result.reason]}; using the free fallback model`,
    ],
  };
}
