import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  formatApiKeyErrorSummary,
  isApiKeyAuthError,
  isByokSetupError,
  validateAgentApiKey,
} from "#app/utils/agent/apiKeys";

const savedEnv = { ...process.env };

const ENV_KEYS_TO_STRIP = [
  /_API_KEY$/,
  /^CLAUDE_CODE_OAUTH_TOKEN$/,
  /^ANTHROPIC_AUTH_TOKEN$/,
  /^CODEX_AUTH_JSON$/,
  /^AWS_BEARER_TOKEN_BEDROCK$/,
  /^AWS_ACCESS_KEY_ID$/,
  /^AWS_SECRET_ACCESS_KEY$/,
  /^AWS_SESSION_TOKEN$/,
  /^AWS_REGION$/,
  /^BEDROCK_MODEL_ID$/,
  /^GOOGLE_APPLICATION_CREDENTIALS$/,
  /^GOOGLE_CLOUD_PROJECT$/,
  /^VERTEX_SERVICE_ACCOUNT_JSON$/,
  /^VERTEX_LOCATION$/,
  /^VERTEX_MODEL_ID$/,
  /^ANTHROPIC_FEDERATION_RULE_ID$/,
  /^ANTHROPIC_ORGANIZATION_ID$/,
];

beforeEach(() => {
  for (const key of Object.keys(process.env)) {
    if (ENV_KEYS_TO_STRIP.some((re) => re.test(key))) delete process.env[key];
  }
});

afterEach(() => {
  process.env = { ...savedEnv };
});

const opencode = { name: "opencode" };
const claude = { name: "claude" };
const owner = "test-owner";
const name = "test-repo";

describe("validateAgentApiKey — opencode", () => {
  it("passes when the resolved model is in the authorized set", () => {
    expect(() =>
      validateAgentApiKey({
        agent: opencode,
        model: "anthropic/claude-opus-4-7",
        authorized: new Set(["anthropic/claude-opus-4-7"]),
        owner,
        name,
      }),
    ).not.toThrow();
  });

  it("throws when the resolved model is absent from the authorized set", () => {
    expect(() =>
      validateAgentApiKey({
        agent: opencode,
        model: "anthropic/claude-opus-4-7",
        authorized: new Set(),
        owner,
        name,
      }),
    ).toThrow("no API key found");
  });

  it("passes the auto-select path when the authorized set is non-empty", () => {
    expect(() =>
      validateAgentApiKey({
        agent: opencode,
        model: undefined,
        authorized: new Set(["opencode/big-pickle"]),
        owner,
        name,
      }),
    ).not.toThrow();
  });

  it("throws the auto-select path when the authorized set is empty", () => {
    expect(() =>
      validateAgentApiKey({
        agent: opencode,
        model: undefined,
        authorized: new Set(),
        owner,
        name,
      }),
    ).toThrow("no API key found");
  });
});

describe("validateAgentApiKey — claude (static Anthropic check)", () => {
  it("passes when ANTHROPIC_API_KEY is set", () => {
    process.env.ANTHROPIC_API_KEY = "sk-test";
    expect(() =>
      validateAgentApiKey({
        agent: claude,
        model: "anthropic/claude-opus-4-7",
        authorized: new Set(),
        owner,
        name,
      }),
    ).not.toThrow();
  });

  it("passes when CLAUDE_CODE_OAUTH_TOKEN is set", () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "oauth-test";
    expect(() =>
      validateAgentApiKey({
        agent: claude,
        model: "anthropic/claude-opus-4-7",
        authorized: new Set(),
        owner,
        name,
      }),
    ).not.toThrow();
  });

  it("passes on workload identity federation alone, with no key", () => {
    process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_123";
    process.env.ANTHROPIC_ORGANIZATION_ID = "org-456";
    expect(() =>
      validateAgentApiKey({
        agent: claude,
        model: "anthropic/claude-opus-4-7",
        authorized: new Set(),
        owner,
        name,
      }),
    ).not.toThrow();
    expect(() =>
      validateAgentApiKey({ agent: claude, model: undefined, authorized: new Set(), owner, name }),
    ).not.toThrow();
  });

  it("does not count half a federation config as a credential", () => {
    process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_123";
    expect(() =>
      validateAgentApiKey({
        agent: claude,
        model: "anthropic/claude-opus-4-7",
        authorized: new Set(),
        owner,
        name,
      }),
    ).toThrow("no API key found");
  });

  it("throws when neither Anthropic credential is set", () => {
    expect(() =>
      validateAgentApiKey({
        agent: claude,
        model: "anthropic/claude-opus-4-7",
        authorized: new Set(),
        owner,
        name,
      }),
    ).toThrow("no API key found");
  });
});

