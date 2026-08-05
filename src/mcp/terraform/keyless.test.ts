import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { stashKeylessOidcCreds } from "#app/utils/keylessOidc";
import {
  buildInTotoStatement,
  keylessBundlePath,
  keylessSigningEnabled,
  keylessSigningPossible,
  INFRAWEAVER_ATTESTATION_PREDICATE_TYPE,
} from "#app/mcp/terraform/keyless";

// The live Fulcio/Rekor sign path (keylessSignStatement) needs a GitHub Actions
// OIDC identity + network, so it's exercised in CI, not here. These cover the
// pure, deterministic surface: the in-toto statement, the enablement gates, and
// the sibling-path naming.

afterEach(() => {
  stashKeylessOidcCreds(undefined);
});

describe("buildInTotoStatement", () => {
  it("attests the artifact by its sha256 digest with the subject name", () => {
    const bytes = '{"schema":"infraweaver-evidence/v0.2"}\n';
    const stmt = buildInTotoStatement({
      subjectName: "infraweaver-evidence.json",
      artifactBytes: bytes,
      predicate: { posture: "pass" },
    });
    const expected = createHash("sha256")
      .update(Buffer.from(bytes, "utf8"))
      .digest("hex");
    expect(stmt._type).toBe("https://in-toto.io/Statement/v1");
    expect(stmt.subject).toEqual([
      { name: "infraweaver-evidence.json", digest: { sha256: expected } },
    ]);
    expect(stmt.predicateType).toBe(INFRAWEAVER_ATTESTATION_PREDICATE_TYPE);
    expect(stmt.predicate).toEqual({ posture: "pass" });
  });

  it("hashes string and Buffer inputs identically", () => {
    const s = "hello";
    const fromString = buildInTotoStatement({
      subjectName: "x",
      artifactBytes: s,
      predicate: {},
    });
    const fromBuffer = buildInTotoStatement({
      subjectName: "x",
      artifactBytes: Buffer.from(s, "utf8"),
      predicate: {},
    });
    expect(fromString.subject[0]?.digest.sha256).toBe(
      fromBuffer.subject[0]?.digest.sha256,
    );
  });

  it("allows overriding the predicateType", () => {
    const stmt = buildInTotoStatement({
      subjectName: "x",
      artifactBytes: "y",
      predicate: {},
      predicateType: "https://cyclonedx.org/bom",
    });
    expect(stmt.predicateType).toBe("https://cyclonedx.org/bom");
  });
});

describe("keylessSigningEnabled", () => {
  it("is true only for explicit truthy opt-in values", () => {
    for (const v of ["true", "1", "yes", "TRUE", " Yes "]) {
      expect(keylessSigningEnabled({ INFRAWEAVER_KEYLESS_SIGNING: v })).toBe(
        true,
      );
    }
    for (const v of [undefined, "", "false", "0", "no", "off"]) {
      expect(
        keylessSigningEnabled({
          INFRAWEAVER_KEYLESS_SIGNING: v,
        } as NodeJS.ProcessEnv),
      ).toBe(false);
    }
  });
});

describe("keylessSigningPossible", () => {
  it("requires BOTH the opt-in AND a captured OIDC identity", () => {
    const enabled = {
      INFRAWEAVER_KEYLESS_SIGNING: "true",
    } as NodeJS.ProcessEnv;
    // enabled but no ambient OIDC (off-CI) → not possible
    stashKeylessOidcCreds(undefined);
    expect(keylessSigningPossible(enabled)).toBe(false);
    // OIDC captured but not enabled → not possible
    stashKeylessOidcCreds({ requestUrl: "https://x", requestToken: "t" });
    expect(keylessSigningPossible({} as NodeJS.ProcessEnv)).toBe(false);
    // both → possible
    expect(keylessSigningPossible(enabled)).toBe(true);
  });
});

describe("keylessBundlePath", () => {
  it("names the sibling Sigstore bundle", () => {
    expect(keylessBundlePath("compliance/infraweaver-evidence.json")).toBe(
      "compliance/infraweaver-evidence.json.sigstore.json",
    );
  });
});
