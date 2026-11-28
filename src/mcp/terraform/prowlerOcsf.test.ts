import { describe, expect, it } from "vitest";
import { indexTfResources, mapExternalFindings, matchResource } from "#app/mcp/terraform/cspm";
import {
  DETECTION_FINDING_CREATE,
  freeComplianceRefs,
  isFreeFrameworkKey,
  isProwlerOcsf,
  isUnterminatedJsonArray,
  parseProwlerOcsf,
  prowlerSeverity,
  tagHints,
} from "#app/mcp/terraform/prowlerOcsf";

/** A Prowler OCSF DetectionFinding, shaped as `ocsf.py` writes it. */
function finding(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type_uid: DETECTION_FINDING_CREATE,
    metadata: {
      event_code: "s3_bucket_public_access",
      product: { name: "Prowler", version: "5.14.0" },
    },
    status_code: "FAIL",
    status_detail: "Bucket acme-prod-logs is publicly accessible.",
    severity: "High",
    severity_id: 4,
    finding_info: { title: "S3 bucket is publicly accessible", desc: "…" },
    remediation: {
      desc: "Block public access on the bucket.",
      references: ["https://docs.aws.amazon.com/s3/block-public-access"],
    },
    resources: [
      {
        uid: "arn:aws:s3:::acme-prod-logs",
        name: "acme-prod-logs",
        type: "AwsS3Bucket",
        region: "eu-west-2",
        labels: ["env:production", "Name:acme-prod-logs"],
      },
    ],
    cloud: {
      provider: "aws",
      account: { uid: "1234567890" },
      region: "eu-west-2",
    },
    ...over,
  };
}

const HCL = `
resource "aws_s3_bucket" "logs" {
  bucket = "acme-prod-logs"
}

resource "aws_security_group" "web" {
  name = "web-sg"
}
`;
const index = () => indexTfResources([{ file: "main.tf", hcl: HCL }]);

describe("isProwlerOcsf", () => {
  it("recognises a DetectionFinding array by type_uid", () => {
    expect(isProwlerOcsf([finding()])).toBe(true);
  });

  it("recognises it by product name when type_uid drifted", () => {
    expect(isProwlerOcsf([finding({ type_uid: 200499 })])).toBe(true);
  });

  it("never claims the native external-findings feed or junk", () => {
    expect(
      isProwlerOcsf({
        schema: "infraweaver.external-findings/v1",
        findings: [],
      }),
    ).toBe(false);
    expect(isProwlerOcsf([])).toBe(false);
    expect(isProwlerOcsf(null)).toBe(false);
    expect(isProwlerOcsf([{ rule_id: "x" }])).toBe(false);
  });
});

describe("isUnterminatedJsonArray", () => {
  it("flags a crashed / in-progress Prowler file", () => {
    expect(isUnterminatedJsonArray('[\n  {"a": 1},\n  {"b": 2}\n')).toBe(true);
  });

  it("accepts a completed file and ignores non-arrays", () => {
    expect(isUnterminatedJsonArray("[{}]")).toBe(false);
    expect(isUnterminatedJsonArray('{"findings": []}')).toBe(false);
  });
});

describe("prowlerSeverity", () => {
  it.each(["constructor", "__proto__", "toString", "hasOwnProperty"])(
    "reads a severity named like an object member (%s) as the default, not as that member",
    (word) => {
      expect(prowlerSeverity({ severity: word })).toBe("medium");
      expect(prowlerSeverity({ severity: word, severity_id: 4 })).toBe("high");
    },
  );

  it("maps the OCSF severity NAME", () => {
    expect(prowlerSeverity({ severity: "Critical" })).toBe("critical");
    expect(prowlerSeverity({ severity: "Informational" })).toBe("info");
  });

  it("maps severity_id by the OCSF enum, not as a CVSS score", () => {
    // The regression this guards: reading 5 as a CVSS number yields `medium`,
    // silently downgrading every Critical Prowler finding.
    expect(prowlerSeverity({ severity_id: 5 })).toBe("critical");
    expect(prowlerSeverity({ severity_id: 4 })).toBe("high");
    expect(prowlerSeverity({ severity_id: 2 })).toBe("low");
    expect(prowlerSeverity({ severity_id: 1 })).toBe("info");
    expect(prowlerSeverity({ severity_id: 0 })).toBe("info");
  });

  it("defaults to medium when the feed says nothing", () => {
    expect(prowlerSeverity({})).toBe("medium");
  });
});

