import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PolicyRuleSpec } from "@infraweaver-io/policy-spec/spec";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { runConftest } from "#app/mcp/policy";
import { evaluatePolicyGate, staticValues } from "#app/mcp/terraform/policyGate";

const tempDirs: string[] = [];

function makeDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "infraweaver-policy-gate-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SSE: PolicyRuleSpec = {
  id: "s3-sse-kms",
  title: "S3 buckets use KMS encryption",
  source_requirement: "Data at rest must be encrypted with a managed key.",
  resource_type: "aws_s3_bucket_server_side_encryption_configuration",
  attribute: "rule.apply_server_side_encryption_by_default.sse_algorithm",
  operator: "equals",
  value: "aws:kms",
  when_absent: "violation",
  severity: "high",
  theme: "encryption-at-rest",
  message: "S3 encryption must use aws:kms",
};

const OWNER_TAG: PolicyRuleSpec = {
  id: "bucket-owner-tag",
  title: "Buckets carry an Owner tag",
  source_requirement: "Every resource must name its owner.",
  resource_type: "aws_s3_bucket",
  attribute: "tags.owner",
  operator: "non_empty",
  when_absent: "violation",
  severity: "medium",
  theme: "resource-governance",
  message: "bucket has no Owner tag",
};

const sse = (
  algorithm: string,
) => `resource "aws_s3_bucket_server_side_encryption_configuration" "b" {
  bucket = aws_s3_bucket.b.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = ${algorithm}
    }
  }
}
`;

/** a conftest double that must not be reached. */
const noConftest = vi.fn<typeof runConftest>(() => {
  throw new Error("conftest should not run");
});

describe("evaluatePolicyGate — Cloud rules from configuration", () => {
  it("passes a literal compliant value", () => {
    const cwd = makeDir({ "main.tf": sse('"aws:kms"') });
    expect(evaluatePolicyGate(cwd, [SSE], { conftest: noConftest })?.verdict).toBe("pass");
  });

  it("fails a literal violating value, with its file and line", () => {
    const cwd = makeDir({ "infra/main.tf": `\n${sse('"AES256"')}` });
    const gate = evaluatePolicyGate(cwd, [SSE], { conftest: noConftest });
    expect(gate?.verdict).toBe("fail");
    expect(gate?.violations).toEqual([
      expect.objectContaining({
        rule_id: expect.stringContaining("s3-sse-kms"),
        resource: "aws_s3_bucket_server_side_encryption_configuration.b",
        file: "infra/main.tf",
        line: 2,
      }),
    ]);
  });

  it("is INCONCLUSIVE, never a pass, when the value is a variable", () => {
    const cwd = makeDir({ "main.tf": sse("var.algorithm") });
    const gate = evaluatePolicyGate(cwd, [SSE], { conftest: noConftest });
    expect(gate?.verdict).toBe("inconclusive");
    expect(gate?.inconclusive).toHaveLength(1);
  });

  it("is inconclusive when the block on the path is dynamic", () => {
    const tf = `resource "aws_s3_bucket_server_side_encryption_configuration" "b" {
  dynamic "rule" {
    for_each = var.rules
    content {}
  }
}
`;
    const cwd = makeDir({ "main.tf": tf });
    expect(evaluatePolicyGate(cwd, [SSE], { conftest: noConftest })?.verdict).toBe("inconclusive");
  });

  it("applies when_absent when the block is simply not written", () => {
    const tf = `resource "aws_s3_bucket_server_side_encryption_configuration" "b" {
  bucket = "x"
}
`;
    const cwd = makeDir({ "main.tf": tf });
    expect(evaluatePolicyGate(cwd, [SSE], { conftest: noConftest })?.verdict).toBe("fail");
  });

  it("reads a multi-line tags map, and refuses to half-read one it cannot parse", () => {
    const tagged = makeDir({
      "main.tf": 'resource "aws_s3_bucket" "b" {\n  tags = {\n    owner = "platform"\n  }\n}\n',
    });
    expect(evaluatePolicyGate(tagged, [OWNER_TAG], { conftest: noConftest })?.verdict).toBe("pass");

    const merged = makeDir({
      "main.tf": 'resource "aws_s3_bucket" "b" {\n  tags = merge(local.tags, { owner = "x" })\n}\n',
    });
    expect(evaluatePolicyGate(merged, [OWNER_TAG], { conftest: noConftest })?.verdict).toBe(
      "inconclusive",
    );
  });

  it("reports an approved rule it cannot read as inconclusive instead of dropping it", () => {
    const cwd = makeDir({ "main.tf": sse('"aws:kms"') });
    const broken = { ...SSE, id: "Not Kebab" };
    const gate = evaluatePolicyGate(cwd, [broken], { conftest: noConftest });
    expect(gate?.verdict).toBe("inconclusive");
  });
});

