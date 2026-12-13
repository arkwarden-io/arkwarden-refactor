/**
 * `terraform/types.ts` — concern identity and the CVSS-anchored severity band.
 *
 * Migrated from the 2,103-line `mcp/terraform.test.ts` monolith (E12), verbatim:
 * coverage now lives next to the module that owns it instead of behind the
 * barrel, where it overlapped the per-module suites.
 */

import { describe, expect, it } from "vitest";
import { parseTrivyOutput } from "#app/mcp/terraform/scanners";
import {
  type Concern,
  concernKeyOf,
  cvssScoreForSeverity,
  isTerraformConcern,
  isTerraformFile,
  rebaseConcern,
  severityFromCvss,
} from "#app/mcp/terraform/types";

describe("concern ids", () => {
  const trivy = (file: string, line: number): string =>
    JSON.stringify({
      Results: [
        {
          Target: file,
          Misconfigurations: [
            { AVDID: "r", Severity: "low", Status: "FAIL", CauseMetadata: { StartLine: line } },
          ],
        },
      ],
    });

  it("are stable and content-derived (same input → same id)", () => {
    const a = parseTrivyOutput(trivy("f.tf", 2))[0]!;
    const b = parseTrivyOutput(trivy("f.tf", 2))[0]!;
    expect(a.id).toBe(b.id);
  });

  it("differ when the location differs", () => {
    const mk = (line: number): Concern => parseTrivyOutput(trivy("f.tf", line))[0]!;
    expect(mk(2).id).not.toBe(mk(3).id);
  });
});

describe("rebaseConcern (multi-root — re-base a per-root concern onto cwd)", () => {
  const concern = (file: string): Concern => ({
    id: "orig",
    source: "terraform-validate",
    rule_id: "terraform-validate:Reference to undeclared resource",
    severity: "high",
    category: "correctness",
    evidence: "e",
    location: { file, line: 12 },
    remediation_hint: null,
  });

  it("prefixes the root's relDir and recomputes the id (so ✗→✓ stays consistent)", () => {
    const c = rebaseConcern(concern("main.tf"), "terraform/core");
    expect(c.location.file).toBe("terraform/core/main.tf");
    expect(c.id).not.toBe("orig");
    // deterministic: re-basing the same input yields the same id.
    expect(rebaseConcern(concern("main.tf"), "terraform/core").id).toBe(c.id);
  });

  it("is a no-op when the root IS cwd (relDir empty)", () => {
    const c = concern("main.tf");
    expect(rebaseConcern(c, "")).toBe(c);
  });
});

describe("isTerraformConcern", () => {
  const at = (file: string): Concern => ({
    id: "x",
    source: "checkov",
    rule_id: "checkov:CKV_X",
    severity: "high",
    category: "security",
    evidence: "e",
    location: { file, line: 1 },
    remediation_hint: null,
  });

  it("keeps .tf, .tfvars and .tofu concerns", () => {
    expect(isTerraformConcern(at("main.tf"))).toBe(true);
    expect(isTerraformConcern(at("modules/net/vpc.tf"))).toBe(true);
    expect(isTerraformConcern(at("envs/prod.tfvars"))).toBe(true);
    // `.tofu` since #13h(a): the OpenTofu half of a cross-dialect conflict has
    // to reach the fix loop, not just the `.tf` half the agent was shown.
    expect(isTerraformConcern(at("main.tofu"))).toBe(true);
    expect(isTerraformConcern(at("MAIN.TF"))).toBe(true);
  });

  it("drops non-Terraform concerns (checkov github_actions, trivy dockerfile)", () => {
    expect(isTerraformConcern(at(".github/workflows/ci.yml"))).toBe(false);
    expect(isTerraformConcern(at("Dockerfile"))).toBe(false);
    expect(isTerraformConcern(at("k8s/deployment.yaml"))).toBe(false);
    expect(isTerraformConcern(at("(unknown)"))).toBe(false);
  });
});

describe("concernKeyOf (line-independent identity — verification integrity)", () => {
  const at = (line: number | null): Pick<Concern, "source" | "rule_id" | "location"> => ({
    source: "checkov",
    rule_id: "checkov:CKV_AWS_23",
    location: { file: "main.tf", line },
  });

  it("is the SAME for the same rule+file at different lines (the core property)", () => {
    // this is what makes ✗→✓ verification survive a line-shifting fix.
    expect(concernKeyOf(at(76))).toBe(concernKeyOf(at(95)));
    expect(concernKeyOf(at(76))).toBe(concernKeyOf(at(null)));
  });

  it("differs when the rule or the file differs", () => {
    expect(concernKeyOf(at(10))).not.toBe(
      concernKeyOf({
        source: "checkov",
        rule_id: "checkov:CKV_AWS_8",
        location: { file: "main.tf", line: 10 },
      }),
    );
    expect(concernKeyOf(at(10))).not.toBe(
      concernKeyOf({
        source: "checkov",
        rule_id: "checkov:CKV_AWS_23",
        location: { file: "vars.tf", line: 10 },
      }),
    );
  });

  it("ignores the `source:` rule prefix so it matches the id's bare-rule normalization", () => {
    const withPrefix = concernKeyOf({
      source: "trivy",
      rule_id: "trivy:AVD-AWS-0130",
      location: { file: "main.tf", line: 5 },
    });
    const bare = concernKeyOf({
      source: "trivy",
      rule_id: "AVD-AWS-0130",
      location: { file: "main.tf", line: 5 },
    });
    expect(withPrefix).toBe(bare);
  });
});

describe("CVSS-anchored severity", () => {
  it("maps CVSS scores to severity bands (CVSS v3.1 ranges)", () => {
    expect(severityFromCvss(9.8)).toBe("critical");
    expect(severityFromCvss(9.0)).toBe("critical");
    expect(severityFromCvss(8.9)).toBe("high");
    expect(severityFromCvss(7.0)).toBe("high");
    expect(severityFromCvss(6.9)).toBe("medium");
    expect(severityFromCvss(4.0)).toBe("medium");
    expect(severityFromCvss(3.9)).toBe("low");
    expect(severityFromCvss(0.1)).toBe("low");
    expect(severityFromCvss(0)).toBe("info");
  });

  it("round-trips severity → representative score → severity", () => {
    for (const s of ["critical", "high", "medium", "low", "info"] as const) {
      expect(severityFromCvss(cvssScoreForSeverity(s))).toBe(s);
    }
  });
});

describe("isTerraformFile ↔ DEFAULT_ALLOWED_PATHS (the #13h(a) invariant)", () => {
  // The agreement with the write allow-list is asserted in
  // src/mcp/guardrails.defaultPaths.test.ts, beside the allow-list.
  it("matches case-insensitively, as the filesystems we run on do", () => {
    expect(isTerraformFile("Main.TOFU")).toBe(true);
    expect(isTerraformFile("MAIN.TF")).toBe(true);
  });
});