describe("validateAgentApiKey — Bedrock routing", () => {
  const params = {
    agent: opencode,
    authorized: new Set<string>(),
    owner,
    name,
  };

  it("passes with AWS_BEARER_TOKEN_BEDROCK + AWS_REGION + BEDROCK_MODEL_ID", () => {
    process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-token";
    process.env.AWS_REGION = "eu-west-2";
    process.env.BEDROCK_MODEL_ID = "eu.anthropic.claude-opus-4-7";
    expect(() => validateAgentApiKey({ ...params, model: "bedrock/byok" })).not.toThrow();
  });

  it("rejects AWS access keys as Bedrock auth and points at the bearer token", () => {
    process.env.AWS_ACCESS_KEY_ID = "AKIA-test";
    process.env.AWS_SECRET_ACCESS_KEY = "secret-test";
    process.env.AWS_REGION = "eu-west-2";
    process.env.BEDROCK_MODEL_ID = "amazon.nova-pro-v1:0";
    let message = "";
    try {
      validateAgentApiKey({ ...params, model: "bedrock/byok" });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("AWS_BEARER_TOKEN_BEDROCK");
    expect(message).not.toContain("may be substituted");
    expect(message).not.toContain("or AWS_ACCESS_KEY_ID");
  });

  it("throws when BEDROCK_MODEL_ID is missing", () => {
    process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-token";
    process.env.AWS_REGION = "eu-west-2";
    expect(() => validateAgentApiKey({ ...params, model: "bedrock/byok" })).toThrow(
      "BEDROCK_MODEL_ID",
    );
  });

  // regression: main.ts passes the post-resolveModel value into
  // validateAgentApiKey, which for Bedrock is the raw AWS model ID (no `/`).
  it("accepts a raw Bedrock model ID without throwing", () => {
    process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-token";
    process.env.AWS_REGION = "eu-west-2";
    process.env.BEDROCK_MODEL_ID = "eu.anthropic.claude-opus-4-6-v1";
    expect(() =>
      validateAgentApiKey({
        ...params,
        model: "eu.anthropic.claude-opus-4-6-v1",
      }),
    ).not.toThrow();
  });

  it("throws on raw Bedrock model ID when AWS auth is missing", () => {
    process.env.AWS_REGION = "eu-west-2";
    process.env.BEDROCK_MODEL_ID = "eu.anthropic.claude-opus-4-6-v1";
    expect(() =>
      validateAgentApiKey({
        ...params,
        model: "eu.anthropic.claude-opus-4-6-v1",
      }),
    ).toThrow("AWS_BEARER_TOKEN_BEDROCK");
  });

  // a slash-less model matching NEITHER sentinel did not come from a routing
  // slug — it is an unknown slug resolveModel passed through, and "Bedrock model
  // selected but…" is advice about a provider the user never picked.
  it("does not give Bedrock advice for a slash-less model that matches no sentinel", () => {
    expect(() =>
      validateAgentApiKey({
        ...params,
        model: "not-a-real-slug",
      }),
    ).toThrow(/no API key found/);
    expect(() =>
      validateAgentApiKey({
        ...params,
        model: "not-a-real-slug",
      }),
    ).not.toThrow(/Bedrock model/);
  });
});

describe("isByokSetupError", () => {
  const slugRefusal =
    'VERTEX_MODEL_ID env var is required when the model is set to "vertex/byok". set it…';
  const validator = "Bedrock model selected but required configuration is missing: AWS_REGION.";

  it("matches the federation setup errors, so a PR comment carries them", () => {
    expect(
      isByokSetupError(
        "Anthropic federation is not set up: the job has no OIDC request credentials.",
      ),
    ).toBe(true);
    expect(isByokSetupError("see: Anthropic federation is not set up: quoted")).toBe(false);
  });

  it("matches both setup layers from character zero", () => {
    expect(isByokSetupError(slugRefusal)).toBe(true);
    expect(isByokSetupError(validator)).toBe(true);
    expect(
      isByokSetupError("Google Vertex AI model selected but required configuration is missing: X."),
    ).toBe(true);
    expect(
      isByokSetupError(
        "OpenAI-compatible endpoint selected but required configuration is missing: X.",
      ),
    ).toBe(true);
  });

  it("rejects text that merely contains a setup error", () => {
    expect(isByokSetupError(`stop hook failed: ${slugRefusal}`)).toBe(false);
    expect(isByokSetupError(`  ${validator}`)).toBe(false);
  });

  it("rejects unrelated errors", () => {
    expect(isByokSetupError("no API key found")).toBe(false);
    expect(isByokSetupError("Invalid API key")).toBe(false);
  });
});

describe("validateAgentApiKey — Vertex routing", () => {
  const params = {
    agent: opencode,
    authorized: new Set<string>(),
    owner,
    name,
  };

  it("passes with service-account JSON + project + location + model id", () => {
    process.env.VERTEX_SERVICE_ACCOUNT_JSON = "{}";
    process.env.GOOGLE_CLOUD_PROJECT = "test-project";
    process.env.VERTEX_LOCATION = "europe-west2";
    process.env.VERTEX_MODEL_ID = "claude-opus-4-1@20250805";
    expect(() => validateAgentApiKey({ ...params, model: "vertex/byok" })).not.toThrow();
  });

  it("throws when VERTEX_MODEL_ID is missing", () => {
    process.env.VERTEX_SERVICE_ACCOUNT_JSON = "{}";
    process.env.GOOGLE_CLOUD_PROJECT = "test-project";
    process.env.VERTEX_LOCATION = "europe-west2";
    expect(() => validateAgentApiKey({ ...params, model: "vertex/byok" })).toThrow(
      "VERTEX_MODEL_ID",
    );
  });

  it("accepts a raw Vertex model ID without throwing", () => {
    process.env.VERTEX_SERVICE_ACCOUNT_JSON = "{}";
    process.env.GOOGLE_CLOUD_PROJECT = "test-project";
    process.env.VERTEX_LOCATION = "europe-west2";
    process.env.VERTEX_MODEL_ID = "gemini-2.5-pro";
    expect(() => validateAgentApiKey({ ...params, model: "gemini-2.5-pro" })).not.toThrow();
  });

  it("throws on raw Vertex model ID when auth is missing", () => {
    process.env.GOOGLE_CLOUD_PROJECT = "test-project";
    process.env.VERTEX_LOCATION = "europe-west2";
    process.env.VERTEX_MODEL_ID = "gemini-2.5-pro";
    expect(() => validateAgentApiKey({ ...params, model: "gemini-2.5-pro" })).toThrow(
      "VERTEX_SERVICE_ACCOUNT_JSON",
    );
  });
});

describe("validateAgentApiKey — claude auto-select (no model)", () => {
  it("passes when ANTHROPIC_API_KEY is set", () => {
    process.env.ANTHROPIC_API_KEY = "sk-test";
    expect(() =>
      validateAgentApiKey({
        agent: claude,
        model: undefined,
        authorized: new Set(),
        owner,
        name,
      }),
    ).not.toThrow();
  });

  it("passes when CLAUDE_CODE_OAUTH_TOKEN is set", () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "oauth-test";
    expect(() =>
      validateAgentApiKey({
        agent: claude,
        model: undefined,
        authorized: new Set(),
        owner,
        name,
      }),
    ).not.toThrow();
  });

  it("throws when neither Anthropic credential is set", () => {
    expect(() =>
      validateAgentApiKey({
        agent: claude,
        model: undefined,
        authorized: new Set(),
        owner,
        name,
      }),
    ).toThrow("no API key found");
  });
});

