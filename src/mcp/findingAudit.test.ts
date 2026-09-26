import { describe, expect, it } from "vitest";
import {
  auditComments,
  type CitedCode,
  claimsBlockingSeverity,
  declaredAddresses,
  evaluateFindingAudit,
  type FindingAudit,
  formatWithheldFindingsNote,
  withMarker,
} from "#app/mcp/findingAudit";

const HCL = [
  'resource "aws_s3_bucket" "logs" {',
  '  bucket = "logs"',
  "}",
  'data "aws_iam_policy_document" "read" {}',
  'module "vpc" {',
  '  source = "./vpc"',
  "}",
].join("\n");

const cited: CitedCode = { path: "main.tf", line: 2, side: "RIGHT", content: HCL };

const ALL_CAPS_CLEAR = {
  hygiene_only: "does_not_apply",
  non_production_scope: "does_not_apply",
  defense_in_depth_only: "does_not_apply",
  requires_existing_admin: "does_not_apply",
  single_resource_blast: "does_not_apply",
  non_default_input: "does_not_apply",
  requires_user_action: "does_not_apply",
} as const;

const ALL_COHERENT = {
  cited_code_exists: "pass",
  exposure_path: "pass",
  not_mitigated_elsewhere: "pass",
  config_reachable: "pass",
} as const;

function audit(overrides: Partial<FindingAudit> = {}): FindingAudit {
  return {
    resource_address: "aws_s3_bucket.logs",
    coherence: ALL_COHERENT,
    exposure_path: "the bucket policy grants s3:GetObject to Principal *",
    impact: 5,
    likelihood: 5,
    exposure: "internet",
    caps: ALL_CAPS_CLEAR,
    ...overrides,
  };
}

describe("evaluateFindingAudit — calibration", () => {
  it("computes the severity from the inputs, not from any claim", () => {
    const out = evaluateFindingAudit(audit(), cited);
    expect(out).toMatchObject({ verdict: "post", severity: "critical", hazard: 10 });
  });

  it("reserves critical for internet exposure", () => {
    const out = evaluateFindingAudit(audit({ exposure: "internal" }), cited);
    // (5+5)×0.8 = 8 is the critical band, but nothing outside the internet reaches it
    expect(out).toMatchObject({ verdict: "post", severity: "high", hazard: 8 });
  });

  it("maps the hazard bands 8 / 6 / 3", () => {
    const sev = (impact: number, likelihood: number) => {
      const out = evaluateFindingAudit(audit({ impact, likelihood }), cited);
      return out.verdict === "post" ? out.severity : "withheld";
    };
    expect(sev(4, 4)).toBe("critical");
    expect(sev(3, 3)).toBe("high");
    expect(sev(2, 1)).toBe("medium");
    expect(sev(1, 1)).toBe("low");
  });

  it("lets an applying cap lower the severity and never raise it", () => {
    const capped = evaluateFindingAudit(
      audit({ caps: { ...ALL_CAPS_CLEAR, requires_existing_admin: "applies" } }),
      cited,
    );
    expect(capped).toMatchObject({ severity: "medium", capsApplied: ["requires_existing_admin"] });

    const alreadyLow = evaluateFindingAudit(
      audit({
        impact: 1,
        likelihood: 1,
        caps: { ...ALL_CAPS_CLEAR, non_default_input: "applies" },
      }),
      cited,
    );
    expect(alreadyLow).toMatchObject({ severity: "low" });
  });

  it("applies the strictest of several caps", () => {
    const out = evaluateFindingAudit(
      audit({ caps: { ...ALL_CAPS_CLEAR, non_default_input: "applies", hygiene_only: "applies" } }),
      cited,
    );
    expect(out).toMatchObject({ severity: "low" });
  });

  it("never applies an unknown or omitted cap, and says the calibration is incomplete", () => {
    const out = evaluateFindingAudit(
      audit({ caps: { requires_existing_admin: "unknown" } }),
      cited,
    );
    expect(out).toMatchObject({ verdict: "post", severity: "critical" });
    if (out.verdict === "post") expect(out.unknownCaps).toContain("requires_existing_admin");
  });
});