describe("evaluatePolicyGate — against a workflow-provided plan", () => {
  function plan(changes: unknown[]) {
    return JSON.stringify({ format_version: "1.2", resource_changes: changes });
  }
  const change = (actions: string[], algorithm: string) => ({
    address: "aws_s3_bucket_server_side_encryption_configuration.b",
    type: "aws_s3_bucket_server_side_encryption_configuration",
    change: {
      actions,
      after: {
        rule: [{ apply_server_side_encryption_by_default: [{ sse_algorithm: algorithm }] }],
      },
    },
  });

  it("judges Cloud rules against the plan when one is present, like the emitted Rego", () => {
    // the configuration says var.algorithm; the plan knows the value.
    const cwd = makeDir({
      "main.tf": sse("var.algorithm"),
      "plan.json": plan([change(["create"], "AES256")]),
    });
    const gate = evaluatePolicyGate(cwd, [SSE], { conftest: noConftest });
    expect(gate?.cloudSource).toBe("plan");
    expect(gate?.verdict).toBe("fail");
  });

  it("does not judge a delete, which leaves no configuration behind", () => {
    const cwd = makeDir({ "plan.json": plan([change(["delete"], "AES256")]) });
    expect(evaluatePolicyGate(cwd, [SSE], { conftest: noConftest })?.verdict).toBe("pass");
  });
});

describe("evaluatePolicyGate — the repo's own Rego", () => {
  it("is not configured by a policies/ directory of IAM JSON", () => {
    const cwd = makeDir({ "policies/read-only.json": "{}", "main.tf": sse('"aws:kms"') });
    expect(evaluatePolicyGate(cwd, [], { conftest: noConftest })).toBeUndefined();
  });

  it("is unset when there are neither rules nor Rego", () => {
    expect(
      evaluatePolicyGate(makeDir({ "main.tf": "" }), [], { conftest: noConftest }),
    ).toBeUndefined();
  });

  it("is inconclusive without a plan JSON — the Rego targets one", () => {
    const cwd = makeDir({ "policy/s3.rego": "package main\n" });
    const gate = evaluatePolicyGate(cwd, [], { conftest: noConftest });
    expect(gate?.verdict).toBe("inconclusive");
    expect(gate?.repo).toEqual({ skipped: expect.stringContaining("no plan JSON") });
    expect(noConftest).not.toHaveBeenCalled();
  });

  it("fails on a conftest denial", () => {
    const cwd = makeDir({ "policy/s3.rego": "package main\n", "plan.json": "{}" });
    const conftest = vi.fn<typeof runConftest>(() => ({
      ok: true,
      result: {
        passed: false,
        failures: [{ msg: "bucket is public", file: "plan.json", level: "failure" }],
        warnings: [],
        tested: 1,
      },
    }));
    const gate = evaluatePolicyGate(cwd, [], { conftest });
    expect(gate?.verdict).toBe("fail");
    expect(gate?.violations[0]?.message).toBe("bucket is public");
  });

  it("is inconclusive when conftest cannot run", () => {
    const cwd = makeDir({ "policy/s3.rego": "package main\n", "plan.json": "{}" });
    const conftest = vi.fn<typeof runConftest>(() => ({
      ok: false,
      code: "conftest_not_installed",
      message: "conftest (OPA) is not installed",
    }));
    expect(evaluatePolicyGate(cwd, [], { conftest })?.verdict).toBe("inconclusive");
  });
});

describe("staticValues", () => {
  it("turns repeated nested blocks into a list", () => {
    const values = staticValues(
      "ingress {\n  from_port = 22\n}\ningress {\n  from_port = 443\n}\n",
    );
    expect(values.ingress).toEqual([{ from_port: 22 }, { from_port: 443 }]);
  });

  it("treats an explicit null as unset", () => {
    expect(staticValues("acl = null\n")).toEqual({});
  });
});
