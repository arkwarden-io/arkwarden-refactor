import { isSensitiveEnvName } from "@infraweaver-io/core/secrets";
import { describe, expect, it } from "vitest";
import { KEYLESS_SIGNING_ENV, keylessSigningEnabled } from "#app/mcp/terraform/keyless";

/**
 * Pins the product-scoped opt-in env var the shared keyless machinery is
 * configured with. The signing itself is covered by `signedEvidence.test.ts`.
 */

describe("keyless binding", () => {
  it("binds to the branded opt-in env var", () => {
    expect(KEYLESS_SIGNING_ENV).toBe("INFRAWEAVER_KEYLESS_SIGNING");
    expect(keylessSigningEnabled({ INFRAWEAVER_KEYLESS_SIGNING: "true" })).toBe(true);
    expect(keylessSigningEnabled({ INFRAWEAVER_KEYLESS_SIGNING: "false" })).toBe(false);
  });

  it("is an ordinary flag, not a credential — it must NOT be scrubbed from child env", () => {
    // the run's finalize step reads this after the env scrub; if the name tripped
    // the secret filter it would be stripped and signing would silently never run.
    expect(isSensitiveEnvName(KEYLESS_SIGNING_ENV)).toBe(false);
  });
});
