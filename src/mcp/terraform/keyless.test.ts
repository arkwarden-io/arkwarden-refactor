import { isSensitiveEnvName } from "@infraweaver-io/core/secrets";
import { describe, expect, it } from "vitest";
import {
  buildInTotoStatement,
  INFRAWEAVER_ATTESTATION_PREDICATE_TYPE,
  KEYLESS_SIGNING_ENV,
  keylessSigningEnabled,
} from "#app/mcp/terraform/keyless";

/**
 * Pins the product-scoped values the shared keyless machinery is configured
 * with: the opt-in env var and the in-toto predicateType URI. The mechanism
 * itself (statement construction, the enablement gates, bundle naming, the
 * Fulcio/Rekor sign path) is covered by `@infraweaver-io/attest`'s own suite.
 */

describe("keyless binding", () => {
  it("binds to the branded opt-in env var", () => {
    expect(KEYLESS_SIGNING_ENV).toBe("INFRAWEAVER_KEYLESS_SIGNING");
    expect(keylessSigningEnabled({ INFRAWEAVER_KEYLESS_SIGNING: "true" })).toBe(true);
    expect(keylessSigningEnabled({ INFRAWEAVER_KEYLESS_SIGNING: "false" })).toBe(false);
  });

  it("is an ordinary flag, not a credential — it must NOT be scrubbed from child env", () => {
    // the emit tools read this inside the agent loop; if the name tripped the
    // secret filter it would be stripped from every subprocess and keyless
    // signing would silently never run.
    expect(isSensitiveEnvName(KEYLESS_SIGNING_ENV)).toBe(false);
  });

  it("supplies the product's predicateType by default", () => {
    expect(INFRAWEAVER_ATTESTATION_PREDICATE_TYPE).toBe(
      "https://infraweaver.io/attestations/evidence/v1",
    );
    const stmt = buildInTotoStatement({
      subjectName: "infraweaver-evidence.json",
      artifactBytes: "{}",
      predicate: {},
    });
    expect(stmt.predicateType).toBe(INFRAWEAVER_ATTESTATION_PREDICATE_TYPE);
  });

  it("still lets a caller override the predicateType (VEX uses its own)", () => {
    const stmt = buildInTotoStatement({
      subjectName: "x",
      artifactBytes: "y",
      predicate: {},
      predicateType: "https://cyclonedx.org/bom",
    });
    expect(stmt.predicateType).toBe("https://cyclonedx.org/bom");
  });
});
