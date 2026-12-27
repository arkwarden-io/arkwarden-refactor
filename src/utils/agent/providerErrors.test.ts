import {
  detectProviderError,
  extractProviderId,
  findProviderErrorMatch,
  isProviderBillingExhausted,
  isProviderMissingCredential,
  isRouterKeylimitExhaustedError,
  rateLimitResetMs,
  withRateLimitReset,
} from "#app/utils/agent/providerErrors";

describe("subscription usage cap (upstream #1308)", () => {
  const zenCap =
    'ERROR providerID=opencode modelID=gpt-5.6-sol error={"name":"AI_APICallError","message":"The usage limit has been reached"}';

  it("classifies the Zen / Codex-subscription cap as a usage limit, not billing", () => {
    expect(detectProviderError(zenCap)).toBe("provider usage limit reached");
    // a capped plan has no balance to top up — it must NOT route to the
    // "top up your provider balance" body.
    expect(isProviderBillingExhausted(zenCap)).toBe(false);
  });

  it.each([
    [
      "usage limit reached (monthly, resets in 4h 34m)",
      "provider usage limit reached (resets in 4h 34m)",
    ],
    [
      "weekly usage limit reached. It will reset in 2d 3h",
      "provider usage limit reached (resets in 2d 3h)",
    ],
    ["usage limit reached", "provider usage limit reached"],
    ["Key limit exceeded (monthly limit)", "provider usage limit reached"],
  ])("classifies opencode's newer wording %j as a usage limit", (message, label) => {
    const text = `ERROR providerID=opencode error={"message":"${message}"}`;
    expect(detectProviderError(text)).toBe(label);
    expect(isProviderBillingExhausted(text)).toBe(false);
  });

  it.each([
    "You've hit your session limit · resets 3pm",
    "You've hit your Opus limit · resets 3pm",
    "You've reached your Fable limit. Switch to another model to continue.",
    "You've reached your 5-hour limit",
    "The usage cap has been reached. It resets on December 26, 2026 at 7:12 PM UTC",
    "Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-12-13 03:18:49",
  ])("classifies %j as a usage limit", (message) => {
    expect(detectProviderError(message)).toBe("provider usage limit reached");
    expect(isProviderBillingExhausted(message)).toBe(false);
  });

  it("keeps a rate limit that says when it resets a rate limit", () => {
    expect(detectProviderError("Rate limit reached. Your limit will reset at 12:01")).toBe(
      "rate limited",
    );
  });

  it("does not take prose about limits for a cap", () => {
    expect(detectProviderError("the instance limit is 5; the counter resets daily")).toBeNull();
    expect(detectProviderError("you have hit your stride")).toBeNull();
  });

  it("classifies the free-tier cap as billing, since the fix is to connect a provider", () => {
    const text = 'error={"message":"Free usage limit reached. Connect a provider to continue."}';
    expect(detectProviderError(text)).toBe("provider billing exhausted");
    expect(isProviderBillingExhausted(text)).toBe(true);
  });

  it("does not read a reset time from a different line", () => {
    const text = `usage limit reached\n${"x".repeat(300)} resets in 9h`;
    expect(detectProviderError(text)).toBe("provider usage limit reached");
  });

  it("is not tripped by a rate-limit message that merely mentions a limit", () => {
    expect(detectProviderError("rate_limit_exceeded: try again later")).toBe("rate limited");
  });
});

describe("isProviderMissingCredential (upstream #1256)", () => {
  it("matches the AI SDK's provider-agnostic loadApiKey refusal", () => {
    expect(
      isProviderMissingCredential(
        "AI_LoadAPIKeyError: OpenAI API key is missing. Pass it using the 'apiKey' parameter or the OPENAI_API_KEY environment variable.",
      ),
    ).toBe(true);
    expect(isProviderMissingCredential("401 Missing Authentication header")).toBe(true);
  });

  it("does not match a REJECTED key — that is isApiKeyAuthError's job", () => {
    expect(isProviderMissingCredential("Invalid API key · Fix external API key")).toBe(false);
    expect(isProviderMissingCredential("authentication_error: Invalid bearer token")).toBe(false);
  });
});

