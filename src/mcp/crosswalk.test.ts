import { describe, expect, it } from "vitest";
import {
  buildCrosswalkReport,
  ComplianceCrosswalkTool,
  controlMatchTokens,
  mapConcernToControls,
  packControlsForConcern,
  requiredControlViolations,
} from "#app/mcp/crosswalk";
import type { ToolContext } from "#app/mcp/server";
import type { Concern } from "#app/mcp/terraform/types";

function concern(partial: Partial<Concern> = {}): Concern {
  return {
    id: partial.id ?? "id1",
    source: partial.source ?? "trivy",
    rule_id: partial.rule_id ?? "trivy:AVD-AWS-0088",
    severity: partial.severity ?? "low",
    category: partial.category ?? "security",
    evidence: partial.evidence ?? "S3 bucket does not have server-side encryption enabled",
    location: partial.location ?? { file: "main.tf", line: 1 },
    remediation_hint: null,
    ...partial,
  };
}

describe("mapConcernToControls", () => {
  it("maps an encryption concern to encryption controls", () => {
    const { themes, controls } = mapConcernToControls({
      rule_id: "trivy:AVD-AWS-0088",
      evidence: "S3 bucket does not have server-side encryption enabled",
    });
    expect(themes).toContain("encryption-at-rest");
    expect(controls.some((c) => c.framework === "CIS Controls v8")).toBe(true);
    expect(controls.some((c) => c.framework === "NHS DSPT")).toBe(true);
  });

  it("maps a public-access concern to firewall/network controls", () => {
    const { themes, controls } = mapConcernToControls({
      rule_id: "checkov:CKV_AWS_260",
      evidence: "Security group allows ingress from 0.0.0.0/0 to port 22",
    });
    expect(themes).toContain("public-exposure");
    expect(controls.some((c) => c.framework === "Cyber Essentials")).toBe(true);
  });

  it("dedupes identical control refs across matched themes", () => {
    // matches both encryption-in-transit (tls) and public-exposure (public)
    const { controls } = mapConcernToControls({
      rule_id: "x",
      evidence: "public endpoint without TLS",
    });
    const keys = controls.map((c) => `${c.framework}|${c.control}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("returns empty for an unmappable concern (honest, not forced)", () => {
    const { themes, controls } = mapConcernToControls({
      rule_id: "terraform-fmt:format",
      evidence: "file is not canonically formatted",
    });
    expect(themes).toEqual([]);
    expect(controls).toEqual([]);
  });
});

describe("buildCrosswalkReport", () => {
  it("builds per-concern entries, a by-framework index, and an unmapped list", () => {
    const report = buildCrosswalkReport([
      { id: "aaa", rule_id: "trivy:AVD-AWS-0088", evidence: "bucket not encrypted at rest" },
      { id: "bbb", rule_id: "terraform-fmt:format", evidence: "not formatted" },
    ]);
    expect(report.entries.map((e) => e.concern_id)).toEqual(["aaa"]);
    expect(report.unmapped_concern_ids).toEqual(["bbb"]);
    expect(Object.keys(report.by_framework).length).toBeGreaterThan(0);
    // version + review date are carried for reproducibility.
    expect(report.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(report.reviewed).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("by_framework controls are deduped and sorted", () => {
    const report = buildCrosswalkReport([
      { id: "a", rule_id: "r1", evidence: "encrypt at rest" },
      { id: "b", rule_id: "r2", evidence: "encryption kms missing" },
    ]);
    for (const controls of Object.values(report.by_framework)) {
      const ids = controls.map((c) => c.control);
      expect(new Set(ids).size).toBe(ids.length);
      expect([...ids]).toEqual([...ids].sort());
    }
  });

  it("is deterministic for the same input", () => {
    const input = [{ id: "a", rule_id: "r", evidence: "public ingress without encryption" }];
    expect(buildCrosswalkReport(input)).toEqual(buildCrosswalkReport(input));
  });
});

describe("packControlsForConcern", () => {
  it("maps an encryption concern to the pack's encryption control ids (CE/ISO/NCSC)", () => {
    const ids = packControlsForConcern({
      rule_id: "trivy:AVD-AWS-0088",
      evidence: "S3 bucket does not have server-side encryption enabled",
    });
    expect(ids).toEqual(expect.arrayContaining(["A2.1", "A.8.24", "P2"]));
    // engine control NAMES never leak onto the wire (the C1 fix).
    expect(ids).not.toContain("Secure Configuration");
  });

  it("maps a public-ingress concern to the boundary/exposure control ids", () => {
    const ids = packControlsForConcern({
      rule_id: "checkov:CKV_AWS_260",
      evidence: "Security group allows ingress from 0.0.0.0/0 to port 22",
    });
    expect(ids).toEqual(expect.arrayContaining(["A1.1", "A1.2", "A.8.20", "P5"]));
  });

  it("is empty and deduped/sorted — honest, never forced", () => {
    expect(packControlsForConcern({ rule_id: "fmt", evidence: "not formatted" })).toEqual([]);
    const ids = packControlsForConcern({ rule_id: "x", evidence: "encryption kms at rest" });
    expect([...ids]).toEqual([...ids].sort());
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("controlMatchTokens", () => {
  it("exposes framework, control, framework|control, title and theme tokens (lower-cased)", () => {
    const tokens = controlMatchTokens({
      rule_id: "checkov:CKV_AWS_260",
      evidence: "Security group allows ingress from 0.0.0.0/0 to port 22",
    });
    expect(tokens).toContain("public-exposure"); // theme
    expect(tokens).toContain("cyber essentials"); // framework, lower-cased
    expect(tokens.every((t) => t === t.toLowerCase())).toBe(true);
  });

  it("includes the Cloud pack control ids so a dashboard required-control gates CI", () => {
    const tokens = controlMatchTokens({
      rule_id: "trivy:AVD-AWS-0088",
      evidence: "S3 bucket does not have server-side encryption enabled",
    });
    expect(tokens).toContain("a2.1"); // pack id, lower-cased
  });
});

describe("requiredControlViolations by Cloud pack id", () => {
  it("flags an open finding whose pack id the org marked required (any severity)", () => {
    // The Cloud sends pack ids (e.g. 'A2.1') as required controls via run-context.
    const enc = concern({ severity: "low" });
    expect(requiredControlViolations([enc], ["A2.1"])).toHaveLength(1);
    expect(requiredControlViolations([enc], ["a2.1"])).toHaveLength(1); // case-insensitive
  });
});

describe("requiredControlViolations", () => {
  it("flags an open finding mapping to a required THEME regardless of severity", () => {
    const enc = concern({ severity: "low" }); // encryption-at-rest, only low severity
    expect(requiredControlViolations([enc], ["encryption-at-rest"])).toHaveLength(1);
  });

  it("matches by FRAMEWORK name (a whole framework declared required)", () => {
    const pub = concern({
      rule_id: "checkov:CKV_AWS_260",
      evidence: "Security group allows ingress from 0.0.0.0/0 to port 22",
    });
    expect(requiredControlViolations([pub], ["Cyber Essentials"])).toHaveLength(1);
  });

  it("is case-insensitive and ignores blank entries", () => {
    const enc = concern();
    expect(requiredControlViolations([enc], ["  ENCRYPTION-AT-REST  ", ""])).toHaveLength(1);
  });

  it("never counts a suppressed (accepted) finding", () => {
    const enc: Concern = {
      ...concern(),
      suppression: { source: "policy", reason: "accepted", expires: null },
    };
    expect(requiredControlViolations([enc], ["encryption-at-rest"])).toHaveLength(0);
  });

  it("is empty when nothing matches or no controls are required", () => {
    const enc = concern();
    expect(requiredControlViolations([enc], ["unmatched-control"])).toHaveLength(0);
    expect(requiredControlViolations([enc], [])).toHaveLength(0);
  });
});

describe("ComplianceCrosswalkTool", () => {
  it("wraps the report in the ok envelope with the indicative-crosswalk note", async () => {
    const tool = ComplianceCrosswalkTool({} as unknown as ToolContext);
    const exec = tool.execute as (
      p: unknown,
      c: unknown,
    ) => Promise<{ content: [{ type: "text"; text: string }]; isError?: boolean }>;
    const result = await exec(
      {
        concerns: [
          { id: "a", rule_id: "trivy:AVD-AWS-0088", evidence: "bucket lacks encryption" },
          { id: "z", rule_id: "none", evidence: "completely unrelated text" },
        ],
      },
      {},
    );

    const text = result.content[0].text;
    expect(result.isError).toBeUndefined();
    expect(text).toContain("ok: true");
    expect(text).toContain("concern_id: a");
    expect(text).toContain("unmapped_concern_ids[1]: z");
    expect(text).toContain("Indicative crosswalk");
    expect(text).toContain("not an audit verdict");
  });
});

describe("crosswalk v0.2 themes (expansion)", () => {
  it("maps an MFA concern to user-access + identity controls", () => {
    const { themes, controls } = mapConcernToControls({
      rule_id: "checkov:CKV_AWS_273",
      evidence: "IAM user has console access without MFA enabled",
    });
    expect(themes).toContain("mfa-strong-auth");
    expect(controls.some((c) => c.control === "User Access Control")).toBe(true);
    expect(packControlsForConcern({ rule_id: "x", evidence: "no mfa on root user" })).toEqual(
      expect.arrayContaining(["A4.1", "P9"]),
    );
  });

  it("maps a deprecated-runtime concern to patch-currency (engine-narrated, no pack id)", () => {
    const { themes } = mapConcernToControls({
      rule_id: "tflint:terraform_deprecated_interpolation",
      evidence: "lambda uses a deprecated, end-of-life runtime",
    });
    expect(themes).toContain("patch-currency");
    // patch-currency has no honest pack control → emits nothing (no mis-attribution).
    expect(packControlsForConcern({ rule_id: "x", evidence: "deprecated runtime" })).toEqual([]);
  });

  it("maps an untagged-resource concern to governance/asset controls", () => {
    const { themes, controls } = mapConcernToControls({
      rule_id: "tflint:terraform_standard_module_structure",
      evidence: "resource is not tagged with the required tags",
    });
    expect(themes).toContain("resource-governance");
    expect(controls.some((c) => c.framework === "GDS Service Standard")).toBe(true);
  });

  it("does not false-match 'tag' inside unrelated words (e.g. 'stage')", () => {
    const { themes } = mapConcernToControls({
      rule_id: "x",
      evidence: "the staging environment bucket is misconfigured",
    });
    expect(themes).not.toContain("resource-governance");
  });
});

describe("multi-language crosswalk mapping (§5.9)", () => {
  it("maps a Kubernetes privileged-container finding to container-hardening", () => {
    const { themes, controls } = mapConcernToControls({
      rule_id: "checkov:CKV_K8S_16",
      evidence: "Container should not be privileged (allowPrivilegeEscalation true)",
    });
    expect(themes).toContain("container-hardening");
    expect(controls.some((c) => c.framework === "Secure by Design")).toBe(true);
    // secure-configuration pack id, so the Cloud dashboard joins the verdict.
    expect(
      packControlsForConcern({
        rule_id: "checkov:CKV_K8S_16",
        evidence: "runAsNonRoot is not set on the securityContext",
      }),
    ).toContain("A2.2");
  });

  it("maps a Dockerfile 'runs as root' finding to container-hardening", () => {
    const { themes } = mapConcernToControls({
      rule_id: "trivy:DS002",
      evidence: "Specify at least 1 USER command — image is running as root",
    });
    expect(themes).toContain("container-hardening");
  });

  it("still maps a CloudFormation encryption finding via the shared encryption theme", () => {
    const { themes } = mapConcernToControls({
      rule_id: "trivy:AVD-AWS-0088",
      evidence: "S3 bucket does not have server-side encryption enabled at rest",
    });
    expect(themes).toContain("encryption-at-rest");
  });

  it("does not false-match the AWS 'root user' MFA signal for a Dockerfile root finding", () => {
    // dockerfile "run as root" must land on container-hardening, NOT mfa-strong-auth.
    const { themes } = mapConcernToControls({
      rule_id: "trivy:DS002",
      evidence: "the last USER is root — the container will run as root",
    });
    expect(themes).toContain("container-hardening");
    expect(themes).not.toContain("mfa-strong-auth");
  });
});