describe("evaluateFindingAudit — coherence", () => {
  it("withholds a finding that fails a rule, naming the rule", () => {
    const out = evaluateFindingAudit(
      audit({ coherence: { ...ALL_COHERENT, not_mitigated_elsewhere: "fail" } }),
      cited,
    );
    expect(out.verdict).toBe("withhold");
    if (out.verdict === "withhold") expect(out.reasons[0]).toContain("not_mitigated_elsewhere");
  });

  it("withholds a finding citing a resource the file does not declare, whatever the reviewer said", () => {
    const out = evaluateFindingAudit(audit({ resource_address: "aws_s3_bucket.ghost" }), cited);
    expect(out).toEqual({
      verdict: "withhold",
      reasons: ["cites `aws_s3_bucket.ghost`, which is not declared in `main.tf`"],
    });
  });

  it("matches an instance address against the block it indexes", () => {
    expect(
      evaluateFindingAudit(audit({ resource_address: "aws_s3_bucket.logs[0]" }), cited).verdict,
    ).toBe("post");
    const inModule = { ...cited, line: 6 };
    expect(
      evaluateFindingAudit(audit({ resource_address: 'module.vpc["a"]' }), inModule).verdict,
    ).toBe("post");
  });

  // a .tfvars file assigns values and declares no blocks, so the declaration
  // check would withhold every finding cited there
  it("does not apply the declaration check to .tfvars", () => {
    const tfvars = {
      ...cited,
      path: "prod.tfvars",
      content: 'bucket_acl = "public-read"\n',
      line: 1,
    };
    expect(evaluateFindingAudit(audit(), tfvars).verdict).toBe("post");
  });

  it("withholds a finding whose cited line sits inside a different resource", () => {
    const out = evaluateFindingAudit(
      audit({ resource_address: "data.aws_iam_policy_document.read" }),
      cited,
    );
    expect(out).toEqual({
      verdict: "withhold",
      reasons: [
        "cites `data.aws_iam_policy_document.read`, but line 2 of `main.tf` is inside `aws_s3_bucket.logs`",
      ],
    });
  });

  it("withholds a citation past the end of the file or into a missing file", () => {
    expect(evaluateFindingAudit(audit(), { ...cited, line: 99 }).verdict).toBe("withhold");
    expect(evaluateFindingAudit(audit(), { ...cited, content: null }).verdict).toBe("withhold");
    // a trailing newline must not mint a citable phantom line
    expect(
      evaluateFindingAudit(audit(), { ...cited, content: `${HCL}\n`, line: 8 }).verdict,
    ).toBe("withhold");
  });

  it("does not check LEFT-side citations, which are not on disk", () => {
    const out = evaluateFindingAudit(audit({ resource_address: "aws_s3_bucket.ghost" }), {
      ...cited,
      side: "LEFT",
      content: null,
    });
    expect(out.verdict).toBe("post");
  });

  it("reads an exposure_path pass without the sentence as unknown", () => {
    const { exposure_path: _, ...rest } = audit();
    const out = evaluateFindingAudit(rest as FindingAudit, cited);
    expect(out.verdict).toBe("post");
    if (out.verdict === "post") expect(out.unknownCoherence).toContain("exposure_path");
  });
});

describe("markers and batch audit", () => {
  it("replaces a leading marker or prefixes one", () => {
    expect(withMarker("🚨 public bucket", "⚠️")).toBe("⚠️ public bucket");
    expect(withMarker("⚠️ public bucket", "ℹ️")).toBe("ℹ️ public bucket");
    expect(withMarker("public bucket", "🚨")).toBe("🚨 public bucket");
  });

  it("recognises a blocking claim", () => {
    expect(claimsBlockingSeverity("🚨 x")).toBe(true);
    expect(claimsBlockingSeverity("⚠️ x")).toBe(true);
    expect(claimsBlockingSeverity("ℹ️ x")).toBe(false);
    expect(claimsBlockingSeverity("nit: rename")).toBe(false);
  });

  it("declares resource, data and module addresses", () => {
    expect([...declaredAddresses(HCL)].sort()).toEqual([
      "aws_s3_bucket.logs",
      "data.aws_iam_policy_document.read",
      "module.vpc",
    ]);
  });

  it("withholds, recalibrates and passes through in one batch", () => {
    const { comments, report } = auditComments(
      [
        {
          path: "main.tf",
          line: 2,
          body: "🚨 bucket is public",
          audit: audit({ exposure: "privileged" }),
        },
        { path: "main.tf", line: 2, body: "🚨 ghost", audit: audit({ resource_address: "x.y" }) },
        { path: "main.tf", line: 2, body: "nit: rename" },
      ],
      () => HCL,
    );
    expect(comments.map((c) => c.body)).toEqual(["⚠️ bucket is public", "nit: rename"]);
    expect(report.withheld).toHaveLength(1);
    expect(report.calibrated[0]).toMatchObject({ severity: "medium", claimed: "🚨" });
    expect(formatWithheldFindingsNote(report.withheld)).toContain(
      "Withheld by the pre-post audit (1)",
    );
  });

  // the address is agent-supplied and quoted into a <details> block in the
  // review body: a backtick closes the code span, `</details>` the block
  it("neutralises an agent-supplied address in the withheld note", () => {
    const out = evaluateFindingAudit(audit({ resource_address: "x.y`</details>\n# pwned" }), cited);
    expect(out.verdict).toBe("withhold");
    const note = formatWithheldFindingsNote([
      { path: "main.tf", line: 2, reasons: out.verdict === "withhold" ? out.reasons : [] },
    ]);
    expect(note.match(/<\/details>/g)).toHaveLength(1);
    expect(note).not.toContain("\n# pwned");
    expect(note).toContain("cites `x.y'&lt;/details> # pwned`");
  });

  it("truncates a long address", () => {
    const out = evaluateFindingAudit(audit({ resource_address: `a.${"b".repeat(500)}` }), cited);
    expect(out.verdict === "withhold" && out.reasons[0]!.length).toBeLessThan(300);
  });

  it("caps the withheld note", () => {
    const withheld = Array.from({ length: 60 }, (_, i) => ({
      path: "main.tf",
      line: i + 1,
      reasons: ["fails `config_reachable`"],
    }));
    const note = formatWithheldFindingsNote(withheld);
    expect(note).toContain("Withheld by the pre-post audit (60)");
    expect(note).toContain("…and 10 more not shown");
    expect(note).not.toContain("`main.tf:51`");
  });
});