describe("validateAgentApiKey — Bedrock auth shape edge cases", () => {
  const params = {
    agent: opencode,
    authorized: new Set<string>(),
    owner,
    name,
  };

  it("treats an access key without a bearer token as missing auth", () => {
    process.env.AWS_ACCESS_KEY_ID = "AKIA-test";
    process.env.AWS_REGION = "eu-west-2";
    process.env.BEDROCK_MODEL_ID = "eu.anthropic.claude-opus-4-7";
    expect(() => validateAgentApiKey({ ...params, model: "bedrock/byok" })).toThrow(
      "Bedrock model selected but required configuration is missing: AWS_BEARER_TOKEN_BEDROCK.",
    );
  });

  it("lists AWS_REGION when only the region is missing", () => {
    process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-token";
    process.env.BEDROCK_MODEL_ID = "eu.anthropic.claude-opus-4-7";
    expect(() => validateAgentApiKey({ ...params, model: "bedrock/byok" })).toThrow("AWS_REGION");
  });
});

describe("validateAgentApiKey — Vertex project resolution", () => {
  const params = {
    agent: opencode,
    authorized: new Set<string>(),
    owner,
    name,
  };

  it("accepts the project id embedded in the service-account JSON", () => {
    process.env.VERTEX_SERVICE_ACCOUNT_JSON = '{"project_id":"embedded-project"}';
    process.env.VERTEX_LOCATION = "europe-west2";
    process.env.VERTEX_MODEL_ID = "claude-opus-4-1@20250805";
    expect(() => validateAgentApiKey({ ...params, model: "vertex/byok" })).not.toThrow();
  });

  it("lists VERTEX_LOCATION when only the location is missing", () => {
    process.env.VERTEX_SERVICE_ACCOUNT_JSON = '{"project_id":"embedded-project"}';
    process.env.VERTEX_MODEL_ID = "claude-opus-4-1@20250805";
    expect(() => validateAgentApiKey({ ...params, model: "vertex/byok" })).toThrow(
      "VERTEX_LOCATION",
    );
  });

  it("lists GOOGLE_CLOUD_PROJECT when neither env nor the JSON carries a project id", () => {
    process.env.VERTEX_SERVICE_ACCOUNT_JSON = '{"client_email":"sa@example.iam"}';
    process.env.VERTEX_LOCATION = "europe-west2";
    process.env.VERTEX_MODEL_ID = "claude-opus-4-1@20250805";
    expect(() => validateAgentApiKey({ ...params, model: "vertex/byok" })).toThrow(
      "GOOGLE_CLOUD_PROJECT",
    );
  });
});

