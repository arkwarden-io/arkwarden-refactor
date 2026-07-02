import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";
import type { Concern } from "#app/mcp/terraform/types";
import { buildVexDocument, vexAnalysisState } from "#app/mcp/terraform/vex";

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

const SUBJECT = { scanned_dir: "/repo", repo: "acme/infra", ref: "main", commit: "abc123" };
const WHEN = "2026-06-13T00:00:00.000Z";
const SIGNATURE = {
  algorithm: "Ed25519" as const,
  public_key: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA\n-----END PUBLIC KEY-----\n",
  fingerprint_sha256: "ab".repeat(32),
  detached_signature: "terramend-vex.cdx.json.sig",
};

function doc(concerns: Concern[]) {
  return buildVexDocument({ concerns, subject: SUBJECT, generatedAt: WHEN, version: "0.3.0" });
}

describe("buildVexDocument", () => {
  it("emits CycloneDX 1.6 with one vulnerability per concern (rule id + scanner source)", () => {
    const d = doc([
      concern(),
      concern({ id: "x2", rule_id: "checkov:CKV_AWS_19", source: "checkov" }),
    ]);
    expect(d.bomFormat).toBe("CycloneDX");
    expect(d.specVersion).toBe("1.6");
    expect(d.vulnerabilities).toHaveLength(2);
    expect(d.vulnerabilities[0]?.id).toBe("trivy:AVD-AWS-0088");
    expect(d.vulnerabilities[0]?.source.name).toBe("trivy");
  });

  it("carries file/line via the affected file component + properties", () => {
    const d = doc([concern({ location: { file: ".\\networking\\main.tf", line: 42 } })]);
    const v = d.vulnerabilities[0]!;
    expect(d.components).toEqual([
      { type: "file", "bom-ref": "file:networking/main.tf", name: "networking/main.tf" },
    ]);
    expect(v.affects).toEqual([{ ref: "file:networking/main.tf" }]);
    expect(v.properties).toContainEqual({ name: "terramend:line", value: "42" });
  });

  it("maps the five-status verdict honestly and NEVER emits not_affected", () => {
    // a code-verified violation → exploitable
    expect(vexAnalysisState("fail")).toBe("exploitable");
    // a human-decision control (refusal set) → in_triage, never a clearance
    expect(vexAnalysisState("not-code-verifiable")).toBe("in_triage");
    const d = doc([
      concern({ evidence: "unencrypted at rest" }),
      concern({ id: "iam", rule_id: "checkov:CKV_AWS_1", evidence: "IAM wildcard * policy" }),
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
      name: "terramend:signature:algorithm",
      value: "Ed25519",
    });
    expect(d.metadata.properties).toContainEqual({
      name: "terramend:signature:public_key",
      value: SIGNATURE.public_key,
    });
    expect(d.metadata.properties).toContainEqual({
      name: "terramend:signature:fingerprint_sha256",
      value: SIGNATURE.fingerprint_sha256,
    });
    expect(d.metadata.properties).toContainEqual({
      name: "terramend:signature:detached_signature",
      value: SIGNATURE.detached_signature,
    });
  });

  it("carries no signature properties when unsigned", () => {
    const names = doc([concern()]).metadata.properties.map((p) => p.name);
    expect(names.filter((x) => x.startsWith("terramend:signature"))).toEqual([]);
  });

  it("validates against the CycloneDX 1.6 JSON schema (fixture + ajv)", () => {
    const fixtures = join(__dirname, "..", "..", "..", "fixtures", "cyclonedx");
    const bomSchema = JSON.parse(readFileSync(join(fixtures, "bom-1.6.schema.json"), "utf8"));
    const spdxSchema = JSON.parse(readFileSync(join(fixtures, "spdx.schema.json"), "utf8"));
    const jsfSchema = JSON.parse(readFileSync(join(fixtures, "jsf-0.82.schema.json"), "utf8"));
    // strict: false + no format validation: the CycloneDX schema carries
    // vendor keywords (meta:enum) and formats (iri-reference) ajv doesn't ship.
    const ajv = new Ajv({ strict: false, validateFormats: false });
    ajv.addSchema(spdxSchema, "spdx.schema.json");
    ajv.addSchema(jsfSchema, "jsf-0.82.schema.json");
    const validate = ajv.compile(bomSchema);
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
});
