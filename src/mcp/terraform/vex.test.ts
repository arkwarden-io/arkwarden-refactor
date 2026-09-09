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
import packageJson from "#package.json" with { type: "json" };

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
  public_key: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA\n-----END PUBLIC KEY-----\n",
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
    const d = doc([concern({ location: { file: ".\\networking\\main.tf", line: 42 } })]);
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
    expect(names.filter((x) => x.startsWith("infraweaver:signature"))).toEqual([]);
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
  for (const spec of [CYCLONEDX_SPEC_VERSION, CYCLONEDX_COMPATIBLE_SPEC_VERSION]) {
    it(`validates against the CycloneDX ${spec} JSON schema (fixture + ajv)`, () => {
      const fixtures = join(__dirname, "..", "..", "..", "fixtures", "cyclonedx");
      const load = (name: string) => JSON.parse(readFileSync(join(fixtures, name), "utf8"));
      // strict: false + no format validation: the CycloneDX schema carries
      // vendor keywords (meta:enum) and formats (iri-reference) ajv doesn't ship.
      const ajv = new Ajv({ strict: false, validateFormats: false });
      ajv.addSchema(load("spdx.schema.json"), "spdx.schema.json");
      ajv.addSchema(load("jsf-0.82.schema.json"), "jsf-0.82.schema.json");
      // 1.7 splits the cryptographic-asset definitions into their own file.
      ajv.addSchema(load("cryptography-defs.schema.json"), "cryptography-defs.schema.json");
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

type Subject = Parameters<typeof buildVexDocument>[0]["subject"];

/**
 * The honesty note, verbatim: it is the one place the document itself tells a
 * downstream VEX consumer what the statuses do and do not mean, so it is pinned
 * as text rather than as a shape.
 */
const HONESTY_NOTE =
  "Indicative, scanner-derived VEX from a deterministic rule-pack — statuses are code-verified " +
  "only. `not_affected` is never emitted: an unfired control is a coverage gap, not a clearance.";

describe("buildVexDocument — document metadata", () => {
  it("stamps the timestamp, the emitting tool and the honesty note", () => {
    const d = doc([concern()]);
    expect(d.version).toBe(1);
    expect(d.metadata.timestamp).toBe(WHEN);
    expect(d.metadata.tools).toEqual({
      components: [{ type: "application", name: "infraweaver", version: "0.3.0" }],
    });
    expect(d.metadata.properties[0]).toEqual({
      name: "infraweaver:honesty",
      value: HONESTY_NOTE,
    });
  });

  it("defaults the tool version to this package's version", () => {
    const d = buildVexDocument({ concerns: [concern()], subject: SUBJECT, generatedAt: WHEN });
    expect(d.metadata.tools.components[0]?.version).toBe(packageJson.version);
  });

  it("identifies the scanned workspace as the subject component", () => {
    expect(doc([concern()]).metadata.component).toEqual({
      type: "application",
      "bom-ref": "infraweaver:workspace",
      name: "acme/infra@main",
    });
  });

  it("names the subject repo@ref, repo alone, or the scanned directory", () => {
    const name = (subject: Subject) =>
      buildVexDocument({ concerns: [], subject, generatedAt: WHEN }).metadata.component.name;
    expect(name({ scanned_dir: "/repo", repo: "acme/infra", ref: "main" })).toBe("acme/infra@main");
    expect(name({ scanned_dir: "/repo", repo: "acme/infra" })).toBe("acme/infra");
    expect(name({ scanned_dir: "/work/tf" })).toBe("/work/tf");
  });

  it("pins the serial number and the vulnerability bom-ref to their seeds", () => {
    // Both are name-based ids over `<commit>|<generatedAt>`; a consumer that has
    // already ingested this document re-identifies it by these values.
    const d = doc([concern()]);
    expect(d.serialNumber).toBe("urn:uuid:ab4fe979-7352-5603-ac74-3a99ac92e210");
    expect(d.vulnerabilities[0]?.["bom-ref"]).toBe("c83c05a2-2b5f-52ea-8ba9-1097bcdbf657");
  });

  it("re-identifies the document when only the commit changes", () => {
    const serial = (subject: Subject) =>
      buildVexDocument({ concerns: [concern()], subject, generatedAt: WHEN }).serialNumber;
    expect(serial({ scanned_dir: "/repo", commit: "aaaaaaa" })).not.toBe(
      serial({ scanned_dir: "/repo", commit: "bbbbbbb" }),
    );
    // and falls back to the scanned directory when there is no commit
    expect(serial({ scanned_dir: "/one" })).not.toBe(serial({ scanned_dir: "/two" }));
  });
});

describe("buildVexDocument — file components", () => {
  it("strips only a LEADING ./ from the path", () => {
    const file = "modules/./networking/main.tf";
    const d = doc([concern({ location: { file, line: 3 } })]);
    expect(d.components[0]?.name).toBe(file);
    expect(d.vulnerabilities[0]?.properties).toContainEqual({
      name: "infraweaver:file",
      value: file,
    });
  });

  it("emits one component per distinct file, sorted by name", () => {
    const d = doc([
      concern({ id: "z", location: { file: "zone.tf", line: 1 } }),
      concern({ id: "a", location: { file: "alarms.tf", line: 2 } }),
    ]);
    expect(d.components.map((c) => c.name)).toEqual(["alarms.tf", "zone.tf"]);
  });

  it("collapses two concerns in the same file onto one component", () => {
    const d = doc([
      concern({ id: "one", evidence: "bucket is unencrypted at rest" }),
      concern({ id: "two", evidence: "bucket has no access logging" }),
    ]);
    expect(d.vulnerabilities).toHaveLength(2);
    expect(d.components).toEqual([{ type: "file", "bom-ref": "file:main.tf", name: "main.tf" }]);
    expect(d.vulnerabilities.map((v) => v.affects)).toEqual([
      [{ ref: "file:main.tf" }],
      [{ ref: "file:main.tf" }],
    ]);
  });
});

describe("buildVexDocument — per-vulnerability payload", () => {
  it("rates the concern's severity and carries its identity as properties", () => {
    const v = doc([concern({ severity: "critical", location: { file: "main.tf", line: 7 } })])
      .vulnerabilities[0]!;
    expect(v.ratings).toEqual([{ severity: "critical", method: "other" }]);
    expect(v.properties).toEqual([
      { name: "infraweaver:concern_id", value: "abc123" },
      { name: "infraweaver:file", value: "main.tf" },
      { name: "infraweaver:line", value: "7" },
      { name: "infraweaver:verification_status", value: "fail" },
    ]);
  });

  it("spells out what a code-verified violation means", () => {
    const v = doc([concern()]).vulnerabilities[0]!;
    expect(v.analysis.state).toBe("exploitable");
    expect(v.analysis.detail).toBe("code-verified violation (five-status verdict: fail)");
  });

  it("spells out why a human-decision control cannot be proved from code", () => {
    const v = doc([
      concern({ id: "iam", rule_id: "checkov:CKV_AWS_1", evidence: "IAM wildcard * policy" }),
    ]).vulnerabilities[0]!;
    expect(v.analysis.state).toBe("in_triage");
    expect(v.analysis.detail).toBe(
      "needs human/process evidence — IaC cannot prove it (five-status verdict: " +
        "not-code-verifiable; narrowing an IAM policy needs the exact action/resource set " +
        "the workload uses — a human decision)",
    );
    expect(v.properties).toContainEqual({
      name: "infraweaver:verification_status",
      value: "not-code-verifiable",
    });
  });
});