describe("isApiKeyAuthError", () => {
  it("matches the missing-key marker thrown by validateAgentApiKey", () => {
    expect(isApiKeyAuthError("no API key found. ArkWarden needs ...")).toBe(true);
  });

  it("matches Claude CLI 401 strings", () => {
    expect(isApiKeyAuthError("Invalid API key · Fix external API key")).toBe(true);
  });

  it("matches OpenAI / OpenRouter 401 phrasings", () => {
    expect(isApiKeyAuthError("ProviderAuthError: User not found")).toBe(true);
    expect(isApiKeyAuthError("401 Invalid authentication")).toBe(true);
  });

  // see #782 — direct-Anthropic 401 shape (revoked / mistyped / rotated
  // ANTHROPIC_API_KEY) reaches us via Claude CLI as a JSON dump, not as
  // any of the canonical "Invalid API key" strings.
  it("matches direct-Anthropic 401 shapes", () => {
    expect(
      isApiKeyAuthError(
        'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"Invalid bearer token"}}',
      ),
    ).toBe(true);
    expect(
      isApiKeyAuthError(
        "» ArkWarden result error: subtype=success, api_error_status=401, message=Failed to authenticate.",
      ),
    ).toBe(true);
  });

  // expired-credential shapes (#931): Bedrock short-lived bearer (403, not 401),
  // OAuth-token expiry, and the Codex refresh chain failing — plus DeepSeek's
  // invalid-key shape (#960).
  it("matches expired-credential and DeepSeek invalid-key shapes", () => {
    expect(
      isApiKeyAuthError(
        '##[error]action failed: Failed to authenticate. API Error: 403 {"Message":"*** has expired"}',
      ),
    ).toBe(true);
    expect(
      isApiKeyAuthError("Your authentication token has expired. Please try signing in again."),
    ).toBe(true);
    expect(isApiKeyAuthError("Token refresh failed: 401")).toBe(true);
    expect(isApiKeyAuthError("Your api key: sk-xxxx is invalid")).toBe(true);
  });

  it("ignores unrelated errors", () => {
    expect(isApiKeyAuthError("git fetch failed")).toBe(false);
    expect(isApiKeyAuthError("")).toBe(false);
    // GitHub-side installation-token expiry is not an LLM key problem
    expect(isApiKeyAuthError("This installation access token has expired.")).toBe(false);
    // generic auth chatter (e.g. a customer test suite in agent stderr) must not
    // match — only the anchored "Failed to authenticate. API Error:" shape does
    expect(isApiKeyAuthError("Failed to authenticate with internal-service")).toBe(false);
  });
});

describe("formatApiKeyErrorSummary — keyless", () => {
  it("does not tell a federation run to rotate a key it does not have", () => {
    process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_123";
    process.env.ANTHROPIC_ORGANIZATION_ID = "org-456";
    const msg = formatApiKeyErrorSummary({
      owner: "acme",
      name: "repo",
      raw: "Failed to authenticate. API Error: 401 authentication_error",
    });
    expect(msg).toContain("workload identity federation");
    expect(msg).toContain("no API key to rotate");
    expect(msg).not.toContain("Rotate the key");
  });
});

