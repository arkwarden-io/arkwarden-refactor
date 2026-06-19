import { describe, expect, it } from "vitest";
import {
  applySuppressions,
  auditNativeSkips,
  collectNativeSkips,
  findOrphanNativeSkips,
  parseInlineSuppressions,
  parseNativeSuppressions,
  parseSuppressionPolicy,
  type Suppression,
} from "#app/mcp/terraform/suppressions";
import type { Concern } from "#app/mcp/terraform/types";

const NOW = new Date("2026-06-16T12:00:00Z");

function concern(overrides: Partial<Concern> = {}): Concern {
  return {
    id: "abc123def456",
    source: "trivy",
    rule_id: "trivy:AVD-AWS-0088",
    severity: "high",
    category: "security",
    evidence: "S3 bucket is not encrypted",
    location: { file: "main.tf", line: 12 },
    remediation_hint: null,
    ...overrides,
  };
}

describe("parseInlineSuppressions", () => {
  it("parses a bare rule + reason", () => {
    const { suppressions } = parseInlineSuppressions(
      "# terramend:ignore:AVD-AWS-0088: we terminate TLS at the ALB\n",
      "main.tf",
    );
    expect(suppressions).toEqual([
      {
        source: "inline",
        rule: "AVD-AWS-0088",
        reason: "we terminate TLS at the ALB",
        expires: null,
        paths: [],
        file: "main.tf",
      },
    ]);
  });

  it("keeps a scanner-namespaced rule intact", () => {
    const { suppressions } = parseInlineSuppressions(
      "#terramend:ignore:trivy:AVD-AWS-0088:accepted risk\n",
      "s3.tf",
    );
    expect(suppressions[0]?.rule).toBe("trivy:AVD-AWS-0088");
    expect(suppressions[0]?.reason).toBe("accepted risk");
  });

  it("extracts an expires= token out of the reason", () => {
    const { suppressions } = parseInlineSuppressions(
      "# terramend:ignore:CKV_AWS_18: legacy log bucket expires=2026-12-31\n",
      "main.tf",
    );
    expect(suppressions[0]?.expires).toBe("2026-12-31");
    expect(suppressions[0]?.reason).toBe("legacy log bucket");
  });

  it("warns and skips a directive with no reason", () => {
    const { suppressions, warnings } = parseInlineSuppressions(
      "# terramend:ignore:AVD-AWS-0088\n",
      "main.tf",
    );
    expect(suppressions).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("main.tf:1");
  });

  it("ignores lines without the directive", () => {
    const { suppressions } = parseInlineSuppressions(
      'resource "aws_s3_bucket" "x" {}\n# a normal comment\n',
      "main.tf",
    );
    expect(suppressions).toEqual([]);
  });
});

describe("parseNativeSuppressions", () => {
  it("parses a checkov:skip with a reason", () => {
    const { suppressions } = parseNativeSuppressions(
      "  # checkov:skip=CKV_AWS_18: public assets bucket, logging not required\n",
      "s3.tf",
    );
    expect(suppressions).toEqual([
      {
        source: "inline",
        tool: "checkov",
        rule: "checkov:CKV_AWS_18",
        reason: "public assets bucket, logging not required",
        expires: null,
        paths: [],
        file: "s3.tf",
      },
    ]);
  });

  it("synthesises a reason for a reasonless checkov:skip", () => {
    const { suppressions } = parseNativeSuppressions("#checkov:skip=CKV2_AWS_1\n", "main.tf");
    expect(suppressions[0]?.rule).toBe("checkov:CKV2_AWS_1");
    expect(suppressions[0]?.reason).toBe("Native checkov skip directive");
  });

  it("parses a tfsec:ignore with an embedded expiry", () => {
    const { suppressions } = parseNativeSuppressions(
      "# tfsec:ignore:aws-s3-enable-bucket-encryption:exp:2026-12-31\n",
      "s3.tf",
    );
    expect(suppressions[0]).toMatchObject({
      tool: "tfsec",
      rule: "tfsec:aws-s3-enable-bucket-encryption",
      expires: "2026-12-31",
    });
  });

  it("parses a trivy:ignore with a space-separated expiry", () => {
    const { suppressions } = parseNativeSuppressions(
      "#trivy:ignore:AVD-AWS-0089 exp:2027-01-01\n",
      "main.tf",
    );
    expect(suppressions[0]).toMatchObject({
      tool: "trivy",
      rule: "trivy:AVD-AWS-0089",
      expires: "2027-01-01",
    });
  });

  it("ignores a #terramend:ignore (that is the inline parser's job)", () => {
    const { suppressions } = parseNativeSuppressions(
      "# terramend:ignore:AVD-AWS-0088: reason\n",
      "main.tf",
    );
    expect(suppressions).toEqual([]);
  });
});

