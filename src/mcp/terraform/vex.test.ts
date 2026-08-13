import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";
import type { Concern } from "#app/mcp/terraform/types";
import {
  buildVexDocument,
  CYCLONEDX_COMPATIBLE_SPEC_VERSION,
  CYCLONEDX_SPEC_VERSION,
  vexAnalysisState,
} from "#app/mcp/terraform/vex";

function concern(partial: Partial<Concern> = {}): Concern {
  return {
    id: partial.id ?? "abc123",
    source: partial.source ?? "trivy",
    rule_id: partial.rule_id ?? "trivy:AVD-AWS-0088",
    severity: partial.severity ?? "high",
    category: partial.category ?? "security",
    evidence: partial.evidence ?? "S3 bucket is unencrypted at rest",
    location: partial.location ?? { file: "main.tf", line: 12 },
    remediation_hint: null,
  };
}

const SUBJECT = {
  scanned_dir: "/repo",
  repo: "acme/infra",
  ref: "main",
  commit: "abc123",
};
const WHEN = "2026-06-13T00:00:00.000Z";
const SIGNATURE = {
  algorithm: "Ed25519" as const,
  public_key:
    "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA\n-----END PUBLIC KEY-----\n",
  fingerprint_sha256: "ab".repeat(32),
  detached_signature: "infraweaver-vex.cdx.json.sig",
};

function doc(concerns: Concern[]) {
  return buildVexDocument({
    concerns,
    subject: SUBJECT,
    generatedAt: WHEN,
    version: "0.3.0",
  });
}

