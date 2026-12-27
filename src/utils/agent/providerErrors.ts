type ProviderErrorPattern = { regex: RegExp; label: string };

/** Stable label for the BYOK provider-billing-exhausted classification. */
const PROVIDER_BILLING_EXHAUSTED_LABEL = "provider billing exhausted";

/**
 * A SUBSCRIPTION usage window that has run out, which is deliberately NOT
 * `PROVIDER_BILLING_EXHAUSTED_LABEL`: that label routes to a body whose CTA is
 * "top up your provider balance", and a capped ChatGPT or Zen plan has no
 * balance to top up — it resets on its own. This label carries the cause into
 * the headline and lets the generic body stand.
 */
const PROVIDER_USAGE_LIMIT_LABEL = "provider usage limit reached";

/**
 * The run's context filled faster than it could be compacted. Not a provider outage and not
 * transient: re-running the same task refills the window the same way, so the label has to
 * say "context" rather than leave the run reading as a generic failure.
 */
const CONTEXT_WINDOW_LABEL = "context window exceeded (autocompact thrashing)";

// status codes are only treated as provider errors when they are adjacent to
// a recognised status key. this rejects commit SHAs that happen to contain
// "429", version strings, file hashes, etc.
const statusKey = `\\b(?:status[_ ]?code|http[_ ]?status|status)["']?\\s*[:=]\\s*["']?`;