describe("detectProviderError", () => {
  describe("false positives previously seen in production", () => {
    it("returns null for commit SHAs containing 429", () => {
      expect(detectProviderError("hash=7a46d89f505b36df49b4f54429daffa1a9459b11")).toBeNull();
      expect(detectProviderError("commit f609cc89e84596ab125d60dac568bfb2ef398396 429")).toBeNull();
    });

    it("classifies 401 + x-ratelimit-* headers as auth, not rate-limited", () => {
      // OpenRouter 401 responses bundle `x-ratelimit-*` rate-limit headers
      // alongside the auth error. the auth patterns must win — pre-fix this
      // got tagged as `rate limited` because of the loose `\brate[_ ]limit`
      // match against header names like `ratelimit-limit-requests`. note: in
      // OpenRouter's actual format the header name is `ratelimit` (one word),
      // but the dumped JSON sometimes contains `rate-limit` separators too.
      const stderr = JSON.stringify({
        error: {
          name: "APIError",
          statusCode: 401,
          message: "Invalid authentication credentials",
        },
        headers: {
          "x-ratelimit-limit-requests": 50,
          "x-ratelimit-remaining-requests": 49,
          "x-ratelimit-reset-tokens": "2025-01-01T00:00:00Z",
        },
      });
      expect(detectProviderError(stderr)).toBe("auth error (401)");
    });

    it("returns null for INTERNAL_SERVER_ERROR substring", () => {
      expect(detectProviderError("HTTP/1.1 500 INTERNAL_SERVER_ERROR")).toBeNull();
      expect(detectProviderError("expected: not INTERNAL_SERVER_ERROR")).toBeNull();
    });

    it("returns null for INTERNALS substring", () => {
      expect(detectProviderError("debugging INTERNALS of the parser")).toBeNull();
    });
  });

  describe("auth errors", () => {
    it("detects 401 / 403 status codes as auth errors", () => {
      expect(detectProviderError('{"statusCode": 401}')).toBe("auth error (401)");
      expect(detectProviderError('{"statusCode": 403}')).toBe("auth error (403)");
      expect(detectProviderError("status_code: 401")).toBe("auth error (401)");
    });

    it("detects OpenRouter 'User not found' (disabled/invalid key)", () => {
      // bare `"code":401` lacks a status-key prefix so the 401 status pattern
      // intentionally doesn't fire; the User-not-found pattern catches it.
      expect(detectProviderError('{"error":{"message":"User not found","code":401}}')).toBe(
        "auth error (invalid/disabled key)",
      );
      expect(detectProviderError("APIError: User not found.")).toBe(
        "auth error (invalid/disabled key)",
      );
    });

    it("detects 'Invalid authentication' phrasing", () => {
      expect(detectProviderError("Invalid authentication credentials")).toBe(
        "auth error (invalid credentials)",
      );
    });

    it("detects 'No auth credentials found' phrasing", () => {
      expect(detectProviderError("AI_APICallError: No auth credentials found")).toBe(
        "auth error (missing credentials)",
      );
    });
  });

  describe("billing exhaustion", () => {
    // see #778 — providers return 401 / 429 for billing/quota exhaustion
    // (OpenCode Zen `CreditsError` / `FreeUsageLimitError`, Gemini
    // `RESOURCE_EXHAUSTED` + spending cap, "Insufficient balance"). these
    // are non-retryable; status-code patterns must NOT win and surface the
    // misleading "auth error (401)" / "rate limited (429)" labels.
    it("classifies OpenCode Zen CreditsError as billing exhausted, not 401", () => {
      const stderr = JSON.stringify({
        statusCode: 401,
        responseBody:
          '{"type":"error","error":{"type":"CreditsError","message":"Insufficient balance. Manage your billing here: https://opencode.ai/workspace/x/billing"}}',
      });
      expect(detectProviderError(stderr)).toBe("provider billing exhausted");
    });

    it("classifies OpenCode Zen FreeUsageLimitError as billing exhausted, not 429", () => {
      const stderr = JSON.stringify({
        statusCode: 429,
        responseBody:
          '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Rate limit exceeded. Please try again later."}}',
      });
      expect(detectProviderError(stderr)).toBe("provider billing exhausted");
    });

    it("classifies Gemini spending-cap RESOURCE_EXHAUSTED as billing exhausted, not 429", () => {
      const stderr =
        'statusCode: 429, body: {"code": 429, "status": "RESOURCE_EXHAUSTED", "message": "Your project has exceeded its monthly spending cap..."}';
      expect(detectProviderError(stderr)).toBe("provider billing exhausted");
    });

    it("classifies bare 'Insufficient balance' as billing exhausted", () => {
      expect(detectProviderError("error: Insufficient balance")).toBe("provider billing exhausted");
    });

    it("classifies Anthropic 'credit balance is too low' as billing exhausted (#835)", () => {
      // Anthropic-direct BYOK returns this string verbatim when the user's
      // Anthropic console credit balance can't cover the request. distinct
      // wording from "Insufficient balance" used by DeepSeek / OpenCode Zen.
      const stderr =
        "APIError: 400 Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";
      expect(detectProviderError(stderr)).toBe("provider billing exhausted");
    });
  });

  describe("real provider errors", () => {
    it("detects 429 only when adjacent to a status key", () => {
      expect(detectProviderError('{"statusCode": 429}')).toBe("rate limited (429)");
      expect(detectProviderError('{"status_code": 429, "message": "..."}')).toBe(
        "rate limited (429)",
      );
      expect(detectProviderError("http_status: 429")).toBe("rate limited (429)");
      expect(detectProviderError("status=429")).toBe("rate limited (429)");
    });

    it("detects rate_limit_error and rate_limit_exceeded", () => {
      expect(detectProviderError('{"type":"rate_limit_error"}')).toBe("rate limited");
      expect(detectProviderError("rate_limit_exceeded")).toBe("rate limited");
      expect(detectProviderError("plain rate limit reached")).toBe("rate limited");
    });

    it("detects rate-limit phrasing with trailing inflection", () => {
      expect(detectProviderError("Error: rate limited by provider")).toBe("rate limited");
      expect(detectProviderError("rate limits exceeded for this key")).toBe("rate limited");
    });

    it("detects RESOURCE_EXHAUSTED", () => {
      expect(detectProviderError('"status": "RESOURCE_EXHAUSTED"')).toBe("quota exhausted");
    });

    it("detects gRPC INTERNAL status as a whole word", () => {
      expect(detectProviderError('"status": "INTERNAL"')).toBe("provider internal error");
    });

    it("detects UNAVAILABLE as a whole word", () => {
      expect(detectProviderError('"status": "UNAVAILABLE"')).toBe("provider unavailable");
    });

    it("detects 500 / 502 / 503 only when adjacent to a status key", () => {
      expect(detectProviderError('"statusCode": 500')).toBe("provider 500 error");
      expect(detectProviderError('"statusCode": 502')).toBe("provider bad gateway (502)");
      expect(detectProviderError('"statusCode": 503')).toBe("provider unavailable (503)");
      expect(detectProviderError("v1.503.0 release notes")).toBeNull();
      expect(detectProviderError("built 502 modules in 4s")).toBeNull();
    });

    it("classifies the managed proxy's upstream-error body", () => {
      // The exact shape the EU Bedrock gateway returns for every upstream
      // failure. Before this pattern existed the whole payload classified as
      // nothing: no "rate limit", no "quota", no recognised status — so a
      // managed-model run that paused for a provider failure printed no
      // `» provider error detected` line at all, and the operator was left
      // with a retry and no reason for it.
      const stderr = JSON.stringify({
        error: { name: "APIError", statusCode: 502 },
        body: { error: { type: "api_error", message: "upstream model error" } },
      });
      expect(detectProviderError(stderr)).toBe("provider bad gateway (502)");
    });

    it("a proxy throttle reported as 429 reads as a rate limit, not a gateway fault", () => {
      // Forward-looking: the gateway currently collapses a Bedrock throttle into
      // the same 502 as an outage. When it maps throttles to 429, this is the
      // classification that must result — the whole reason the mapping is worth
      // making, since 502 and 429 call for different operator responses.
      // Nothing needs to change here for that to work; this pins it.
      const stderr = JSON.stringify({ error: { statusCode: 429 } });
      expect(detectProviderError(stderr)).toBe("rate limited (429)");
    });

    it("detects quota and zero-quota responses", () => {
      expect(detectProviderError('"message": "quota exceeded"')).toBe("quota error");
      expect(detectProviderError('{"code":"insufficient_quota"}')).toBe("quota error");
      expect(detectProviderError('"error":"quota_exceeded"')).toBe("quota error");
      expect(detectProviderError('{"reason":"quotaExceeded"}')).toBe("quota error");
      expect(detectProviderError('{"limit": 0, "remaining": 0}')).toBe("zero quota");
      expect(detectProviderError('"time_limit": 0')).toBeNull();
    });
  });
});

