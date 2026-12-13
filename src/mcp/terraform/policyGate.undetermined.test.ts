import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PolicyRuleSpec } from "@arkwarden/policy-spec/spec";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { runConftest } from "#app/mcp/policy";
import { evaluatePolicyGate } from "#app/mcp/terraform/policyGate";

// Whether a pattern runs out of time depends on the machine, so a marker value stands
// in for one: any value holding it gets the package's own too-slow verdict. Every
// other value, including one too long to test, is judged by the real package.
const TOO_SLOW = "__too_slow_marker__";
vi.mock("@arkwarden/policy-spec/spec", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@arkwarden/policy-spec/spec")>();
  return {
    ...actual,
    evaluateSpec: (spec: PolicyRuleSpec, values: unknown) =>
      JSON.stringify(values ?? null).includes("__too_slow_marker__")
        ? {
            violates: true,
            reason: actual.UNDETERMINED_MESSAGES.too_slow,
            undetermined: "too_slow",
          }
        : actual.evaluateSpec(spec, values),
  };
});

const tempDirs: string[] = [];

function makeDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-policy-undetermined-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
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

const noConftest = vi.fn<typeof runConftest>(() => {
  throw new Error("conftest should not run");
});

const NAMING: PolicyRuleSpec = {
  id: "bucket-naming",
  title: "Bucket names are lower-case",
  source_requirement: "Bucket names use lower-case letters, digits and hyphens.",
  resource_type: "aws_s3_bucket",
  attribute: "bucket",
  operator: "matches",
  value: "^[a-z0-9_-]+$",
  when_absent: "compliant",
  severity: "medium",
  theme: "resource-governance",
  message: "bucket name must be lower-case",
  example_compliant: "my-bucket",
  example_violating: "My-Bucket",
};
// longer than the package's MAX_MATCH_SUBJECT, so the pattern is never run on it
const TOO_LONG = "a".repeat(5000);
const bucket = (name: string, label = "b") =>
  `resource "aws_s3_bucket" "${label}" {\n  bucket = "${name}"\n}\n`;
const plan = (changes: unknown[]) =>
  JSON.stringify({ format_version: "1.2", planned_values: {}, resource_changes: changes });
const create = (after: unknown, address = "aws_s3_bucket.b") => ({
  address,
  type: "aws_s3_bucket",
  change: { actions: ["create"], after },
});

const SLOW_REASON = /^could not be checked \(pattern too slow\), counted as violating: /;
const LONG_REASON = /^could not be checked \(value too long\), counted as violating: /;

describe("evaluatePolicyGate — a value the rule could not check still fails the gate", () => {
  it("a pattern that ran out of time, from configuration, with the rule's severity and message", () => {
    const cwd = makeDir({ "main.tf": bucket(TOO_SLOW) });
    const gate = evaluatePolicyGate(cwd, [NAMING], { conftest: noConftest });
    expect(gate?.verdict).toBe("fail");
    expect(gate?.inconclusive).toEqual([]);
    expect(gate?.violations).toEqual([
      expect.objectContaining({
        rule_id: expect.stringContaining("bucket-naming"),
        severity: "medium",
        message: "bucket name must be lower-case",
        resource: "aws_s3_bucket.b",
        file: "main.tf",
        line: 1,
        reason: expect.stringMatching(SLOW_REASON),
      }),
    ]);
  });

  it("a pattern that ran out of time, from a workflow plan", () => {
    const cwd = makeDir({ "plan.json": plan([create({ bucket: TOO_SLOW })]) });
    const gate = evaluatePolicyGate(cwd, [NAMING], { conftest: noConftest });
    expect(gate?.cloudSource).toBe("plan");
    expect(gate?.verdict).toBe("fail");
    expect(gate?.inconclusive).toEqual([]);
    expect(gate?.violations).toEqual([
      expect.objectContaining({
        resource: "aws_s3_bucket.b",
        reason: expect.stringMatching(SLOW_REASON),
      }),
    ]);
  });

  it("a value padded past what can be tested, from configuration", () => {
    const cwd = makeDir({ "main.tf": bucket(TOO_LONG) });
    const gate = evaluatePolicyGate(cwd, [NAMING], { conftest: noConftest });
    expect(gate?.verdict).toBe("fail");
    expect(gate?.inconclusive).toEqual([]);
    expect(gate?.violations).toEqual([
      expect.objectContaining({
        resource: "aws_s3_bucket.b",
        reason: expect.stringMatching(LONG_REASON),
      }),
    ]);
  });

  it("a value padded past what can be tested, from a workflow plan", () => {
    const cwd = makeDir({ "plan.json": plan([create({ bucket: TOO_LONG })]) });
    const gate = evaluatePolicyGate(cwd, [NAMING], { conftest: noConftest });
    expect(gate?.verdict).toBe("fail");
    expect(gate?.inconclusive).toEqual([]);
    expect(gate?.violations).toEqual([
      expect.objectContaining({
        resource: "aws_s3_bucket.b",
        reason: expect.stringMatching(LONG_REASON),
      }),
    ]);
  });

  it("while a real violation beside it keeps its own reason", () => {
    const cwd = makeDir({ "main.tf": bucket(TOO_SLOW) + bucket("Bad.Name", "c") });
    const gate = evaluatePolicyGate(cwd, [NAMING], { conftest: noConftest });
    expect(gate?.verdict).toBe("fail");
    expect(gate?.inconclusive).toEqual([]);
    const reasons = Object.fromEntries(gate?.violations.map((v) => [v.resource, v.reason]) ?? []);
    expect(reasons["aws_s3_bucket.b"]).toMatch(SLOW_REASON);
    expect(reasons["aws_s3_bucket.c"]).toBeDefined();
    expect(reasons["aws_s3_bucket.c"]).not.toMatch(/could not be checked/);
  });
});
