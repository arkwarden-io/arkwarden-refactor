/**
 * `terraform/tools/plan.ts` — cloud-credential collection for the plan tool.
 * Migrated verbatim from the `mcp/terraform.test.ts` monolith (E12).
 */

import { afterEach, describe, expect, it } from "vitest";
import { collectCloudCredentials } from "#app/mcp/terraform/tools/plan";

describe("collectCloudCredentials", () => {
  const touched = [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "GEMINI_API_KEY",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "AWS_BEARER_TOKEN_BEDROCK",
    "AWS_REGION",
  ];
  const saved: Record<string, string | undefined> = {};
  for (const k of touched) saved[k] = process.env[k];

  afterEach(() => {
    for (const k of touched) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("passes real cloud creds to terraform but NOT LLM/provider secret keys", () => {
    process.env.AWS_ACCESS_KEY_ID = "akia";
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    process.env.GOOGLE_APPLICATION_CREDENTIALS = "/creds.json";
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "gemini-key"; // must NOT leak (Gemini LLM key)
    process.env.GEMINI_API_KEY = "gemini-key-2"; // must NOT leak
    process.env.ANTHROPIC_API_KEY = "anthropic-key"; // must NOT leak
    process.env.OPENAI_API_KEY = "openai-key"; // must NOT leak (BYOK is multi-provider)
    process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-key"; // must NOT leak — Bedrock LLM key, despite AWS_ prefix
    process.env.AWS_REGION = "eu-west-1"; // MUST pass — a legit terraform/cloud setting

    const env = collectCloudCredentials();
    expect(env.AWS_ACCESS_KEY_ID).toBe("akia");
    expect(env.AWS_SECRET_ACCESS_KEY).toBe("secret");
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBe("/creds.json");
    expect(env.AWS_REGION).toBe("eu-west-1");
    expect(env.GOOGLE_GENERATIVE_AI_API_KEY).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.AWS_BEARER_TOKEN_BEDROCK).toBeUndefined();
  });
});