describe("findProviderErrorMatch", () => {
  // regression for issue #703: when stderr arrives as a multi-KB buffer
  // (mcp tool-schema dump + the actual error message), the old
  // `chunk.substring(0, 500)` excerpt showed the head of the buffer
  // (schema) instead of the matched error text. the windowed excerpt
  // must center on the matched line.
  it("excerpt centers on the matched line, not the head of the buffer", () => {
    const schemaDump =
      "{".repeat(2000) +
      '"name":"arkwarden_create_pull_request_review","description":"Submit a review..."';
    const errorLine = "ERROR 2026-05-13 service=session error=rate_limit_exceeded retry-after=30";
    const chunk = `${schemaDump}\n${errorLine}\ncaller stack at handler.ts:42`;

    const match = findProviderErrorMatch(chunk);
    expect(match).not.toBeNull();
    expect(match?.label).toBe("rate limited");
    expect(match?.excerpt).toContain("rate_limit_exceeded");
    expect(match?.excerpt).toContain("retry-after=30");
    expect(match?.excerpt).not.toContain("arkwarden_create_pull_request_review");
  });

  it("includes a small surrounding-line window for stack-trace context", () => {
    const chunk =
      "» about to call session.processor\n" +
      "ERROR rate_limit_exceeded for key=abc\n" +
      "at handler.ts:42\n" +
      "at runtime.ts:88";
    const match = findProviderErrorMatch(chunk);
    expect(match?.excerpt).toContain("about to call session.processor");
    expect(match?.excerpt).toContain("rate_limit_exceeded");
    expect(match?.excerpt).toContain("handler.ts:42");
    expect(match?.excerpt).toContain("runtime.ts:88");
  });

  it("falls back to the matched line alone when adjacent lines are huge", () => {
    const giantPrefix = "x".repeat(5000);
    const errorLine = '"statusCode": 429, "message": "slow down"';
    const giantSuffix = "y".repeat(5000);
    const chunk = `${giantPrefix}\n${errorLine}\n${giantSuffix}`;

    const match = findProviderErrorMatch(chunk);
    expect(match?.label).toBe("rate limited (429)");
    expect(match?.excerpt).toBe(errorLine);
  });

  it("head-truncates the matched line if it alone exceeds the byte cap", () => {
    const padding = "z".repeat(700);
    const chunk = `${padding} "statusCode": 429 ${padding}`;
    const match = findProviderErrorMatch(chunk);
    expect(match?.label).toBe("rate limited (429)");
    expect(match?.excerpt.length).toBeLessThanOrEqual(600);
  });

  it("returns null when no pattern matches", () => {
    expect(findProviderErrorMatch("just some normal log line\nnothing wrong here")).toBeNull();
  });
});

