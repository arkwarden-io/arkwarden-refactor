import { describe, expect, it } from "vitest";
import {
  indexTfResources,
  isExternalFindings,
  mapExternalFindings,
  matchResource,
  normalizeExternalSeverity,
} from "#app/mcp/terraform/cspm";

const HCL = `
resource "aws_s3_bucket" "logs" {
  bucket = "acme-prod-logs"
  tags = {
    Name = "acme-prod-logs"
  }
}

resource "aws_security_group" "web" {
  name = "web-sg"
}
`;

const index = () => indexTfResources([{ file: "main.tf", hcl: HCL }]);

describe("indexTfResources", () => {
  it("captures each resource block with its address, line and identifiers", () => {
    const idx = index();
    expect(idx.map((e) => e.address)).toEqual([
      "aws_s3_bucket.logs",
      "aws_security_group.web",
    ]);
    const bucket = idx[0];
    expect(bucket?.file).toBe("main.tf");
    expect(bucket?.line).toBe(2); // the `resource "aws_s3_bucket" "logs" {` line
    expect(bucket?.identifiers).toContain("acme-prod-logs");
  });
});

describe("matchResource", () => {
  it("matches on an explicit Terraform address (module prefixes tolerated)", () => {
    const idx = index();
    expect(
      matchResource(
        { rule_id: "r", resource: { address: "aws_s3_bucket.logs" } },
        idx,
      )?.name,
    ).toBe("logs");
    expect(
      matchResource(
        { rule_id: "r", resource: { address: "module.x.aws_s3_bucket.logs" } },
        idx,
      )?.name,
    ).toBe("logs");
  });

  it("matches on type + name", () => {
    const idx = index();
    expect(
      matchResource(
        { rule_id: "r", resource: { type: "aws_security_group", name: "web" } },
        idx,
      )?.address,
    ).toBe("aws_security_group.web");
  });

  it("correlates a cloud id / ARN against the block's identifier values", () => {
    const idx = index();
    expect(
      matchResource(
        {
          rule_id: "r",
          resource: { type: "aws_s3_bucket", id: "acme-prod-logs" },
        },
        idx,
      )?.name,
    ).toBe("logs");
    expect(
      matchResource(
        { rule_id: "r", resource: { arn: "arn:aws:s3:::acme-prod-logs" } },
        idx,
      )?.name,
    ).toBe("logs");
  });

  it("returns null when nothing matches or there is no resource key", () => {
    const idx = index();
    expect(
      matchResource(
        { rule_id: "r", resource: { address: "aws_s3_bucket.nope" } },
        idx,
      ),
    ).toBeNull();
    expect(matchResource({ rule_id: "r" }, idx)).toBeNull();
  });

  it("never matches an ARN on an incidental substring — segments must be exact", () => {
    const idx = indexTfResources([
      {
        file: "main.tf",
        hcl: `
resource "aws_s3_bucket" "other" {
  acl = "private"
}
`,
      },
    ]);
    // "private" is a value in the block, and the ARN merely CONTAINS ":private";
    // pinning the alert to this block would remediate the wrong resource — an
    // unmappable alert must stay honestly unmapped instead.
    expect(
      matchResource(
        { rule_id: "r", resource: { arn: "arn:aws:s3:::private-bucket" } },
        idx,
      ),
    ).toBeNull();
    // ...while an exact segment still matches.
    expect(
      matchResource(
        { rule_id: "r", resource: { arn: "arn:aws:s3:::private" } },
        idx,
      )?.name,
    ).toBe("other");
  });
});

describe("normalizeExternalSeverity", () => {
  it("maps severity words and numeric CVSS onto our scale", () => {
    expect(normalizeExternalSeverity("CRITICAL")).toBe("critical");
    expect(normalizeExternalSeverity("informational")).toBe("info");
    expect(normalizeExternalSeverity("9.8")).toBe("critical");
    expect(normalizeExternalSeverity("5.1")).toBe("medium");
    expect(normalizeExternalSeverity(undefined)).toBe("medium");
  });
});

describe("mapExternalFindings", () => {
  it("maps a matched alert to a reviewer-source concern at the resource's file:line", () => {
    const { concerns, unmapped } = mapExternalFindings(
      [
        {
          rule_id: "aws-s3-public",
          provider: "wiz",
          severity: "high",
          title: "S3 bucket is publicly readable",
          remediation: "Set the bucket ACL to private",
          resource: { address: "aws_s3_bucket.logs" },
        },
      ],
      index(),
    );
    expect(unmapped).toHaveLength(0);
    expect(concerns).toHaveLength(1);
    const c = concerns[0];
    expect(c?.source).toBe("reviewer");
    expect(c?.rule_id).toBe("reviewer:wiz-aws-s3-public"); // provider + rule preserved
    expect(c?.location).toEqual({ file: "main.tf", line: 2 });
    expect(c?.severity).toBe("high");
    expect(c?.category).toBe("security");
    expect(c?.evidence).toBe("S3 bucket is publicly readable");
    expect(c?.remediation_hint).toBe("Set the bucket ACL to private");
  });

  it("reports an alert that can't be tied to code as unmapped, never a concern", () => {
    const { concerns, unmapped } = mapExternalFindings(
      [{ rule_id: "x", resource: { arn: "arn:aws:s3:::not-in-repo" } }],
      index(),
    );
    expect(concerns).toHaveLength(0);
    expect(unmapped).toHaveLength(1);
    expect(unmapped[0]?.reason).toMatch(/no Terraform resource/);
  });
});

describe("isExternalFindings", () => {
  it("recognises an external feed and rejects other shapes", () => {
    expect(
      isExternalFindings({ findings: [{ rule_id: "x", resource: {} }] }),
    ).toBe(true);
    expect(
      isExternalFindings({
        schema: "infraweaver.external-findings/v1",
        findings: [],
      }),
    ).toBe(true);
    expect(isExternalFindings({ runs: [] })).toBe(false); // SARIF
    expect(isExternalFindings(null)).toBe(false);
  });
});