describe("formatApiKeyErrorSummary", () => {
  it("renders the missing-key body when the raw error contains the marker", () => {
    const msg = formatApiKeyErrorSummary({
      owner: "acme",
      name: "repo",
      raw: "no API key found in this run",
    });
    expect(msg).toContain("no API key found");
    expect(msg).toContain("https://github.com/acme/repo/settings/secrets/actions");
    expect(msg).toContain("/console/acme/repo");
    expect(msg).toContain("https://discord.gg/8y96raFg8e");
  });

  it("renders the invalid-key body for any other auth error", () => {
    const msg = formatApiKeyErrorSummary({
      owner: "acme",
      name: "repo",
      raw: "Invalid API key · Fix external API key",
    });
    expect(msg).toContain("rejected");
    expect(msg).toContain("https://github.com/acme/repo/settings/secrets/actions");
    expect(msg).toContain("https://discord.gg/8y96raFg8e");
  });

  // #931: an EXPIRED subscription/OAuth/Bedrock-bearer credential needs re-issuing,
  // not key rotation — so it gets a distinct CTA.
  it("renders the re-issue copy for an expired credential", () => {
    const msg = formatApiKeyErrorSummary({
      owner: "acme",
      name: "repo",
      raw: 'Failed to authenticate. API Error: 403 {"Message":"*** has expired"}',
    });
    expect(msg).toContain("credential expired");
    expect(msg).toContain("AWS_BEARER_TOKEN_BEDROCK");
    expect(msg).not.toContain("rejected");
  });
});

describe("validateAgentApiKey — truncated opencode catalog (upstream #1109)", () => {
  // `opencode models` intermittently exits 0 having printed only an
  // alphabetical PREFIX of its catalog, so an absent entry is not proof the key
  // is missing — a run passed or failed purely on where its slug sorted against
  // the cut. the model's own env var resolves from the provider table, which
  // that truncation cannot reach.
  it("passes an absent model when the provider's own env var is set", () => {
    process.env.ANTHROPIC_API_KEY = "sk-test";
    expect(() =>
      validateAgentApiKey({
        agent: opencode,
        model: "anthropic/claude-opus-4-7",
        // a NON-empty set: opencode answered, it just answered short.
        authorized: new Set(["openai/gpt-5.6"]),
        owner,
        name,
      }),
    ).not.toThrow();
  });

  it("still throws for an absent model when no provider key is present", () => {
    expect(() =>
      validateAgentApiKey({
        agent: opencode,
        model: "anthropic/claude-opus-4-7",
        authorized: new Set(["openai/gpt-5.6"]),
        owner,
        name,
      }),
    ).toThrow(/no API key found/);
  });
});

describe("validateAgentApiKey — Anthropic gateway token (upstream #1245)", () => {
  // ANTHROPIC_AUTH_TOKEN is Claude Code's gateway bearer: the same credential as
  // ANTHROPIC_API_KEY, sent as `Authorization: Bearer`. It is recognised on the
  // claude path only — never in the catalog's provider envVars, which gate the
  // opencode path, because opencode cannot use it.
  it("accepts ANTHROPIC_AUTH_TOKEN on the claude path with a model", () => {
    process.env.ANTHROPIC_AUTH_TOKEN = "gw-test";
    expect(() =>
      validateAgentApiKey({
        agent: claude,
        model: "anthropic/claude-opus-4-7",
        authorized: new Set(),
        owner,
        name,
      }),
    ).not.toThrow();
  });

  it("accepts ANTHROPIC_AUTH_TOKEN on the claude auto-select path", () => {
    process.env.ANTHROPIC_AUTH_TOKEN = "gw-test";
    expect(() =>
      validateAgentApiKey({
        agent: claude,
        model: undefined,
        authorized: new Set(),
        owner,
        name,
      }),
    ).not.toThrow();
  });

  it("does not wave an opencode run through on the gateway token", () => {
    process.env.ANTHROPIC_AUTH_TOKEN = "gw-test";
    expect(() =>
      validateAgentApiKey({
        agent: opencode,
        model: "anthropic/claude-opus-4-7",
        authorized: new Set(["openai/gpt-5.6"]),
        owner,
        name,
      }),
    ).toThrow(/no API key found/);
  });
});