describe("isProviderBillingExhausted (#835)", () => {
  it("matches DeepSeek 'Insufficient Balance' payloads", () => {
    expect(isProviderBillingExhausted("AI_APICallError: Insufficient Balance")).toBe(true);
  });

  it("matches Anthropic 'credit balance is too low' payloads", () => {
    expect(
      isProviderBillingExhausted("Your credit balance is too low to access the Anthropic API"),
    ).toBe(true);
  });

  it("matches OpenCode Zen CreditsError / FreeUsageLimitError", () => {
    expect(isProviderBillingExhausted("CreditsError: out of credit")).toBe(true);
    expect(isProviderBillingExhausted("FreeUsageLimitError: limit hit")).toBe(true);
  });

  it("returns false for unrelated provider errors", () => {
    expect(isProviderBillingExhausted('{"statusCode": 401}')).toBe(false);
    expect(isProviderBillingExhausted("rate_limit_exceeded")).toBe(false);
    expect(isProviderBillingExhausted("just some log noise")).toBe(false);
  });
});

describe("extractProviderId", () => {
  it("parses providerID= from OpenCode harness logs", () => {
    expect(
      extractProviderId(
        'ERROR providerID=deepseek modelID=deepseek-v4-pro error={"name":"AI_APICallError"}',
      ),
    ).toBe("deepseek");
  });

  it("lowercases the captured slug", () => {
    expect(extractProviderId("providerID=Anthropic modelID=claude")).toBe("anthropic");
  });

  it("returns null when providerID is absent", () => {
    expect(extractProviderId("APIError: Insufficient Balance")).toBeNull();
  });
});