describe("parseSuppressionPolicy", () => {
  it("parses a YAML suppressions block with reason + expiry + paths", () => {
    const raw = [
      "suppressions:",
      "  - rule: AVD-AWS-0088",
      "    reason: encrypted at the bucket-policy layer",
      "    expires: 2026-12-31",
      "    paths:",
      "      - modules/**",
      "  - rule: CKV_AWS_18",
      "    reason: access logs ship via the platform module",
    ].join("\n");
    const { suppressions, warnings } = parseSuppressionPolicy(raw, "yaml");
    expect(warnings).toEqual([]);
    expect(suppressions).toEqual([
      {
        source: "policy",
        rule: "AVD-AWS-0088",
        reason: "encrypted at the bucket-policy layer",
        expires: "2026-12-31",
        paths: ["modules/**"],
        file: null,
      },
      {
        source: "policy",
        rule: "CKV_AWS_18",
        reason: "access logs ship via the platform module",
        expires: null,
        paths: [],
        file: null,
      },
    ]);
  });

  it("parses the JSON form", () => {
    const raw = JSON.stringify({
      suppressions: [{ rule: "AVD-AWS-0088", reason: "compensating control" }],
    });
    const { suppressions } = parseSuppressionPolicy(raw, "json");
    expect(suppressions[0]?.rule).toBe("AVD-AWS-0088");
    expect(suppressions[0]?.source).toBe("policy");
  });

  it("warns and skips an entry missing a reason", () => {
    const { suppressions, warnings } = parseSuppressionPolicy(
      "suppressions:\n  - rule: AVD-AWS-0088\n",
      "yaml",
    );
    expect(suppressions).toEqual([]);
    expect(warnings[0]).toContain("rule");
  });

  it("warns and skips an entry with a malformed expiry", () => {
    const { suppressions, warnings } = parseSuppressionPolicy(
      "suppressions:\n  - rule: x\n    reason: y\n    expires: someday\n",
      "yaml",
    );
    expect(suppressions).toEqual([]);
    expect(warnings[0]).toContain("YYYY-MM-DD");
  });

  it("warns when suppressions is not a list", () => {
    const { suppressions, warnings } = parseSuppressionPolicy("suppressions: nope\n", "yaml");
    expect(suppressions).toEqual([]);
    expect(warnings[0]).toContain("must be a list");
  });

  it("is a silent no-op when there is no suppressions block", () => {
    expect(parseSuppressionPolicy("scan_scope: full\n", "yaml")).toEqual({
      suppressions: [],
      warnings: [],
    });
  });
});

describe("applySuppressions", () => {
  const noFiles = () => null;

  it("suppresses a concern matched by an inline directive in its own file", () => {
    const concerns = [concern()];
    const out = applySuppressions(concerns, {
      policy: [],
      cwd: "/repo",
      now: NOW,
      readFile: (f) => (f === "main.tf" ? "# terramend:ignore:AVD-AWS-0088: ALB TLS\n" : null),
    });
    expect(out[0]?.suppression).toEqual({ source: "inline", reason: "ALB TLS", expires: null });
  });

  it("honours a native checkov:skip on a surviving concern and tags its provenance", () => {
    const out = applySuppressions([concern({ source: "checkov", rule_id: "checkov:CKV_AWS_18" })], {
      policy: [],
      cwd: "/repo",
      now: NOW,
      readFile: (f) => (f === "main.tf" ? "# checkov:skip=CKV_AWS_18: public assets\n" : null),
    });
    expect(out[0]?.suppression).toEqual({
      source: "inline",
      reason: "public assets [via checkov skip]",
      expires: null,
    });
  });

  it("resurfaces an expired native trivy:ignore", () => {
    const out = applySuppressions([concern({ rule_id: "trivy:AVD-AWS-0088" })], {
      policy: [],
      cwd: "/repo",
      now: NOW,
      readFile: (f) => (f === "main.tf" ? "# trivy:ignore:AVD-AWS-0088 exp:2025-01-01\n" : null),
    });
    expect(out[0]?.suppression).toBeUndefined();
  });

  it("does not let an inline directive leak across files", () => {
    const out = applySuppressions([concern({ location: { file: "other.tf", line: 3 } })], {
      policy: [],
      cwd: "/repo",
      now: NOW,
      readFile: (f) => (f === "main.tf" ? "# terramend:ignore:AVD-AWS-0088: ALB TLS\n" : null),
    });
    expect(out[0]?.suppression).toBeUndefined();
  });

  it("suppresses across files via a policy entry with no paths", () => {
    const policy: Suppression[] = [
      {
        source: "policy",
        rule: "AVD-AWS-0088",
        reason: "org policy",
        expires: null,
        paths: [],
        file: null,
      },
    ];
    const out = applySuppressions([concern({ location: { file: "envs/prod/s3.tf", line: 9 } })], {
      policy,
      cwd: "/repo",
      now: NOW,
      readFile: noFiles,
    });
    expect(out[0]?.suppression?.source).toBe("policy");
  });

  it("scopes a policy entry to its paths glob", () => {
    const policy: Suppression[] = [
      {
        source: "policy",
        rule: "AVD-AWS-0088",
        reason: "modules only",
        expires: null,
        paths: ["modules/**"],
        file: null,
      },
    ];
    const inModule = applySuppressions(
      [concern({ location: { file: "modules/s3/main.tf", line: 1 } })],
      {
        policy,
        cwd: "/repo",
        now: NOW,
        readFile: noFiles,
      },
    );
    const outside = applySuppressions([concern({ location: { file: "main.tf", line: 1 } })], {
      policy,
      cwd: "/repo",
      now: NOW,
      readFile: noFiles,
    });
    expect(inModule[0]?.suppression).toBeDefined();
    expect(outside[0]?.suppression).toBeUndefined();
  });

  it("matches a bare rule against a namespaced concern rule_id", () => {
    const policy: Suppression[] = [
      {
        source: "policy",
        rule: "avd-aws-0088",
        reason: "case-insensitive",
        expires: null,
        paths: [],
        file: null,
      },
    ];
    const out = applySuppressions([concern()], {
      policy,
      cwd: "/repo",
      now: NOW,
      readFile: noFiles,
    });
    expect(out[0]?.suppression).toBeDefined();
  });

  it("resurfaces an expired suppression (no longer suppresses)", () => {
    const policy: Suppression[] = [
      {
        source: "policy",
        rule: "AVD-AWS-0088",
        reason: "lapsed",
        expires: "2025-01-01",
        paths: [],
        file: null,
      },
    ];
    const out = applySuppressions([concern()], {
      policy,
      cwd: "/repo",
      now: NOW,
      readFile: noFiles,
    });
    expect(out[0]?.suppression).toBeUndefined();
  });

  it("honours a still-valid expiry", () => {
    const policy: Suppression[] = [
      {
        source: "policy",
        rule: "AVD-AWS-0088",
        reason: "valid",
        expires: "2026-12-31",
        paths: [],
        file: null,
      },
    ];
    const out = applySuppressions([concern()], {
      policy,
      cwd: "/repo",
      now: NOW,
      readFile: noFiles,
    });
    expect(out[0]?.suppression?.expires).toBe("2026-12-31");
  });

  it("leaves unmatched concerns untouched", () => {
    const out = applySuppressions([concern()], {
      policy: [
        {
          source: "policy",
          rule: "SOME_OTHER_RULE",
          reason: "x",
          expires: null,
          paths: [],
          file: null,
        },
      ],
      cwd: "/repo",
      now: NOW,
      readFile: noFiles,
    });
    expect(out[0]?.suppression).toBeUndefined();
  });
});