describe("compliance enrichment (free frameworks only)", () => {
  it("accepts the six free frameworks and rejects paywalled ones", () => {
    for (const k of [
      "ENS-RD2022",
      "NIS2",
      "GDPR",
      "C5",
      "NIST-800-53-REVISION-5",
      "NIST-CSF-2.0",
    ]) {
      expect(isFreeFrameworkKey(k), `${k} should be free`).toBe(true);
    }
    // Licence-critical: CIS/ISO/PCI content is paywalled or no-derivatives and
    // must never be carried, not even as requirement ids.
    for (const k of ["CIS-3.0", "ISO27001-2013", "PCI-4.0", "SOC2", "HIPAA"]) {
      expect(isFreeFrameworkKey(k), `${k} must be dropped`).toBe(false);
    }
  });

  it("carries free refs and silently drops the rest", () => {
    const refs = freeComplianceRefs({
      unmapped: {
        compliance: {
          "ENS-RD2022": ["op.exp.2", "mp.info.3"],
          "CIS-3.0": ["2.1.5"],
          GDPR: ["article_32"],
        },
      },
    });
    expect(refs).toEqual(["ENS-RD2022: op.exp.2", "ENS-RD2022: mp.info.3", "GDPR: article_32"]);
    expect(refs.join(" ")).not.toContain("CIS");
  });

  it("tolerates a finding with no compliance block", () => {
    expect(freeComplianceRefs({})).toEqual([]);
    expect(freeComplianceRefs({ unmapped: {} })).toEqual([]);
  });
});

describe("parseProwlerOcsf", () => {
  it("maps a FAIL finding into the shared external-finding shape", () => {
    const { findings, summary } = parseProwlerOcsf([finding()]);
    expect(summary.failed).toBe(1);
    const f = findings[0];
    expect(f?.rule_id).toBe("s3_bucket_public_access");
    expect(f?.provider).toBe("aws");
    expect(f?.severity).toBe("high");
    expect(f?.title).toBe("S3 bucket is publicly accessible");
    expect(f?.message).toContain("publicly accessible");
    expect(f?.remediation).toContain("Block public access");
    expect(f?.remediation).toContain("https://docs.aws.amazon.com/s3/block-public-access");
    expect(f?.resource?.arn).toBe("arn:aws:s3:::acme-prod-logs");
    expect(f?.resource?.id).toBe("acme-prod-logs");
    // the CLOUD type must not leak into the Terraform `type` slot, or the
    // type-narrowed correlation passes would silently never match.
    expect(f?.resource?.type).toBeUndefined();
  });

  it("carries the canonical uid, cloud type, account and region for the inventory join", () => {
    const f = parseProwlerOcsf([finding()]).findings[0];
    expect(f?.resource).toMatchObject({
      uid: "arn:aws:s3:::acme-prod-logs",
      cloud_type: "AwsS3Bucket",
      account: "1234567890",
      region: "eu-west-2",
    });
  });

  it("counts PASS / MANUAL / muted without mapping them", () => {
    const { findings, summary } = parseProwlerOcsf([
      finding(),
      finding({ status_code: "PASS" }),
      finding({ status_code: "MANUAL" }),
      // muted: status says Suppressed while status_code still carries FAIL.
      finding({ status: "Suppressed" }),
    ]);
    expect(findings).toHaveLength(1);
    expect(summary).toMatchObject({
      total: 4,
      failed: 1,
      passed: 1,
      manual: 1,
      muted: 1,
    });
  });

  it("counts a muted PASS as a PASS — requirement coverage is computed off it", () => {
    const { summary } = parseProwlerOcsf([
      finding({ status_code: "PASS", status: "Suppressed" }),
      finding({ status: "Suppressed" }),
    ]);
    expect(summary.passed).toBe(1);
    expect(summary.muted).toBe(1);
  });

  it("separates an unmodelled status from a malformed object", () => {
    const { summary } = parseProwlerOcsf([finding({ status_code: "SKIPPED" }), { junk: 1 }]);
    expect(summary.unknown_status).toBe(1);
    expect(summary.malformed).toBe(1);
  });

  it("routes a malformed finding to the tally, never failing the run", () => {
    const { findings, summary } = parseProwlerOcsf([
      finding(),
      { nonsense: true },
      finding({ metadata: { product: { name: "Prowler" } } }), // no event_code
    ]);
    expect(findings).toHaveLength(1);
    expect(summary.malformed).toBe(2);
  });

  it("records the product version and warns (not fails) on type_uid drift", () => {
    const { summary } = parseProwlerOcsf([finding({ type_uid: 200499 })]);
    expect(summary.product_version).toBe("5.14.0");
    expect(summary.schema_warning).toContain("200499");
    expect(summary.failed).toBe(1);
  });

  it("appends free-framework compliance refs to the remediation evidence", () => {
    const { findings } = parseProwlerOcsf([
      finding({
        unmapped: {
          compliance: { GDPR: ["article_32"], "CIS-3.0": ["2.1.5"] },
        },
      }),
    ]);
    expect(findings[0]?.remediation).toContain("GDPR: article_32");
    expect(findings[0]?.remediation).not.toContain("CIS");
  });

  it("is pure and deterministic", () => {
    const items = [finding(), finding({ status_code: "PASS" })];
    expect(parseProwlerOcsf(items)).toEqual(parseProwlerOcsf(items));
  });
});