describe("isRouterKeylimitExhaustedError", () => {
  it("matches the canonical OpenRouter mid-run error", () => {
    expect(
      isRouterKeylimitExhaustedError(
        "APIError: This request requires more credits, or fewer max_tokens. " +
          "You requested up to 32000 tokens, but can only afford 22800. " +
          "To increase, visit https://openrouter.ai/settings/keys and create a key with a higher total limit",
      ),
    ).toBe(true);
  });

  it("matches the 'requires more credits' phrasing on its own", () => {
    expect(
      isRouterKeylimitExhaustedError("This request requires more credits, or fewer max_tokens."),
    ).toBe(true);
  });

  it("matches the 'requested up to ... can only afford' phrasing on its own", () => {
    expect(
      isRouterKeylimitExhaustedError("You requested up to 8000 tokens but can only afford 1234"),
    ).toBe(true);
  });

  it("does not match generic out-of-credit text", () => {
    expect(isRouterKeylimitExhaustedError("Your account has insufficient credits")).toBe(false);
    expect(isRouterKeylimitExhaustedError("rate_limit_exceeded")).toBe(false);
    expect(isRouterKeylimitExhaustedError('{"limit": 0}')).toBe(false);
  });

  it("does not match unrelated mentions of max_tokens", () => {
    expect(isRouterKeylimitExhaustedError("max_tokens parameter must be a positive integer")).toBe(
      false,
    );
  });

  it("matches across newlines (defends against upstream wrapping/reformatting)", () => {
    expect(
      isRouterKeylimitExhaustedError(
        "APIError: This request requires more credits, or\nfewer max_tokens. You requested up to 32000 tokens",
      ),
    ).toBe(true);
    expect(
      isRouterKeylimitExhaustedError(
        "You requested up to 32000 tokens,\nbut can only afford 22800",
      ),
    ).toBe(true);
  });
});

