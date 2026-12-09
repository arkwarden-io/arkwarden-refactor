import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentDiagnostic } from "#app/utils/agent/agentHangReport";
import { BillingError } from "#app/utils/cloud/billingErrors";
import { renderRunError } from "#app/utils/run/runErrorRenderer";

const repo = { owner: "acme", name: "widget" };

describe("renderRunError a run stopped ahead of the job's timeout-minutes", () => {
  const raw =
    "run stopped ahead of the job's timeout-minutes (20): GitHub cancels the job at that limit, so the run stopped with time left to report";

  it("names the limit and the fix on both surfaces, instead of a bare 'Run failed'", () => {
    const result = renderRunError({ errorMessage: raw, repo, agentDiagnostic: undefined });
    expect(result.comment).toContain("`timeout-minutes: 20`");
    expect(result.comment).toContain("Raise `timeout-minutes`");
    expect(result.comment).not.toContain("Run failed");
    expect(result.summary).toBe(`### ❌ ArkWarden stopped\n\n${result.comment}`);
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("renderRunError BYOK provider billing exhausted (#835)", () => {
  const deepseekRaw =
    '» provider error detected (provider billing exhausted): ERROR providerID=deepseek modelID=deepseek-v4-pro error={"name":"AI_APICallError","message":"Insufficient Balance"}';

  const anthropicRaw =
    "APIError: Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";

  const opencodeZenRaw = "CreditsError: account out of free usage";

  it("renders DeepSeek billing-exhausted with provider-specific dashboard link", () => {
    const result = renderRunError({
      errorMessage: deepseekRaw,
      repo,
      agentDiagnostic: undefined,
    });
    expect(result.summary).toContain("`deepseek` account is out of credit");
    expect(result.summary).toContain("https://platform.deepseek.com/top_up");
    expect(result.summary).toContain("### ❌ ArkWarden failed");
    expect(result.comment).toContain("`deepseek` account is out of credit");
    expect(result.comment).not.toContain("### ❌ ArkWarden failed");
  });

  it("matches Anthropic 'credit balance is too low' (#835 Anthropic case)", () => {
    const result = renderRunError({
      errorMessage: anthropicRaw,
      repo,
      agentDiagnostic: undefined,
    });
    expect(result.comment).toContain("out of credit");
  });

  it("matches OpenCode Zen CreditsError shape", () => {
    const result = renderRunError({
      errorMessage: opencodeZenRaw,
      repo,
      agentDiagnostic: undefined,
    });
    expect(result.comment).toContain("out of credit");
  });

  it("falls through to a generic CTA when providerID cannot be parsed", () => {
    const result = renderRunError({
      errorMessage: "Insufficient balance — provider response with no providerID tag",
      repo,
      agentDiagnostic: undefined,
    });
    expect(result.comment).toContain("Your provider account is out of credit");
    expect(result.comment).not.toContain("Your your");
    expect(result.comment).toContain("Top up your provider account");
  });
});

describe("renderRunError OpenCode Zen free-tier gate", () => {
  const raw =
    'AI_APICallError: 403 {"type":"error","error":{"type":"FreeTierError","message":"The free tier can only be used from within OpenCode"}}';

  it("names the tool-list cause on both surfaces instead of a key rotation", () => {
    const result = renderRunError({ errorMessage: raw, repo, agentDiagnostic: undefined });
    expect(result.comment).toContain("free tier refused a request");
    expect(result.comment).toContain("`opencode.json`");
    expect(result.comment).toContain(raw);
    expect(result.summary).toContain("### ❌ ArkWarden failed");
  });

  it("links Anthropic billing on the host it now lives on", () => {
    const result = renderRunError({
      errorMessage: "APIError: Your credit balance is too low to access the Anthropic API.",
      repo,
      agentDiagnostic: undefined,
    });
    expect(result.comment).toContain("https://platform.claude.com/settings/billing");
  });
});

describe("renderRunError ProviderModelNotFoundError (#816)", () => {
  const staleFreeRaw =
    'ProviderModelNotFoundError: {"providerID":"opencode","modelID":"retired-free-model","suggestions":["deepseek-v4-flash-free"]}';

  const bigPickleRaw =
    'ProviderModelNotFoundError: {"providerID":"opencode","modelID":"big-pickle","suggestions":[]}';

  it("renders actionable copy for a stale free fallback model id", () => {
    const result = renderRunError({
      errorMessage: staleFreeRaw,
      repo,
      agentDiagnostic: undefined,
    });
    expect(result.summary).toContain("ArkWarden's free fallback model is no longer available");
    expect(result.summary).toContain("`acme/widget`");
    expect(result.summary).toContain("retired-free-model");
    expect(result.comment).toBe(result.summary);
  });

  it("renders the same classifier when big-pickle is missing from opencode catalog", () => {
    const result = renderRunError({
      errorMessage: bigPickleRaw,
      repo,
      agentDiagnostic: undefined,
    });
    expect(result.summary).toContain("ArkWarden's free fallback model is no longer available");
    expect(result.summary).toContain("big-pickle");
  });

  it("does not misclassify unrelated failures as fallback-catalog errors", () => {
    const result = renderRunError({
      errorMessage: "activity timeout after 900s",
      repo,
      agentDiagnostic: undefined,
    });
    expect(result.summary).not.toContain("free fallback model is no longer available");
  });
});

describe("renderRunError absent credential (upstream #1256)", () => {
  const raw =
    "AI_LoadAPIKeyError: OpenAI API key is missing. Pass it using the 'apiKey' parameter or the OPENAI_API_KEY environment variable.";

  it("renders the no-credential CTA on both surfaces, not the rotate-your-key one", () => {
    vi.stubEnv("API_URL", "https://api.arkwarden.io");
    const result = renderRunError({ errorMessage: raw, repo, agentDiagnostic: undefined });
    expect(result.summary).toContain("### ❌ ArkWarden failed");
    expect(result.summary).toContain("No credential reached the model provider");
    expect(result.comment).toContain("No credential reached the model provider");
    expect(result.comment).toContain("/console/acme/widget");
    expect(result.comment).not.toContain("Rotate the key");
    expect(result.comment).not.toContain("### ❌ ArkWarden failed");
  });
});

describe("renderRunError console links need a configured backend", () => {
  // the AI SDK's full loadApiKey refusal: the matcher keys on its second sentence
  const raw =
    "AI_LoadAPIKeyError: OpenAI API key is missing. Pass it using the 'apiKey' parameter or the OPENAI_API_KEY environment variable.";

  it("leaves the Configure model link out when no backend is configured", () => {
    vi.stubEnv("API_URL", "");
    const result = renderRunError({ errorMessage: raw, repo, agentDiagnostic: undefined });
    expect(result.comment).toContain("No credential reached the model provider");
    expect(result.comment).toContain("Setup docs");
    expect(result.comment).not.toContain("/console/");
    expect(result.comment).not.toContain("Configure model");
  });
});

describe("renderRunError BYOK setup incomplete (upstream #1306)", () => {
  const routingSlugRaw =
    'BEDROCK_MODEL_ID env var is required when the model is set to "bedrock/byok". set it to an AWS Bedrock model ID from the Bedrock console.';
  const validatorRaw =
    "Google Vertex AI model selected but required configuration is missing: VERTEX_LOCATION.\n\nadd the missing secret(s)…";

  it("passes the routing-slug refusal through to the PR comment verbatim", () => {
    vi.stubEnv("API_URL", "https://api.arkwarden.io");
    const result = renderRunError({
      errorMessage: routingSlugRaw,
      repo,
      agentDiagnostic: undefined,
    });
    expect(result.comment).toContain("isn't fully set up yet");
    expect(result.comment).toContain(routingSlugRaw);
    expect(result.comment).toContain("/console/acme/widget");
    expect(result.comment).not.toBe("**Run failed.**");
  });

  it("passes the per-provider validator message through too", () => {
    const result = renderRunError({ errorMessage: validatorRaw, repo, agentDiagnostic: undefined });
    expect(result.comment).toContain("VERTEX_LOCATION");
    expect(result.summary).toContain("### ❌ ArkWarden failed");
  });

  it("does not republish text that merely QUOTES a setup error", () => {
    // a stop hook's own output can quote our message; matching anywhere in the
    // text would publish everything around it to the customer's PR.
    const quoted = `stop hook failed (exit code 1): saw "${routingSlugRaw}" in the log, plus 4 KB of private script output`;
    const result = renderRunError({ errorMessage: quoted, repo, agentDiagnostic: undefined });
    expect(result.comment).not.toContain("private script output");
    expect(result.comment).toContain("Run failed");
  });
});

describe("renderRunError hang explanation (upstream #1183, #1258)", () => {
  const diagnostic = (overrides: Partial<AgentDiagnostic>): AgentDiagnostic => ({
    label: "ArkWarden",
    recentStderr: [],
    lastProviderError: undefined,
    eventCount: 3,
    ...overrides,
  });

  it("keeps the hang body in the comment when ANY provider error explains it", () => {
    const result = renderRunError({
      errorMessage: "activity timeout: no output for 302s",
      repo,
      agentDiagnostic: diagnostic({ lastProviderError: "rate limited", sawModelOutput: true }),
    });
    expect(result.comment).toContain("likely cause: `rate limited`");
    expect(result.comment).not.toContain("Run failed.");
  });

  it("treats a provider that never returned a first token as explained", () => {
    const result = renderRunError({
      errorMessage: "activity timeout: no output for 120s",
      repo,
      agentDiagnostic: diagnostic({ sawModelOutput: false, idleSec: 120 }),
    });
    expect(result.comment).toContain("produced no output at all before the stall");
    expect(result.comment).not.toContain("Run failed.");
  });

  it("still collapses an unexplained hang to the one-liner", () => {
    const result = renderRunError({
      errorMessage: "activity timeout: no output for 302s",
      repo,
      agentDiagnostic: diagnostic({ sawModelOutput: true, idleSec: 302 }),
    });
    expect(result.summary).toContain("stopped emitting events for 302s");
    expect(result.comment).toContain("Run failed.");
    expect(result.comment).not.toContain("stopped emitting events");
  });
});

describe("renderRunError billing stops from the managed-model mint", () => {
  it("shows the Cloud's message and the billing page, not a card prompt, for an empty prepaid balance", () => {
    const thrown = new BillingError("Prepaid balance used up. Top up on the Billing page.", {
      code: "prepaid_balance_empty",
      fromCloud: true,
    });
    const result = renderRunError({
      errorMessage: thrown.message,
      repo: { owner: "acme", name: "widget" },
      agentDiagnostic: undefined,
      thrown,
    });
    for (const body of [result.summary, result.comment]) {
      expect(body).toContain("Prepaid balance used up.");
      expect(body).toContain("https://arkwarden.io/o/acme/billing");
      expect(body).not.toContain("Add a card");
    }
  });

  it("still classifies a mid-run key-budget message without a thrown BillingError", () => {
    const result = renderRunError({
      errorMessage: "This request requires more credits, or fewer max_tokens",
      repo: { owner: "acme", name: "widget" },
      agentDiagnostic: undefined,
    });
    expect(result.comment).toContain("cut short");
  });
});