describe("correlation of a parsed Prowler finding", () => {
  it("maps to the Terraform resource via the ARN segment", () => {
    const { findings } = parseProwlerOcsf([finding()]);
    const { concerns, unmapped } = mapExternalFindings(findings, index());
    expect(unmapped).toHaveLength(0);
    expect(concerns[0]?.rule_id).toBe("reviewer:aws-s3_bucket_public_access");
    expect(concerns[0]?.location).toEqual({ file: "main.tf", line: 2 });
    expect(concerns[0]?.severity).toBe("high");
  });

  it("falls back to a tag hint when no ARN or id matches", () => {
    const hit = matchResource(
      {
        rule_id: "x",
        resource: { arn: "arn:aws:ec2:::i-999", tags: ["web-sg"] },
      },
      index(),
    );
    expect(hit?.address).toBe("aws_security_group.web");
  });

  it("refuses an AMBIGUOUS tag hint rather than guessing", () => {
    // "shared" appears in both blocks — no evidence, so no mapping.
    const ambiguous = indexTfResources([
      {
        file: "m.tf",
        hcl: `resource "aws_s3_bucket" "a" { tags = { env = "shared" } }\nresource "aws_s3_bucket" "b" { tags = { env = "shared" } }`,
      },
    ]);
    expect(matchResource({ rule_id: "x", resource: { tags: ["shared"] } }, ambiguous)).toBeNull();
  });

  it("ignores short tag values that would match half the repo", () => {
    expect(matchResource({ rule_id: "x", resource: { tags: ["web"] } }, index())).toBeNull();
  });

  it("returns an honest unmapped entry when nothing correlates", () => {
    const { findings } = parseProwlerOcsf([
      finding({
        resources: [
          {
            uid: "arn:aws:rds:::db-not-in-code",
            name: "db-not-in-code",
            labels: [],
          },
        ],
      }),
    ]);
    const { concerns, unmapped } = mapExternalFindings(findings, index());
    expect(concerns).toHaveLength(0);
    expect(unmapped).toHaveLength(1);
  });
});

describe("tagHints", () => {
  it("takes only IDENTITY tag values, lower-cased", () => {
    // env/owner/tier describe a fleet, not a resource: matching on them would pin
    // every finding in that fleet to whichever block happened to contain the word.
    expect(tagHints(["Name:acme-prod-logs", "env:production", "Owner:platform-team"])).toEqual([
      "acme-prod-logs",
    ]);
  });

  it("drops values too short to identify anything", () => {
    expect(tagHints(["Name:eu"])).toEqual([]);
  });

  it("keeps an ARN-valued Name tag whole", () => {
    expect(tagHints(["Name:arn:aws:s3:::acme-logs"])).toEqual(["arn:aws:s3:::acme-logs"]);
  });

  it("ignores a bare label with no key — not attributable to an identity tag", () => {
    expect(tagHints(["acme-prod-logs"])).toEqual([]);
  });

  it("tolerates a missing or malformed labels array", () => {
    expect(tagHints(undefined)).toEqual([]);
    expect(tagHints([])).toEqual([]);
  });
});