describe("a status no pattern knows", () => {
  it("is recorded as HTTP <n> so a silent-model failure names it", () => {
    expect(detectProviderError('{"status": 404, "message": "model not found"}')).toBe("HTTP 404");
    expect(detectProviderError("request failed status_code=408")).toBe("HTTP 408");
    expect(detectProviderError('APICallError statusCode: 529, "overloaded"')).toBe("HTTP 529");
  });

  it("keeps every classification that already claims the line", () => {
    expect(detectProviderError('{"status": 429}')).toBe("rate limited (429)");
    expect(detectProviderError('{"status": 401}')).toBe("auth error (401)");
    expect(detectProviderError('{"status": 400, "message": "quota exceeded"}')).toBe("quota error");
  });

  it("ignores a number that is not beside a status key, and a success status", () => {
    expect(detectProviderError("fetched 404 rows in 12s")).toBeNull();
    expect(detectProviderError("commit 3f404ab merged")).toBeNull();
    expect(detectProviderError('{"status": 200}')).toBeNull();
  });
});

describe("Claude Code autocompact thrashing", () => {
  const thrash =
    "Autocompact is thrashing: the context refilled to the limit within 3 turns of the previous compact, 3 times in a row";

  it("is a context-window failure, not a provider outage", () => {
    expect(detectProviderError(thrash)).toBe("context window exceeded (autocompact thrashing)");
    expect(detectProviderError("auto-compact thrashing detected, giving up")).toBe(
      "context window exceeded (autocompact thrashing)",
    );
    expect(detectProviderError("thrashing in the autocompact loop")).toBe(
      "context window exceeded (autocompact thrashing)",
    );
  });

  it("does not claim ordinary compaction or unrelated thrashing", () => {
    expect(detectProviderError("autocompact finished, 41k tokens freed")).toBeNull();
    expect(detectProviderError("disk thrashing on the runner")).toBeNull();
  });
});

describe("withRateLimitReset", () => {
  const now = Date.UTC(2026, 11, 8, 12, 0, 0);
  const at = (secondsAhead: number) => now / 1000 + secondsAhead;

  it("puts the reported reset on a rate-limit or usage-cap label", () => {
    expect(withRateLimitReset("rate limited", at(5400), now)).toBe(
      "rate limited (resets in 1h 30m)",
    );
    expect(withRateLimitReset("rate limited (429)", at(90000), now)).toBe(
      "rate limited (429) (resets in 1d 1h)",
    );
    expect(withRateLimitReset("provider usage limit reached", at(120), now)).toBe(
      "provider usage limit reached (resets in 2m)",
    );
  });

  it("replaces a reset worked out from prose with the reported one", () => {
    expect(
      withRateLimitReset("provider usage limit reached (resets in 4h 34m)", at(3600), now),
    ).toBe("provider usage limit reached (resets in 1h)");
  });

  it("accepts a millisecond timestamp", () => {
    expect(withRateLimitReset("rate limited", now + 5400_000, now)).toBe(
      "rate limited (resets in 1h 30m)",
    );
  });

  it("leaves other labels, a past or missing reset, and a bad number alone", () => {
    expect(withRateLimitReset("auth error (401)", at(3600), now)).toBe("auth error (401)");
    expect(withRateLimitReset("rate limited", at(-60), now)).toBe("rate limited");
    expect(withRateLimitReset("rate limited", undefined, now)).toBe("rate limited");
    expect(withRateLimitReset("rate limited", Number.NaN, now)).toBe("rate limited");
  });
});

describe("rateLimitResetMs", () => {
  it("reads epoch seconds, and milliseconds from a producer that sends them", () => {
    expect(rateLimitResetMs(1_800_000_000)).toBe(1_800_000_000_000);
    expect(rateLimitResetMs(1_800_000_000_000)).toBe(1_800_000_000_000);
  });
});
