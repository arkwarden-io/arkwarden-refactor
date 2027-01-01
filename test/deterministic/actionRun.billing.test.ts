// REF-61 and REF-62: the model a run may use and what it says when the Cloud refuses one, with the
// whole Action run against local stand-ins. Opt in with ARKWARDEN_ACTION_E2E=1.
import { afterEach, describe, expect, it } from "vitest";
import { ACTION_E2E, AWS_PROVIDER, OPEN_SSH } from "../harness/actionScript.ts";
import { OWNER, REPO, runAction, type StandIns, startStandIns } from "../harness/actionStandIns.ts";

let s: StandIns | undefined;
afterEach(async () => {
  await s?.close();
  s = undefined;
});

const BILLING = `https://arkwarden.io/o/${OWNER}/billing`;

async function run(options: {
  mint?: { status: number; body: unknown };
  inputs?: Record<string, string>;
}) {
  s = await startStandIns(
    { "versions.tf": AWS_PROVIDER, "sg.tf": OPEN_SSH },
    {
      private: true,
      cloud: (r) => {
        if (r.path.endsWith("/run-context") && options.mint) {
          return { status: 200, body: { settings: null, apiToken: "akw_standin", plan: "payg" } };
        }
        if (r.path === "/api/proxy-token") return options.mint;
        return undefined;
      },
    },
  );
  const result = await runAction(s, {
    inputs: {
      mode: "Remediate",
      shell: "disabled",
      ...(options.mint ? { api_token: "akw_standin", model: "anthropic/claude-opus" } : {}),
      ...options.inputs,
    },
    event: {
      repository: { full_name: `${OWNER}/${REPO}`, private: true, visibility: "private" },
      sender: { login: "dev" },
      inputs: {},
    },
    env: { API_URL: `${s.url}/cloud` },
  });
  return { s, result, mints: s.requests.filter((r) => r.path === "/api/proxy-token") };
}

/** nothing was pushed, opened or sent to a model */
function expectNothingDone(s: StandIns) {
  expect([...s.remoteBranches().keys()]).toEqual(["main"]);
  expect(s.pulls).toEqual([]);
  expect(s.modelRequests).toEqual([]);
}

describe.skipIf(!ACTION_E2E)("the model a run may use", () => {
  it("refuses the free model on a private repository and names the ways out", {
    timeout: 600_000,
  }, async () => {
    const { s, result } = await run({});
    const shown = `${result.summary}\n${result.log}`;
    expect(result.code, result.log).not.toBe(0);
    expect(shown).toContain("allow_free_model");
    expect(shown).toMatch(/ANTHROPIC_API_KEY|model key for your provider/i);
    expect(shown).toMatch(/ArkWarden Cloud|arkwarden\.io/);
    expectNothingDone(s);
  });

  const cloud = (status: number, code: string, message: string) => ({
    status,
    body: { code, message },
  });
  it.each([
    [
      "a Free organisation",
      cloud(402, "router_requires_card", "Add a payment method to use managed models."),
    ],
    ["a declined card", cloud(402, "card_declined", "Your card was declined: insufficient_funds.")],
    [
      "a card that needs 3D Secure",
      cloud(402, "authentication_required", "Your card issuer asks for 3D Secure."),
    ],
    [
      "an empty prepaid balance",
      cloud(402, "prepaid_balance_empty", "Your prepaid balance is used up."),
    ],
    ["the monthly cap", cloud(402, "router_over_cap", "The monthly cap of $50 is reached.")],
    ["a past due subscription", cloud(402, "past_due", "The last invoice is unpaid.")],
    [
      "a frozen organisation",
      cloud(402, "managed_models_frozen", "An admin paused managed models."),
    ],
    [
      "a model above the plan",
      cloud(403, "router_requires_upgrade", "openai/gpt-6.3-astra needs the Business tier."),
    ],
  ])(
    "stops for %s with the Cloud's message and the billing link",
    { timeout: 600_000 },
    async (_name, mint) => {
      const { s, result, mints } = await run({ mint });
      expect(mints.length, result.log).toBeGreaterThan(0);
      expect(result.code, result.log).not.toBe(0);
      expect(result.summary, result.log).toContain(mint.body.message);
      expect(result.summary).toContain(BILLING);
      expectNothingDone(s);
    },
  );

  it("words a 503 from the Cloud as the service's failure", { timeout: 600_000 }, async () => {
    const { s, result } = await run({ mint: { status: 503, body: {} } });
    expect(result.code, result.log).not.toBe(0);
    expect(result.summary, result.log).toMatch(/temporarily unavailable|could not be reached/);
    expect(result.summary).not.toMatch(/card|declined|balance is empty/i);
    expectNothingDone(s);
  });
});
