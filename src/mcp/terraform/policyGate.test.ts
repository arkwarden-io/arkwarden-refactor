import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PolicyRuleSpec } from "@arkwarden/policy-spec/spec";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalToolContext } from "#app/mcp/localContext";
import type { runConftest } from "#app/mcp/policy";
import { emitPolicyHcl, emitRego } from "#app/mcp/terraform/policyAuthor";
import { capturePolicyGate, evaluatePolicyGate, staticValues } from "#app/mcp/terraform/policyGate";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { parseToolSelection } from "#app/scan/index";
import type { ToolState } from "#app/toolState";

const tempDirs: string[] = [];

/** A git work tree (nothing committed) holding `files` — the gate asks git
 *  whether a plan JSON is committed, and refuses one it cannot vouch for. */
function makeDir(files: Record<string, string> = {}, opts: { git?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-policy-gate-"));
  tempDirs.push(dir);
  if (opts.git !== false) execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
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

const EMPTY_PLAN = JSON.stringify({ format_version: "1.2", planned_values: {} });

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
    return JSON.stringify({ format_version: "1.2", planned_values: {}, resource_changes: changes });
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
    const cwd = makeDir({ "policy/s3.rego": "package main\n", "plan.json": EMPTY_PLAN });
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
    const cwd = makeDir({ "policy/s3.rego": "package main\n", "plan.json": EMPTY_PLAN });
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

describe("evaluatePolicyGate — a block written with unquoted labels", () => {
  // valid HCL, and judged like any other: it used to be invisible to the block
  // reader, so the gate could only call it inconclusive
  const unquoted = (algorithm: string) =>
    sse(algorithm).replace(
      'resource "aws_s3_bucket_server_side_encryption_configuration" "b"',
      "resource aws_s3_bucket_server_side_encryption_configuration b",
    );

  it("is read, and judged on what it says", () => {
    expect(evaluatePolicyGate(makeDir({ "main.tf": unquoted('"aws:kms"') }), [SSE])?.verdict).toBe(
      "pass",
    );
    expect(
      evaluatePolicyGate(makeDir({ "main.tf": unquoted('"AES256"') }), [SSE])?.verdict,
    ).not.toBe("pass");
  });
});

describe("evaluatePolicyGate — what configuration alone cannot show is inconclusive, never a pass", () => {
  it("a registry module, whose resources the walker never sees", () => {
    const tf = 'module "b" {\n  source = "terraform-aws-modules/s3-bucket/aws"\n}\n';
    expect(evaluatePolicyGate(makeDir({ "main.tf": tf }), [SSE])?.verdict).toBe("inconclusive");
  });

  it("but not a local module, whose resources are judged where they live", () => {
    const cwd = makeDir({
      "main.tf": 'module "b" {\n  source = "./mod"\n}\n',
      "mod/main.tf": sse('"aws:kms"'),
    });
    expect(evaluatePolicyGate(cwd, [SSE])?.verdict).toBe("pass");
  });

  it("JSON-syntax configuration", () => {
    const cwd = makeDir({ "main.tf": sse('"aws:kms"'), "extra.tf.json": "{}" });
    expect(evaluatePolicyGate(cwd, [SSE])?.verdict).toBe("inconclusive");
  });

  it("a file walk cut short by its depth limit", () => {
    const deep = `${Array.from({ length: 10 }, (_, i) => `d${i}`).join("/")}/main.tf`;
    const cwd = makeDir({ "main.tf": sse('"aws:kms"'), [deep]: sse('"AES256"') });
    expect(evaluatePolicyGate(cwd, [SSE])?.verdict).toBe("inconclusive");
  });

  it("an attribute behind a block comment", () => {
    const tf = sse('"AES256"').replace("sse_algorithm =", "/* legacy */ sse_algorithm =");
    expect(evaluatePolicyGate(makeDir({ "main.tf": tf }), [SSE])?.verdict).toBe("inconclusive");
  });

  it("but a `/*` inside a string is an ARN glob, not a comment — still judged", () => {
    const tf = sse('"AES256"').replace(
      "bucket = aws_s3_bucket.b.id",
      'bucket = "arn:aws:s3:::logs/*" # glob, not a comment',
    );
    expect(evaluatePolicyGate(makeDir({ "main.tf": tf }), [SSE])?.verdict).toBe("fail");
  });

  it("reads map keys that follow a comment line — a dropped key is a false pass", () => {
    const exposure: PolicyRuleSpec = {
      ...OWNER_TAG,
      id: "bucket-not-public",
      attribute: "tags.exposure",
      operator: "not_in",
      value: ["public"],
      when_absent: "compliant",
    };
    const tf =
      'resource "aws_s3_bucket" "b" {\n  tags = {\n    # who can reach it\n    exposure = "public" # yes, really\n  }\n}\n';
    expect(evaluatePolicyGate(makeDir({ "main.tf": tf }), [exposure])?.verdict).toBe("fail");
  });

  it("the org's rules, when the Cloud did not answer", () => {
    const gate = evaluatePolicyGate(makeDir({ "main.tf": sse('"aws:kms"') }), null);
    expect(gate?.verdict).toBe("inconclusive");
  });

  it("an approved rule with no when_absent, which would otherwise read as compliant", () => {
    const { when_absent: _omit, ...partial } = SSE;
    const gate = evaluatePolicyGate(makeDir({ "main.tf": sse('"aws:kms"') }), [partial]);
    expect(gate?.verdict).toBe("inconclusive");
  });
});

describe("evaluatePolicyGate — only a real workflow plan is judged as one", () => {
  it("ignores a JSON document that is not a plan (e.g. a state)", () => {
    const cwd = makeDir({ "main.tf": sse('"AES256"'), "plan.json": '{"values":{}}' });
    const gate = evaluatePolicyGate(cwd, [SSE]);
    expect(gate?.cloudSource).toBe("static");
    expect(gate?.verdict).toBe("fail");
  });

  it("refuses a plan git cannot vouch for, outside a work tree", () => {
    const cwd = makeDir({ "main.tf": sse('"AES256"'), "plan.json": EMPTY_PLAN }, { git: false });
    const gate = evaluatePolicyGate(cwd, [SSE]);
    expect(gate?.cloudSource).toBe("static");
    expect(gate?.notes.join(" ")).toContain("git could not say");
  });
});

describe("evaluatePolicyGate — conftest", () => {
  it("evaluates every namespace, and is inconclusive when nothing was evaluated", () => {
    const cwd = makeDir({ "policy/s3.rego": "package other\n", "plan.json": EMPTY_PLAN });
    const conftest = vi.fn<typeof runConftest>(() => ({
      ok: true,
      result: { passed: true, failures: [], warnings: [], tested: 0 },
    }));
    expect(evaluatePolicyGate(cwd, [], { conftest })?.verdict).toBe("inconclusive");
    expect(conftest.mock.calls[0]?.[3]).toEqual(["--all-namespaces"]);
  });

  const passing = () =>
    vi.fn<typeof runConftest>(() => ({
      ok: true,
      result: { passed: true, failures: [], warnings: [], tested: 1 },
    }));

  it.each([
    ['namespace = ["main"]\n'],
    ['namespace = "main.*"\n'],
    ["﻿# scope\r\nall-namespaces = false\r\n"],
    ['"namespace" = ["main"]\n'],
  ])("lets a conftest.toml that picks its namespaces decide: %j", (toml) => {
    const cwd = makeDir({
      "policy/s3.rego": "package main\n",
      "conftest.toml": toml,
      "plan.json": EMPTY_PLAN,
    });
    const conftest = passing();
    const gate = evaluatePolicyGate(cwd, [], { conftest });
    expect(conftest.mock.calls[0]?.[3]).toEqual([]);
    expect(gate?.notes.join(" ")).toContain("packages outside them are not judged");
  });

  it.each([
    ['policy = "policy"\n'],
    ['# namespace = ["main"]\n'],
    ['policy = "policy"\n[extra]\nnamespace = ["main"]\n'],
    ['namespaces = ["main"]\n'],
  ])("still evaluates every namespace when conftest.toml does not pick them: %j", (toml) => {
    const cwd = makeDir({
      "policy/s3.rego": "package main\n",
      "conftest.toml": toml,
      "plan.json": EMPTY_PLAN,
    });
    const conftest = passing();
    const gate = evaluatePolicyGate(cwd, [], { conftest });
    expect(conftest.mock.calls[0]?.[3]).toEqual(["--all-namespaces"]);
    expect(gate?.notes.join(" ")).not.toContain("packages outside them");
  });
});

describe("evaluatePolicyGate — a local module the configuration walk never reads", () => {
  it("is inconclusive when the module sits in a directory the walk skips", () => {
    const cwd = makeDir({
      "main.tf": 'module "b" {\n  source = "./.cache/b"\n}\n',
      ".cache/b/main.tf": sse('"AES256"'),
    });
    const gate = evaluatePolicyGate(cwd, [SSE]);
    expect(gate?.verdict).toBe("inconclusive");
    expect(gate?.inconclusive).toEqual([
      expect.objectContaining({ resource: "module.b", reason: expect.stringContaining("skips") }),
    ]);
  });

  it("is inconclusive when the module lies outside the working directory", () => {
    const root = makeDir({
      "infra/prod/main.tf": 'module "b" {\n  source = "../../modules/b"\n}\n',
      "modules/b/main.tf": sse('"AES256"'),
    });
    const gate = evaluatePolicyGate(join(root, "infra/prod"), [SSE]);
    expect(gate?.verdict).toBe("inconclusive");
    expect(gate?.inconclusive).toEqual([
      expect.objectContaining({ resource: "module.b", reason: expect.stringContaining("outside") }),
    ]);
  });

  it("resolves the source against the calling file, not the working directory", () => {
    const cwd = makeDir({
      "env/main.tf": 'module "b" {\n  source = "../mod"\n}\n',
      "mod/main.tf": sse('"aws:kms"'),
    });
    expect(evaluatePolicyGate(cwd, [SSE])?.verdict).toBe("pass");
  });
});

describe("evaluatePolicyGate — the Rego the Cloud's policy PR committed for an approved rule", () => {
  const violatingPlan = JSON.stringify({
    format_version: "1.2",
    planned_values: {},
    resource_changes: [
      {
        address: "aws_s3_bucket_server_side_encryption_configuration.b",
        type: "aws_s3_bucket_server_side_encryption_configuration",
        change: {
          actions: ["create"],
          after: {
            rule: [{ apply_server_side_encryption_by_default: [{ sse_algorithm: "AES256" }] }],
          },
        },
      },
    ],
  });

  /** conftest over the files it is handed: each emitted rule it can see denies
   *  once, as the real Rego would against the violating plan. */
  function conftestSeeing() {
    const seen: string[][] = [];
    const conftest = vi.fn<typeof runConftest>((_cwd, policyDir) => {
      const files = readdirSync(policyDir, { recursive: true, encoding: "utf-8" })
        .map((f) => f.replace(/\\/g, "/"))
        .filter((f) => f.endsWith(".rego"))
        .sort();
      seen.push(files);
      const failures = files
        .filter((f) => f.endsWith("s3-sse-kms.rego"))
        .map(() => ({
          msg: "[policy:s3-sse-kms] denied",
          file: "plan.json",
          level: "failure" as const,
        }));
      return {
        ok: true,
        result: { passed: failures.length === 0, failures, warnings: [], tested: files.length },
      };
    });
    return { conftest, seen };
  }

  it("counts a violation once when a plan is present — the rule is judged from its Cloud spec", () => {
    const cwd = makeDir({
      "policy/s3-sse-kms.rego": emitRego(SSE),
      "policy/s3-sse-kms.policy.hcl": emitPolicyHcl(SSE),
      "plan.json": violatingPlan,
    });
    const { conftest } = conftestSeeing();
    const gate = evaluatePolicyGate(cwd, [SSE], { conftest });
    expect(gate?.verdict).toBe("fail");
    expect(gate?.violations.map((v) => v.rule_id)).toEqual(["policy:s3-sse-kms"]);
    // nothing of the repo's own is left to run
    expect(conftest).not.toHaveBeenCalled();
    expect(gate?.repo).toBeUndefined();
  });

  it("is not inconclusive without a plan merely because the emitted Rego is committed", () => {
    const cwd = makeDir({ "main.tf": sse('"aws:kms"'), "policy/s3-sse-kms.rego": emitRego(SSE) });
    const gate = evaluatePolicyGate(cwd, [SSE], { conftest: noConftest });
    expect(gate?.verdict).toBe("pass");
    expect(gate?.repo).toBeUndefined();
  });

  it("still evaluates the repo's own Rego beside it, without the emitted file", () => {
    const cwd = makeDir({
      "policy/s3-sse-kms.rego": emitRego(SSE),
      "policy/own/tags.rego": "package main\n",
      "plan.json": violatingPlan,
    });
    const { conftest, seen } = conftestSeeing();
    const gate = evaluatePolicyGate(cwd, [SSE], { conftest, tmpdir: cwd });
    expect(seen).toEqual([["own/tags.rego"]]);
    expect(gate?.violations).toHaveLength(1);
    expect(gate?.repo).toEqual({ passed: true, failures: 0 });
    // the working tree itself is untouched
    expect(readdirSync(join(cwd, "policy"))).toContain("s3-sse-kms.rego");
  });

  it("evaluates an emitted file whose rule this run does not judge — it is ordinary repo policy", () => {
    const cwd = makeDir({
      "policy/bucket-owner-tag.rego": emitRego(OWNER_TAG),
      "policy/s3-sse-kms.rego": emitRego(SSE),
      "plan.json": EMPTY_PLAN,
    });
    const { conftest, seen } = conftestSeeing();
    evaluatePolicyGate(cwd, [SSE], { conftest, tmpdir: cwd });
    expect(seen).toEqual([["bucket-owner-tag.rego"]]);
    // and without a plan, that file alone still makes the repo Rego inconclusive
    const noPlan = makeDir({ "policy/bucket-owner-tag.rego": emitRego(OWNER_TAG) });
    const gate = evaluatePolicyGate(noPlan, [SSE], { conftest: noConftest });
    expect(gate?.verdict).toBe("inconclusive");
    expect(gate?.repo).toEqual({ skipped: expect.stringContaining("no plan JSON") });
  });

  it("matches on the rule id in the header, not on the file name alone", () => {
    const cwd = makeDir({
      "policy/s3-sse-kms.rego": "package main\n# the repo's own file, which shares a rule's name\n",
      "plan.json": EMPTY_PLAN,
    });
    const { conftest, seen } = conftestSeeing();
    evaluatePolicyGate(cwd, [SSE], { conftest });
    expect(seen).toEqual([["s3-sse-kms.rego"]]);
  });

  it.each([
    ["did not answer", null],
    ["delivered no rules", []],
  ])("skips nothing when the Cloud %s", (_label, rules) => {
    const cwd = makeDir({ "policy/s3-sse-kms.rego": emitRego(SSE), "plan.json": violatingPlan });
    const { conftest, seen } = conftestSeeing();
    const gate = evaluatePolicyGate(cwd, rules, { conftest });
    expect(seen).toEqual([["s3-sse-kms.rego"]]);
    expect(gate?.verdict).toBe("fail");
  });
});

describe("evaluatePolicyGate: conftest switched off in tools_enabled", () => {
  const off = "disabled via tools_enabled";

  it("is inconclusive with the reason, never a pass, and never runs conftest", () => {
    const cwd = makeDir({ "policy/a.rego": "package main", "plan.json": EMPTY_PLAN });
    const gate = evaluatePolicyGate(cwd, [], { conftest: noConftest, conftestOff: off });
    expect(gate?.verdict).toBe("inconclusive");
    expect(gate?.repo).toEqual({ skipped: `conftest not run: ${off}` });
  });

  it("changes nothing for a repo with no Rego of its own", () => {
    const cwd = makeDir({ "main.tf": "" });
    expect(evaluatePolicyGate(cwd, [], { conftest: noConftest, conftestOff: off })).toBeUndefined();
  });

  it("reaches the gate the run records", () => {
    const ctx = {
      payload: {
        cwd: makeDir({ "policy/a.rego": "package main", "plan.json": EMPTY_PLAN }),
        toolsEnabled: parseToolSelection("-conftest"),
      },
      toolState: {},
      tmpdir: makeDir(),
    } as unknown as LocalToolContext;
    capturePolicyGate(ctx);
    const gate = scanSessionOf(ctx.toolState as ToolState).policyGate;
    expect(gate?.verdict).toBe("inconclusive");
    expect(gate?.repo).toEqual({ skipped: `conftest not run: ${off}` });
  });
});

describe("capturePolicyGate — an evaluation that crashed", () => {
  it("records an inconclusive policy gate instead of leaving it unset, and does not throw", () => {
    const ctx = {
      payload: { cwd: makeDir() },
      toolState: {},
      tmpdir: makeDir(),
    } as unknown as LocalToolContext;
    const session = scanSessionOf(ctx.toolState as ToolState);
    Object.defineProperty(session, "policyRules", {
      get() {
        throw new Error("rules blob unreadable");
      },
    });
    Object.assign(ctx.payload, { pullRequest: { headSha: "c".repeat(40) } });
    expect(() => capturePolicyGate(ctx)).not.toThrow();
    expect(session.policyGate?.headSha).toBe("c".repeat(40));
    expect(session.policyGate?.verdict).toBe("inconclusive");
    expect(session.policyGate?.violations).toEqual([]);
    expect(session.policyGate?.inconclusive[0]?.reason).toContain("rules blob unreadable");
  });
});

describe("evaluatePolicyGate — an approved rule whose own example cannot be checked", () => {
  it("says so, rather than that the rule could not be read", () => {
    const cwd = makeDir({ "main.tf": 'resource "aws_s3_bucket" "b" {\n  bucket = "ok"\n}\n' });
    const naming: PolicyRuleSpec = {
      ...OWNER_TAG,
      id: "bucket-naming",
      attribute: "bucket",
      operator: "matches",
      value: "^[a-z0-9-]+$",
      when_absent: "compliant",
      example_compliant: "my-bucket",
      example_violating: "X".repeat(5000),
    };
    const gate = evaluatePolicyGate(cwd, [naming], { conftest: noConftest });
    expect(gate?.verdict).toBe("inconclusive");
    expect(gate?.inconclusive[0]?.message).toBe(
      "approved Cloud rule's example is too long to check",
    );
  });
});