describe("collectNativeSkips (line-aware)", () => {
  it("captures tool, namespaced rule, reason and 1-based line", () => {
    const content = [
      'resource "aws_s3_bucket" "b" {',
      "  # checkov:skip=CKV_AWS_20: public by design",
      "}",
    ].join("\n");
    const skips = collectNativeSkips(content, "s3.tf");
    expect(skips).toEqual([
      {
        tool: "checkov",
        rule: "checkov:CKV_AWS_20",
        reason: "public by design",
        expires: null,
        file: "s3.tf",
        line: 2,
      },
    ]);
  });

  it("reads tfsec/trivy expiry into expires (not reason)", () => {
    const skips = collectNativeSkips(
      "# tfsec:ignore:aws-s3-no-public-buckets:exp:2027-01-01\n",
      "a.tf",
    );
    expect(skips[0]?.expires).toBe("2027-01-01");
    expect(skips[0]?.rule).toBe("tfsec:aws-s3-no-public-buckets");
  });

  it("stays the single source of truth for parseNativeSuppressions", () => {
    const content = "# trivy:ignore:AVD-AWS-0086\n";
    expect(parseNativeSuppressions(content, "x.tf").suppressions[0]?.rule).toBe(
      collectNativeSkips(content, "x.tf")[0]?.rule,
    );
  });
});

describe("findOrphanNativeSkips / auditNativeSkips", () => {
  const skip = collectNativeSkips(
    "# checkov:skip=CKV_AWS_20: by design\n",
    "s3.tf",
  )[0] as ReturnType<typeof collectNativeSkips>[number];

  it("flags a skip with no corresponding concern as an orphan", () => {
    expect(findOrphanNativeSkips([skip], [])).toEqual([skip]);
  });

  it("does NOT flag a skip that matches a surviving concern (same rule + file)", () => {
    const matching = concern({
      source: "checkov",
      rule_id: "checkov:CKV_AWS_20",
      location: { file: "s3.tf", line: 1 },
    });
    expect(findOrphanNativeSkips([skip], [matching])).toEqual([]);
  });

  it("a same-rule concern in a DIFFERENT file is still an orphan (file-scoped)", () => {
    const elsewhere = concern({
      source: "checkov",
      rule_id: "checkov:CKV_AWS_20",
      location: { file: "other.tf", line: 1 },
    });
    expect(findOrphanNativeSkips([skip], [elsewhere])).toEqual([skip]);
  });

  it("auditNativeSkips walks files via the reader and partitions orphans", () => {
    const files = ["s3.tf", "missing.tf"];
    const read = (rel: string) =>
      rel === "s3.tf" ? "# checkov:skip=CKV_AWS_20: by design\n" : null;
    const audit = auditNativeSkips(files, [], read);
    expect(audit.skips).toHaveLength(1);
    expect(audit.orphans).toHaveLength(1);
    expect(audit.orphans[0]?.rule).toBe("checkov:CKV_AWS_20");
  });
});