describe("buildVexDocument", () => {
  it("emits CycloneDX 1.7 with one vulnerability per concern (rule id + scanner source)", () => {
    const d = doc([
      concern(),
      concern({ id: "x2", rule_id: "checkov:CKV_AWS_19", source: "checkov" }),
    ]);
    expect(d.bomFormat).toBe("CycloneDX");
    expect(d.specVersion).toBe(CYCLONEDX_SPEC_VERSION);
    expect(d.vulnerabilities).toHaveLength(2);
    expect(d.vulnerabilities[0]?.id).toBe("trivy:AVD-AWS-0088");
    expect(d.vulnerabilities[0]?.source.name).toBe("trivy");
  });

  it("carries file/line via the affected file component + properties", () => {
    const d = doc([
      concern({ location: { file: ".\\networking\\main.tf", line: 42 } }),
    ]);
    const v = d.vulnerabilities[0]!;
    expect(d.components).toEqual([
      {
        type: "file",
        "bom-ref": "file:networking/main.tf",
        name: "networking/main.tf",
      },
    ]);
    expect(v.affects).toEqual([{ ref: "file:networking/main.tf" }]);
    expect(v.properties).toContainEqual({
      name: "infraweaver:line",
      value: "42",
    });
  });

  it("maps the five-status verdict honestly and NEVER emits not_affected", () => {
    // a code-verified violation → exploitable
    expect(vexAnalysisState("fail")).toBe("exploitable");
    // a human-decision control (refusal set) → in_triage, never a clearance
    expect(vexAnalysisState("not-code-verifiable")).toBe("in_triage");
    const d = doc([
      concern({ evidence: "unencrypted at rest" }),
      concern({
        id: "iam",
        rule_id: "checkov:CKV_AWS_1",
        evidence: "IAM wildcard * policy",
      }),
    ]);
    const states = d.vulnerabilities.map((v) => v.analysis.state);
    expect(states).toContain("exploitable");
    expect(states).toContain("in_triage");
    expect(states).not.toContain("not_affected");
  });

  it("is deterministic — same inputs produce byte-identical output with v5-shaped UUIDs", () => {
    const a = JSON.stringify(doc([concern()]));
    const b = JSON.stringify(doc([concern()]));
    expect(a).toBe(b);
    const d = doc([concern()]);
    expect(d.serialNumber).toMatch(
      /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("embeds the public key + fingerprint in the metadata when signed — self-contained offline verify", () => {
    const d = buildVexDocument({
      concerns: [concern()],
      subject: SUBJECT,
      generatedAt: WHEN,
      version: "0.3.0",
      signature: SIGNATURE,
    });
    expect(d.metadata.properties).toContainEqual({
      name: "infraweaver:signature:algorithm",
      value: "Ed25519",
    });
    expect(d.metadata.properties).toContainEqual({
      name: "infraweaver:signature:public_key",
      value: SIGNATURE.public_key,
    });
    expect(d.metadata.properties).toContainEqual({
      name: "infraweaver:signature:fingerprint_sha256",
      value: SIGNATURE.fingerprint_sha256,
    });
    expect(d.metadata.properties).toContainEqual({
      name: "infraweaver:signature:detached_signature",
      value: SIGNATURE.detached_signature,
    });
  });

  it("carries no signature properties when unsigned", () => {
    const names = doc([concern()]).metadata.properties.map((p) => p.name);
    expect(names.filter((x) => x.startsWith("infraweaver:signature"))).toEqual(
      [],
    );
  });

  it("declares CycloneDX 1.7 (ECMA-424 2nd ed.)", () => {
    expect(CYCLONEDX_SPEC_VERSION).toBe("1.7");
    expect(doc([concern()]).specVersion).toBe("1.7");
  });

  // The emitter moved to 1.7 but the document is deliberately written inside the
  // 1.6 structural subset, so a consumer that hasn't upgraded still parses it.
  // Running the SAME bytes through BOTH schemas is what makes that a guarantee
  // rather than a claim: the moment a 1.7-only field is introduced, the 1.6 pass
  // fails and the compatibility promise in the tool's own output stops being a lie.
  for (const spec of [
    CYCLONEDX_SPEC_VERSION,
    CYCLONEDX_COMPATIBLE_SPEC_VERSION,
  ]) {
    it(`validates against the CycloneDX ${spec} JSON schema (fixture + ajv)`, () => {
      const fixtures = join(
        __dirname,
        "..",
        "..",
        "..",
        "fixtures",
        "cyclonedx",
      );
      const load = (name: string) =>
        JSON.parse(readFileSync(join(fixtures, name), "utf8"));
      // strict: false + no format validation: the CycloneDX schema carries
      // vendor keywords (meta:enum) and formats (iri-reference) ajv doesn't ship.
      const ajv = new Ajv({ strict: false, validateFormats: false });
      ajv.addSchema(load("spdx.schema.json"), "spdx.schema.json");
      ajv.addSchema(load("jsf-0.82.schema.json"), "jsf-0.82.schema.json");
      // 1.7 splits the cryptographic-asset definitions into their own file.
      ajv.addSchema(
        load("cryptography-defs.schema.json"),
        "cryptography-defs.schema.json",
      );
      const validate = ajv.compile(load(`bom-${spec}.schema.json`));
      const d = doc([
        concern(),
        concern({
          id: "iam",
          rule_id: "checkov:CKV_AWS_1",
          evidence: "IAM wildcard * policy",
          severity: "critical",
        }),
      ]);
      const valid = validate(JSON.parse(JSON.stringify(d)));
      expect(validate.errors ?? []).toEqual([]);
      expect(valid).toBe(true);
      // the signed variant (extra metadata properties) must stay schema-valid too.
      const signed = buildVexDocument({
        concerns: [concern()],
        subject: SUBJECT,
        generatedAt: WHEN,
        signature: SIGNATURE,
      });
      expect(validate(JSON.parse(JSON.stringify(signed)))).toBe(true);
      expect(validate.errors ?? []).toEqual([]);
    });
  }
});

/**
 * Redaction in the SIGNED document. A VEX file is downstream-ingested and, when
 * signing is on, notarised — so a secret quoted from the repo into a finding's
 * evidence would be published under our signature. `redact.test.ts` proves the
 * matcher; this proves `buildVexDocument` uses it.
 */
describe("buildVexDocument — secrets never enter the VEX (LLM02)", () => {
  const TOKEN = "ghs_0123456789abcdefABCDEF";
  const subject = { scanned_dir: ".", commit: "abc" } as Parameters<
    typeof buildVexDocument
  >[0]["subject"];

  it("scrubs the evidence text a finding carries", () => {
    const doc = buildVexDocument({
      concerns: [concern({ evidence: `hardcoded credential ${TOKEN} in provider block` })],
      subject,
      generatedAt: "2026-01-01T00:00:00.000Z",
    });
    const json = JSON.stringify(doc);
    expect(json).not.toContain(TOKEN);
    expect(json).toContain("ghs_***");
  });

  it("scrubs an opaque value under a sensitive key, which has no token shape", () => {
    const doc = buildVexDocument({
      concerns: [concern({ evidence: 'default = {"AWS_SECRET_ACCESS_KEY":"opaque-value-here"}' })],
      subject,
      generatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(JSON.stringify(doc)).not.toContain("opaque-value-here");
  });
});