const PROVIDER_ERROR_PATTERNS: ProviderErrorPattern[] = [
  // billing-payload patterns come BEFORE bare status-code patterns. providers
  // commonly return 401 / 429 for billing/quota exhaustion (OpenCode Zen
  // `CreditsError` / `FreeUsageLimitError`, Gemini `RESOURCE_EXHAUSTED` +
  // "spending cap", Anthropic "Insufficient balance" / "credit balance is
  // too low"). these are non-retryable and require user-billing action —
  // distinct from a transient auth error or rate-limit. status-code patterns
  // would otherwise win and surface "auth error (401)" / "rate limited (429)"
  // with no billing hint. see #778, #835.
  { regex: /\bCreditsError\b/, label: PROVIDER_BILLING_EXHAUSTED_LABEL },
  { regex: /\bFreeUsageLimitError\b/, label: PROVIDER_BILLING_EXHAUSTED_LABEL },
  { regex: /Insufficient balance/i, label: PROVIDER_BILLING_EXHAUSTED_LABEL },
  {
    regex: /credit balance is too low/i,
    label: PROVIDER_BILLING_EXHAUSTED_LABEL,
  },
  { regex: /spending cap/i, label: PROVIDER_BILLING_EXHAUSTED_LABEL },
  // OpenCode Zen / Codex-subscription cap: `AI_APICallError: The usage limit has
  // been reached`. Its noun is "usage limit" with no "rate", no status code and
  // no wallet wording, so every pattern here missed it and `lastProviderError`
  // stayed unset — which suppresses nothing, so the run was reported as "The
  // model produced no output at all … usually transient; re-running often
  // succeeds" while the same log held nine of these (upstream #1308).
  { regex: /\bthe usage limit has been reached\b/i, label: PROVIDER_USAGE_LIMIT_LABEL },
  // opencode's newer wordings of the same cap. The free-tier text comes first:
  // it ends with "Connect a provider", so the fix is a credential, i.e. the
  // billing label, and the generic pattern below would otherwise claim it.
  //   Free usage limit reached. Connect a provider …
  //   usage limit reached (monthly, resets in 4h 34m)
  //   weekly usage limit reached. It will reset in …
  //   Key limit exceeded (monthly limit)
  { regex: /\bfree usage limit reached\b/i, label: PROVIDER_BILLING_EXHAUSTED_LABEL },
  { regex: /\busage limit reached\b/i, label: PROVIDER_USAGE_LIMIT_LABEL },
  { regex: /\bkey limit exceeded\b/i, label: PROVIDER_USAGE_LIMIT_LABEL },
  // Claude Code on a subscription, per window or per model:
  //   You've hit your session limit · resets 3pm
  //   You've reached your Fable limit. Switch to another model to continue.
  {
    regex:
      /\b(?:hit|reached) your (?:session|weekly|usage|(?:five|5)[- ]hour|fable|opus|sonnet|haiku) limit\b/i,
    label: PROVIDER_USAGE_LIMIT_LABEL,
  },
  // Claude Code gives up when a compaction no sooner finishes than the window is full again
  // ("Autocompact is thrashing: the context refilled to the limit within N turns of the
  // previous compact, M times in a row"). The wording belongs to the CLI, so match its noun
  // and verb loosely; it names no status code and no provider.
  { regex: /\bauto-?compact(?:ion)?\b[^\n]{0,40}\bthrash/i, label: CONTEXT_WINDOW_LABEL },
  { regex: /\bthrashing\b[^\n]{0,60}\bauto-?compact/i, label: CONTEXT_WINDOW_LABEL },
  // auth patterns must come BEFORE rate-limit patterns. OpenRouter 401 error
  // payloads carry `x-ratelimit-*` response headers in the dump, and the
  // free-form rate-limit regex below would otherwise win on word-boundary
  // matches inside header names. canonical 401 messages: OpenRouter returns
  // `{"error":{"message":"User not found","code":401}}` for disabled or
  // invalid keys (https://openai.luzhipeng.com/docs/api/reference/errors-and-debugging).
  { regex: new RegExp(`${statusKey}401\\b`, "i"), label: "auth error (401)" },
  { regex: new RegExp(`${statusKey}403\\b`, "i"), label: "auth error (403)" },
  { regex: /\bUser not found\b/i, label: "auth error (invalid/disabled key)" },
  {
    regex: /\bInvalid authentication\b/i,
    label: "auth error (invalid credentials)",
  },
  {
    regex: /\bNo auth credentials found\b/i,
    label: "auth error (missing credentials)",
  },
  { regex: new RegExp(`${statusKey}429\\b`, "i"), label: "rate limited (429)" },
  { regex: new RegExp(`${statusKey}500\\b`, "i"), label: "provider 500 error" },
  // 502 is what the MANAGED model proxy returns for every Bedrock failure —
  // throttle, outage, malformed input alike — as
  // `{"error":{"type":"api_error","message":"upstream model error"}}`. That body
  // carries no "rate limit" or "quota" text, so without this pattern a managed
  // run's provider failure was classified as nothing at all: retried correctly
  // (502 is a 5xx, so `isRetryableApiStatus` already returns true) but reported
  // to the operator with no `» provider error detected` line to explain the
  // pause. When the proxy learns to distinguish a throttle as 429, those stop
  // arriving here and start matching the pattern above — which is the point:
  // the two become tellable apart in the log rather than both reading as 502.
  {
    regex: new RegExp(`${statusKey}502\\b`, "i"),
    label: "provider bad gateway (502)",
  },
  {
    regex: new RegExp(`${statusKey}503\\b`, "i"),
    label: "provider unavailable (503)",
  },
  // matches `rate limit`, `rate limited`, `rate limits exceeded`,
  // `rate_limit_error`, `rate_limit_exceeded`. the leading `\b` + `[_ ]`
  // separator rejects `x-ratelimit-*` / `anthropic-ratelimit-*` response
  // headers (no separator between "rate" and "limit") which routinely
  // appear in dumped 401 / 4xx error JSON.
  { regex: /\brate[_ ]limit/i, label: "rate limited" },
  // any other plan's cap that says when it ends ("usage cap has been reached. It resets on
  // December 26", "Your limit will reset at …"). After the rate limits, since a per-minute one
  // can say when it resets too.
  {
    regex: /\b(?:limit|cap|budget)\b[^\n]{0,120}?\b(?:will reset|resets (?:on|at|in))\b/i,
    label: PROVIDER_USAGE_LIMIT_LABEL,
  },
  { regex: /\bRESOURCE_EXHAUSTED\b/, label: "quota exhausted" },
  // Google gRPC `INTERNAL` status. word-boundary anchors reject
  // `INTERNAL_SERVER_ERROR` (HTTP 500 message that may appear in unrelated
  // log lines) and identifiers like `INTERNALS`.
  { regex: /\bINTERNAL\b/, label: "provider internal error" },
  { regex: /\bUNAVAILABLE\b/, label: "provider unavailable" },
  // matches `quota`, `insufficient_quota`, `quota_exceeded`, `quotaExceeded`.
  // word-character lookarounds would reject `_quota` / `quotaX`; `quota` is
  // specific enough that a plain substring match is safe.
  { regex: /quota/i, label: "quota error" },
  // explicit zero-quota response, e.g. `{"limit": 0}`. the `\b` anchor
  // around `limit` rejects keys like `time_limit` or `field_limit`.
  { regex: /["']?\blimit\b["']?\s*:\s*0\b/, label: "zero quota" },
];

/**
 * Result of a provider-error scan: the classification label plus a
 * human-readable excerpt centered on the matched line. The excerpt is what
 * gets surfaced in `» provider error detected (...)` log lines — see
 * `extractExcerpt` for the windowing/byte-cap policy.
 */
export type ProviderErrorMatch = {
  label: string;
  excerpt: string;
};

// roughly half a wide terminal line by 4–5 lines of context; large enough
// to capture a structured error payload (request id, retry-after, model)
// plus its immediate stack/headers, small enough to not flood the log.
const EXCERPT_MAX_BYTES = 600;
const LINES_BEFORE = 1;
const LINES_AFTER = 2;

// "resets in 4h 34m" / "will reset in 2d 3h": how long until a capped plan works again.
const RESET_IN = /\bresets?\s+in\s+((?:\d+\s*[dhms]\b\s*)+)/i;

// a status the patterns above do not know (400, 404, 408, 413, 422, 504, 529 …), adjacent to a
// status key like the others. Last resort: without it a run whose model never answered, behind
// an endpoint that returned such a status, ended with no cause at all.
const UNCLASSIFIED_STATUS = new RegExp(`${statusKey}([45]\\d\\d)\\b`, "i");

export function findProviderErrorMatch(text: string): ProviderErrorMatch | null {
  for (const entry of PROVIDER_ERROR_PATTERNS) {
    const m = entry.regex.exec(text);
    if (!m) continue;
    let label = entry.label;
    if (label === PROVIDER_USAGE_LIMIT_LABEL) {
      // the reset time follows the cap wording on the same line. Putting it in the
      // label carries it into the run's headline, where it tells the operator to
      // wait rather than re-run.
      const reset = RESET_IN.exec(text.slice(m.index, m.index + 240));
      if (reset?.[1]) label = `${label} (resets in ${reset[1].trim()})`;
    }
    return { label, excerpt: extractExcerpt(text, m.index) };
  }
  const status = UNCLASSIFIED_STATUS.exec(text);
  if (status?.[1])
    return { label: `HTTP ${status[1]}`, excerpt: extractExcerpt(text, status.index) };
  return null;
}

/** Whether a classification label is a rate limit or a usage cap, which a reset time explains. */
function isLimitLabel(label: string): boolean {
  return (
    label === "rate limited" ||
    label.startsWith("rate limited (") ||
    label.startsWith(PROVIDER_USAGE_LIMIT_LABEL)
  );
}

/** A `resetsAt` from Claude Code's `rate_limit_event` as epoch milliseconds. */
export function rateLimitResetMs(resetsAt: number): number {
  // epoch seconds, but accept milliseconds from a producer that sends them
  return resetsAt > 1e11 ? resetsAt : resetsAt * 1000;
}

/**
 * Put the real reset time on a rate-limit or usage-cap label. `resetsAt` is the instant the
 * provider itself reported (Claude Code's `rate_limit_event`), in epoch seconds; it replaces
 * any "(resets in …)" worked out from error prose, which is a relative figure that was true
 * when the message was written. A label that is not a limit, or a reset already past, is
 * returned unchanged.
 */
export function withRateLimitReset(
  label: string,
  resetsAt: number | undefined,
  nowMs: number,
): string {
  if (resetsAt === undefined || !Number.isFinite(resetsAt) || !isLimitLabel(label)) return label;
  const resetMs = rateLimitResetMs(resetsAt);
  const remaining = Math.round((resetMs - nowMs) / 1000);
  if (remaining <= 0) return label;
  const base = label.replace(/ \(resets in [^)]*\)$/, "");
  return `${base} (resets in ${formatDuration(remaining)})`;
}

function formatDuration(totalSeconds: number): string {
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const parts = [
    days > 0 ? `${days}d` : "",
    hours > 0 ? `${hours}h` : "",
    minutes > 0 ? `${minutes}m` : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" ") : `${Math.max(1, totalSeconds)}s`;
}

export function detectProviderError(text: string): string | null {
  return findProviderErrorMatch(text)?.label ?? null;
}

/**
 * Slice a context window around `matchIndex`: the matched line plus
 * `LINES_BEFORE`/`LINES_AFTER` neighbours. If the windowed slice exceeds
 * `EXCERPT_MAX_BYTES` (giant adjacent lines, e.g. JSON tool-schema dumps),
 * fall back to the matched line alone, head-truncated if still too long.
 * Replaces the old `chunk.substring(0, 500)` head-anchored excerpt which
 * surfaced whatever happened to be at the front of the stderr buffer
 * instead of the error itself. See issue #703.
 */
function extractExcerpt(text: string, matchIndex: number): string {
  const lineStart = text.lastIndexOf("\n", matchIndex - 1) + 1;
  const lineEndRaw = text.indexOf("\n", matchIndex);
  const lineEnd = lineEndRaw === -1 ? text.length : lineEndRaw;

  let start = lineStart;
  for (let i = 0; i < LINES_BEFORE && start > 0; i++) {
    const prev = text.lastIndexOf("\n", start - 2);
    start = prev < 0 ? 0 : prev + 1;
  }

  let end = lineEnd;
  for (let i = 0; i < LINES_AFTER && end < text.length; i++) {
    const next = text.indexOf("\n", end + 1);
    end = next < 0 ? text.length : next;
  }

  let excerpt = text.slice(start, end);
  if (excerpt.length > EXCERPT_MAX_BYTES) {
    excerpt = text.slice(lineStart, lineEnd);
    if (excerpt.length > EXCERPT_MAX_BYTES) excerpt = excerpt.slice(0, EXCERPT_MAX_BYTES);
  }
  return excerpt.trim();
}

/**
 * OpenRouter's response when the per-run key's remaining budget can't cover
 * the agent's `max_tokens` reservation. Distinct from a generic provider error
 * because it's an ArkWarden billing concern, not an upstream outage — the user's
 * Router wallet ran out (or the key budget was undersized at mint time and the
 * agent ran out of headroom partway through).
 *
 * Match must be specific to this exact OpenRouter error class. Generic "credits"
 * or "limit" text shows up in unrelated errors and would mis-classify them.
 *
 * Sample:
 *   `APIError: This request requires more credits, or fewer max_tokens.
 *    You requested up to 32000 tokens, but can only afford 22800.`
 */
// `/s` (dotAll) lets `.*?` cross newlines so we still detect the error if any
// upstream layer reformats the message onto multiple lines. Without it, a
// single inserted `\n` would silently bypass the BillingError reclassification
// and the user would see the generic `❌ ArkWarden failed` dump instead of the
// actionable top-up CTA.
const ROUTER_KEYLIMIT_EXHAUSTED_PATTERN =
  /requires more credits.*?fewer max_tokens|requested up to \d+ tokens.*?can only afford/is;

export function isRouterKeylimitExhaustedError(text: string): boolean {
  return ROUTER_KEYLIMIT_EXHAUSTED_PATTERN.test(text);
}

/**
 * BYOK billing-exhausted: provider rejected the request because the user's
 * provider wallet is empty (DeepSeek "Insufficient Balance", Anthropic
 * "credit balance is too low", OpenCode Zen `CreditsError` /
 * `FreeUsageLimitError`, Gemini "spending cap"). Distinct from
 * `isRouterKeylimitExhaustedError` — that's ArkWarden's Router wallet, this
 * is the user's own provider account.
 */
export function isProviderBillingExhausted(text: string): boolean {
  return findProviderErrorMatch(text)?.label === PROVIDER_BILLING_EXHAUSTED_LABEL;
}

/**
 * The provider was reached with NO credential at all — the AI SDK's shared
 * `loadApiKey` refusal, so it is provider-agnostic. NOT `isApiKeyAuthError`,
 * which is a key we hold being rejected: "rotate your key" names a credential
 * that does not exist here (upstream #1256).
 */
export function isProviderMissingCredential(text: string): boolean {
  return (
    /API key is missing\. Pass it using the/i.test(text) ||
    /Missing Authentication header/i.test(text)
  );
}

/**
 * Extract `providerID=foo` from agent error logs (OpenCode emits this on
 * `provider error detected (...)` lines). Returns the lowercase provider
 * slug, or null when absent. Used to render a provider-specific dashboard
 * link in the BYOK billing-exhausted summary.
 */
export function extractProviderId(text: string): string | null {
  const match = text.match(/\bproviderID=([a-z0-9_-]+)/i);
  return match ? match[1]!.toLowerCase() : null;
}
