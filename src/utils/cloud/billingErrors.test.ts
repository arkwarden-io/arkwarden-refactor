import { describe, expect, it } from "vitest";
import {
  BillingError,
  formatBillingErrorSummary,
  formatTransientErrorSummary,
  TransientError,
} from "#app/utils/cloud/billingErrors";

describe("BillingError", () => {
  it("defaults the classification fields", () => {
    const error = new BillingError("payment failed");
    expect(error.name).toBe("BillingError");
    expect(error.message).toBe("payment failed");
    expect(error.code).toBeNull();
    expect(error.declineCode).toBeNull();
    expect(error.needsReauthentication).toBe(false);
  });

  it("keeps the provided classification fields", () => {
    const error = new BillingError("declined", {
      code: "router_requires_card",
      declineCode: "insufficient_funds",
      needsReauthentication: true,
    });
    expect(error.code).toBe("router_requires_card");
    expect(error.declineCode).toBe("insufficient_funds");
    expect(error.needsReauthentication).toBe(true);
  });
});

describe("formatBillingErrorSummary", () => {
  it("heads a repository token limit as such, never as an empty balance", () => {
    for (const fromCloud of [true, false]) {
      const msg = formatBillingErrorSummary(
        new BillingError("Wait for one of those runs.", {
          code: "prepaid_repo_limit",
          fromCloud,
        }),
        "acme",
      );
      expect(msg).toContain("too many managed-model runs waiting to start");
      expect(msg).toContain("Wait for one of those runs.");
      expect(msg).not.toContain("balance is empty");
    }
  });

  const BILLING = "https://arkwarden.io/o/acme/billing";

  it("shows the Cloud's own message and its billing page for a prepaid balance that is empty", () => {
    const msg = formatBillingErrorSummary(
      new BillingError(
        "This organisation's prepaid AI balance is used up, or all of it is held for runs in progress. Top up on the Billing page, or set your own model key (BYO).",
        { code: "prepaid_balance_empty", fromCloud: true },
      ),
      "acme",
    );
    expect(msg).toContain("prepaid AI balance is not available");
    expect(msg).toContain("prepaid AI balance is used up");
    expect(msg).toContain(BILLING);
    expect(msg).not.toContain("Add a card");
  });

  it("says the cap was reached, not that a card is missing, for router_over_cap", () => {
    const msg = formatBillingErrorSummary(
      new BillingError("This organisation's monthly managed-model spend cap has been reached.", {
        code: "router_over_cap",
        fromCloud: true,
      }),
      "acme",
    );
    expect(msg).toContain("monthly managed-model spend cap has been reached.**");
    expect(msg).toContain("spend cap has been reached.");
    expect(msg).not.toContain("card");
    expect(msg).toContain(BILLING);
  });

  it("shows the Cloud's message when a card or prepaid balance is needed", () => {
    const msg = formatBillingErrorSummary(
      new BillingError("Add a payment method or top up a prepaid balance.", {
        code: "router_requires_card",
        fromCloud: true,
      }),
      "acme",
    );
    expect(msg).toContain("payment method or a prepaid balance");
    expect(msg).toContain("Add a payment method or top up a prepaid balance.");
    expect(msg).not.toContain("ArkWarden Router");
  });

  it("explains a paused account from the Cloud's message", () => {
    const msg = formatBillingErrorSummary(
      new BillingError("Managed models are paused while a payment dispute is open.", {
        code: "managed_models_frozen",
        fromCloud: true,
      }),
      "acme",
    );
    expect(msg).toContain("paused for this organisation");
    expect(msg).toContain("payment dispute is open");
  });

  it("repeats the Cloud's plan message and makes no model or plan claims of its own", () => {
    const msg = formatBillingErrorSummary(
      new BillingError('The managed model "x" is on the Team plan. Upgrade to Team.', {
        code: "router_requires_upgrade",
        fromCloud: true,
      }),
      "acme",
    );
    expect(msg).toContain('The managed model "x" is on the Team plan.');
    expect(msg).not.toMatch(/Opus|Sonnet|Fable|OSS|Enterprise/);
    expect(msg).toContain(BILLING);
  });

  it("says a model is not in the org's inference zone, with the Cloud's message or the engine's", () => {
    const fromCloud = formatBillingErrorSummary(
      new BillingError("GPT 6.1 Terra is not served in the Japan zone.", {
        code: "model_not_in_zone",
        fromCloud: true,
      }),
      "acme",
    );
    expect(fromCloud).toContain(
      "**This model is not available in your organisation's inference zone.**",
    );
    expect(fromCloud).toContain("GPT 6.1 Terra is not served in the Japan zone.");
    expect(fromCloud).toContain(BILLING);

    // no Cloud message: the engine's own sentence, never the empty-balance copy
    const bare = formatBillingErrorSummary(
      new BillingError("The managed model x is not served in this organisation's inference zone.", {
        code: "model_not_in_zone",
      }),
      "acme",
    );
    expect(bare).toContain("inference zone");
    expect(bare).not.toContain("balance is empty");
  });

  it("falls back to a neutral headline for a Cloud code it does not know", () => {
    const msg = formatBillingErrorSummary(
      new BillingError("Something new happened.", { code: "brand_new_code", fromCloud: true }),
      "acme",
    );
    expect(msg).toContain("**ArkWarden could not start this run.**");
    expect(msg).toContain("Something new happened.");
  });

  it("collapses whitespace and bounds the length of a Cloud message", () => {
    const msg = formatBillingErrorSummary(
      new BillingError(`line one\n\nline two ${"x".repeat(2000)}`, {
        code: "router_over_cap",
        fromCloud: true,
      }),
      "acme",
    );
    expect(msg).toContain("line one line two");
    expect(msg.length).toBeLessThan(1000);
  });

  it("does not echo an error message that did not come from the Cloud", () => {
    const msg = formatBillingErrorSummary(
      new BillingError("internal detail", { code: "router_over_cap" }),
      "acme",
    );
    expect(msg).not.toContain("internal detail");
    expect(msg).toContain("**Your ArkWarden balance is empty.**");
  });

  it("renders the cut-short framing for router_keylimit_exhausted", () => {
    const msg = formatBillingErrorSummary(
      new BillingError("key budget exhausted", { code: "router_keylimit_exhausted" }),
      "acme",
    );
    expect(msg).toContain("cut short");
    expect(msg).not.toContain("key budget exhausted");
    expect(msg).toContain(BILLING);
  });

  it("renders the 3DS branch with the specific decline code when present", () => {
    const msg = formatBillingErrorSummary(
      new BillingError("x", {
        needsReauthentication: true,
        declineCode: "authentication_needed",
      }),
      "acme",
    );
    expect(msg).toContain("3D Secure");
    expect(msg).toContain("`authentication_needed`");
  });

  it("falls back to authentication_required when 3DS has no decline code", () => {
    const msg = formatBillingErrorSummary(
      new BillingError("x", { needsReauthentication: true }),
      "acme",
    );
    expect(msg).toContain("`authentication_required`");
  });

  it("renders the card-declined branch with the Stripe sub-code", () => {
    const msg = formatBillingErrorSummary(
      new BillingError("x", { declineCode: "lost_card" }),
      "acme",
    );
    expect(msg).toContain("**Your card was declined** (`lost_card`).");
    expect(msg).toContain(BILLING);
  });

  it("renders the empty-balance default branch", () => {
    const msg = formatBillingErrorSummary(new BillingError("x"), "acme");
    expect(msg).toContain("**Your ArkWarden balance is empty.**");
    expect(msg).toContain(BILLING);
  });

  it("never links to the console route, which the Cloud does not have", () => {
    for (const code of [null, "router_over_cap", "router_keylimit_exhausted"]) {
      expect(formatBillingErrorSummary(new BillingError("x", { code }), "acme")).not.toContain(
        "/console/",
      );
    }
  });

  it("URL-encodes the owner in the billing link", () => {
    const msg = formatBillingErrorSummary(new BillingError("x"), "weird org");
    expect(msg).toContain("https://arkwarden.io/o/weird%20org/billing");
  });
});

describe("TransientError / formatTransientErrorSummary", () => {
  it("names the error class", () => {
    const error = new TransientError("sync in flight");
    expect(error.name).toBe("TransientError");
    expect(error.message).toBe("sync in flight");
  });

  it("frames the failure as temporary and includes the message + console link", () => {
    const msg = formatTransientErrorSummary(new TransientError("usage sync incomplete"), "acme");
    expect(msg).toContain("temporarily unavailable");
    expect(msg).toContain("usage sync incomplete");
    expect(msg).toContain("status.arkwarden.io");
    expect(msg).toContain("https://arkwarden.io/o/acme/billing");
  });
});
