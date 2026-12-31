import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PolicyRuleSpec } from "@arkwarden/policy-spec/spec";
import { afterEach, describe, expect, it } from "vitest";
import { evaluatePolicyGate } from "#app/mcp/terraform/policyGate";

const tempDirs: string[] = [];
function makeDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-policy-unknown-"));
  tempDirs.push(dir);
  // a plan is taken for the workflow's only when git can say that it is not committed
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const rule = (over: Partial<PolicyRuleSpec>): PolicyRuleSpec => ({
  id: "volume-key",
  title: "Volumes use the approved key",
  source_requirement: "Volumes are encrypted with the approved key.",
  resource_type: "aws_ebs_volume",
  attribute: "kms_key_id",
  operator: "equals",
  value: "approved",
  when_absent: "violation",
  severity: "high",
  theme: "encryption-at-rest",
  message: "use the approved key",
  ...over,
});

interface Resource {
  after?: unknown;
  unknown?: unknown;
  /** the resource's `expressions` in the plan's configuration; null leaves the resource out of it. */
  written?: Record<string, unknown> | null;
  module?: string;
  /** the module's `source` in the plan's configuration */
  from?: string;
  /** the configuration in the workspace, by file name */
  source?: Record<string, string>;
  /** the judged directory, when it is not the top of the workspace */
  cwd?: string;
  /** commit these paths of the workspace to git */
  tracked?: string[];
}

/** A plan of one `aws_ebs_volume.v`, with the fields `terraform show -json` gives. */
function gate(
  spec: PolicyRuleSpec,
  {
    after = {},
    unknown = {},
    written = {},
    module,
    from = "./m",
    source = {},
    cwd = ".",
    tracked = [],
  }: Resource,
) {
  const resources =
    written === null
      ? []
      : [{ mode: "managed", type: "aws_ebs_volume", name: "v", expressions: written }];
  const plan = {
    format_version: "1.2",
    planned_values: {},
    resource_changes: [
      {
        address: `${module ? `${module}.` : ""}aws_ebs_volume.v[0]`,
        ...(module ? { module_address: module } : {}),
        mode: "managed",
        type: "aws_ebs_volume",
        name: "v",
        change: { actions: ["create"], before: null, after, after_unknown: unknown },
      },
    ],
    configuration: {
      root_module: module
        ? { module_calls: { m: { source: from, module: { resources } } } }
        : { resources },
    },
  };
  const dir = makeDir({ ...source, [join(cwd, "plan.json")]: JSON.stringify(plan) });
  if (tracked.length > 0) execFileSync("git", ["add", "-f", ...tracked], { cwd: dir });
  const result = evaluatePolicyGate(join(dir, cwd), [spec]);
  expect(result?.cloudSource).toBe("plan");
  return result;
}
const ref = { references: ["aws_kms_key.k.arn", "aws_kms_key.k"] };

describe("evaluatePolicyGate — a planned value known only after apply", () => {
  it("is inconclusive, whichever answer the rule gives for an unset attribute", () => {
    for (const when_absent of ["violation", "compliant"] as const) {
      const result = gate(rule({ when_absent }), {
        unknown: { id: true, kms_key_id: true },
        written: { kms_key_id: ref },
      });
      expect(result?.verdict).toBe("inconclusive");
      expect(result?.violations).toEqual([]);
      expect(result?.inconclusive).toEqual([
        expect.objectContaining({
          resource: "aws_ebs_volume.v[0]",
          severity: "high",
          reason: expect.stringMatching(/`kms_key_id` is known only after apply/),
        }),
      ]);
    }
  });

  it("does not affect a rule on another attribute", () => {
    const result = gate(rule({}), { after: { kms_key_id: "approved" }, unknown: { id: true } });
    expect(result?.verdict).toBe("pass");
  });

  it("keeps the rule's answer for an attribute the configuration does not set", () => {
    // optional and computed: the provider picks a value, so the plan marks it unknown too
    const unset = { unknown: { kms_key_id: true } };
    expect(gate(rule({}), unset)?.verdict).toBe("fail");
    expect(gate(rule({ when_absent: "compliant" }), unset)?.verdict).toBe("pass");
  });

  it("reads an explicit null as not set, as the static path does", () => {
    const written = { kms_key_id: { constant_value: null } };
    expect(gate(rule({}), { unknown: { kms_key_id: true }, written })?.verdict).toBe("fail");
  });

  it("reads `{}`, which the plan gives for a call such as uuid(), as set", () => {
    const written = { kms_key_id: {} };
    expect(gate(rule({}), { unknown: { kms_key_id: true }, written })?.verdict).toBe(
      "inconclusive",
    );
  });

  it("finds the configuration of a resource in a module with a dotted key", () => {
    const inModule = (written: Record<string, unknown>) =>
      gate(rule({}), { unknown: { kms_key_id: true }, written, module: 'module.m["x.y"]' });
    expect(inModule({ kms_key_id: ref })?.verdict).toBe("inconclusive");
    expect(inModule({})?.verdict).toBe("fail");
  });

  it("keeps a violation when the plan carries no configuration for the resource", () => {
    const noConfig = { unknown: { kms_key_id: true }, written: null };
    expect(gate(rule({}), noConfig)?.verdict).toBe("fail");
    expect(gate(rule({ when_absent: "compliant" }), noConfig)?.verdict).toBe("inconclusive");
  });
});

describe("evaluatePolicyGate — a partly known value", () => {
  const list = rule({ attribute: "zones", operator: "in", value: ["a", "b"] });

  it("fails on what is known to be wrong, and is inconclusive when the rest is unknown", () => {
    const written = { zones: ref };
    const wrong = gate(list, {
      after: { zones: ["c", null] },
      unknown: { zones: [false, true] },
      written,
    });
    expect(wrong?.verdict).toBe("fail");
    const right = gate(list, {
      after: { zones: ["a", null] },
      unknown: { zones: [false, true] },
      written,
    });
    expect(right?.verdict).toBe("inconclusive");
  });

  it("judges nested blocks one by one", () => {
    const nested = rule({ attribute: "rule.key", value: "approved" });
    const blocks = (after: unknown[], unknown: unknown[], written: unknown[]) =>
      gate(nested, {
        after: { rule: after },
        unknown: { rule: unknown },
        written: { rule: written },
      })?.verdict;
    expect(
      blocks([{ key: "approved" }, {}], [{}, { key: true }], [{ key: {} }, { key: ref }]),
    ).toBe("inconclusive");
    expect(blocks([{ key: "other" }, {}], [{}, { key: true }], [{ key: {} }, { key: ref }])).toBe(
      "fail",
    );
    // the second block does not set it, whatever the first turns out to be
    expect(blocks([{}, {}], [{ key: true }, {}], [{ key: ref }, {}])).toBe("fail");
  });

  it("does not take a dynamic block, which the plan's configuration omits, for one that is unset", () => {
    const nested = rule({ attribute: "rule.key", when_absent: "compliant" });
    const planned = { after: { rule: [{}] }, unknown: { rule: [{ key: true }] } };
    expect(gate(nested, { ...planned, written: {} })?.verdict).toBe("inconclusive");
    const beside = { after: { rule: [{}, {}] }, unknown: { rule: [{}, { key: true }] } };
    expect(gate(nested, { ...beside, written: { rule: [{}] } })?.verdict).toBe("inconclusive");
    expect(gate(nested, { unknown: { rule: true }, written: {} })?.verdict).toBe("inconclusive");
  });

  /** the volume in the workspace, with `body` */
  const tf = (body: string) => ({
    "main.tf": `resource "aws_ebs_volume" "v" {\n${body}\n}\n`,
  });

  it("reads the dynamic blocks from the configuration in the workspace", () => {
    const nested = rule({ attribute: "rule.key", when_absent: "compliant" });
    const whole = { unknown: { rule: true }, written: {} };
    const dynamic = 'dynamic "rule" {\n    for_each = var.r\n    content {}\n  }';
    const verdict = (source: Record<string, string>) => gate(nested, { ...whole, source })?.verdict;
    // the provider fills the block in: nothing in the source writes it
    expect(verdict(tf("  size = 1"))).toBe("pass");
    expect(verdict(tf(`  ${dynamic}`))).toBe("inconclusive");
    expect(verdict(tf(`  ${dynamic.replace("rule", "rul\\u0065")}`))).toBe("inconclusive");
    const json = (body: unknown) => ({
      "main.tf.json": JSON.stringify({ resource: { aws_ebs_volume: { v: body } } }),
    });
    expect(verdict(json({ size: 1 }))).toBe("pass");
    expect(verdict(json({ dynamic: { rule: { for_each: [] } } }))).toBe("inconclusive");
    // not declared in the workspace, or not readable: a dynamic block cannot be ruled out
    expect(verdict({ "other.tf": 'resource "aws_kms_key" "k" {}\n' })).toBe("inconclusive");
    expect(verdict({ ...tf("  size = 1"), "bad.tf.json": "{" })).toBe("inconclusive");
    expect(
      gate(nested, {
        ...whole,
        source: tf("  size = 1"),
        module: "module.m",
        from: "registry/m/aws",
      })?.verdict,
    ).toBe("inconclusive");
  });

  it("reads the source of a module outside the judged directory", () => {
    const outside = (body: string) => ({
      unknown: { rule: true },
      module: "module.m",
      from: "../../modules/m",
      cwd: "envs/prod",
      source: {
        // the judged directory has a volume of the same name, with no block
        "envs/prod/main.tf":
          'resource "aws_ebs_volume" "v" {\n  size = 1\n}\nmodule "m" {\n  source = "../../modules/m"\n}\n',
        "modules/m/main.tf": `resource "aws_ebs_volume" "v" {\n${body}\n}\n`,
      },
    });
    const dynamic = '  dynamic "rule" {\n    for_each = var.r\n    content {}\n  }';
    const verdict = (body: string, when_absent: "violation" | "compliant") =>
      gate(rule({ attribute: "rule.key", when_absent }), outside(body))?.verdict;
    expect(verdict(dynamic, "compliant")).toBe("inconclusive");
    expect(verdict("  size = 1", "violation")).toBe("fail");
    expect(verdict("  size = 1", "compliant")).toBe("pass");
  });

  it("reads the source init downloaded, unless the repository holds a .terraform of its own", () => {
    const planned = {
      unknown: { rule: true },
      module: "module.m",
      from: "registry/m/aws",
      source: {
        "main.tf": 'module "m" {\n  source = "registry/m/aws"\n}\n',
        ".terraform/modules/modules.json": JSON.stringify({
          Modules: [
            { Key: "", Source: "", Dir: "." },
            {
              Key: "m",
              Source: "registry.terraform.io/registry/m/aws",
              Dir: ".terraform/modules/m",
            },
          ],
        }),
        ".terraform/modules/m/main.tf": 'resource "aws_ebs_volume" "v" {\n  size = 1\n}\n',
      },
    };
    const spec = rule({ attribute: "rule.key" });
    expect(gate(spec, planned)?.verdict).toBe("fail");
    expect(gate(spec, { ...planned, tracked: [".terraform/modules/m"] })?.verdict).toBe(
      "inconclusive",
    );
  });

  it("does not pair the blocks of a set by their position", () => {
    const spec = rule({
      attribute: "rule.key",
      operator: "not_equals",
      value: "bad",
      when_absent: "compliant",
    });
    const named = (name: string) => ({ name: { references: [name] } });
    const planned = {
      after: { rule: [{ name: "alpha" }, { name: "beta", key: "" }] },
      unknown: { rule: [{ key: true }, {}] },
      source: tf("  size = 1"),
    };
    // the first planned block is the second in the configuration, and that one writes the key
    const written = { rule: [named("var.b"), { ...named("var.a"), key: ref }] };
    expect(gate(spec, { ...planned, written })?.verdict).toBe("inconclusive");
  });

  it("does not let another directory stand in for one it did not see", () => {
    const planned = { unknown: { rule: true }, written: {} };
    const spec = rule({ attribute: "rule.key", when_absent: "compliant" });
    const like = tf("  size = 1")["main.tf"];
    const deep = "a/b/c/d/e/f/g/h/i/j/main.tf";
    expect(gate(spec, { ...planned, source: { "a/main.tf": like } })?.verdict).toBe("pass");
    const source = { "a/main.tf": like, [deep]: like };
    expect(gate(spec, { ...planned, source })?.verdict).toBe("inconclusive");

    const unread = { "a/main.tf": like, "b/main.tf": like, "b/x.tf.json": "{" };
    expect(gate(spec, { ...planned, source: unread })?.verdict).toBe("inconclusive");
    // Terraform does not load a file with such a name
    const ignored = { "a/main.tf": like, "a/.x.tf.json": "{" };
    expect(gate(spec, { ...planned, source: ignored })?.verdict).toBe("pass");
  });

  it("does not take a block for unset when the source that could generate it is not there", () => {
    const planned = { unknown: { rule: true }, written: {} };
    const about = (operator: "present" | "absent", when_absent: "violation" | "compliant") => {
      const { value: _none, ...spec } = rule({ attribute: "rule", operator, when_absent });
      return gate(spec as PolicyRuleSpec, planned)?.verdict;
    };
    expect(about("absent", "compliant")).toBe("inconclusive");
    expect(about("present", "violation")).toBe("fail");
    // a value is compared, so it is an argument, and the provider fills it in
    expect(
      gate(rule({ when_absent: "compliant" }), { unknown: { kms_key_id: true } })?.verdict,
    ).toBe("pass");
  });

  it("sees a dynamic block behind a byte order mark", () => {
    const planned = { unknown: { rule: true }, written: {} };
    const spec = rule({ attribute: "rule.key", when_absent: "compliant" });
    const dynamic =
      '\uFEFFresource "aws_ebs_volume" "v" {\n  dynamic "rule" {\n    for_each = [1]\n    content {}\n  }\n}\n';
    const source = { ...tf("  size = 1"), "main_override.tf": dynamic };
    expect(gate(spec, { ...planned, source })?.verdict).toBe("inconclusive");
  });

  it("judges a rule on the block itself", () => {
    const { value: _none, ...absent } = rule({ attribute: "rule", when_absent: "compliant" });
    const spec = { ...absent, operator: "absent" } as PolicyRuleSpec;
    const planned = { unknown: { rule: true }, written: {} };
    const dynamic = '  dynamic "rule" {\n    for_each = var.r\n    content {}\n  }';
    expect(gate(spec, { ...planned, source: tf(dynamic) })?.verdict).toBe("inconclusive");
    expect(gate(spec, { ...planned, source: tf("  size = 1") })?.verdict).toBe("pass");
  });

  it("does not trust equal block counts when identical blocks were planned as one", () => {
    const nested = rule({ attribute: "rule.key", when_absent: "compliant" });
    const planned = {
      after: { rule: [{ key: "" }, {}] },
      unknown: { rule: [{}, { key: true }] },
      written: { rule: [{}, {}] },
    };
    const dynamic =
      '  rule {}\n  rule {}\n  dynamic "rule" {\n    for_each = [1]\n    content {}\n  }';
    const spec = { ...nested, operator: "not_equals", value: "bad" } as PolicyRuleSpec;
    expect(gate(spec, { ...planned, source: tf(dynamic) })?.verdict).toBe("inconclusive");
  });

  it("applies the unset answer to the one block that leaves the argument out", () => {
    const { after, unknown } = {
      after: { rule: [{ name: "a", key: "approved" }, { name: "b" }] },
      unknown: { rule: [{}, { key: true }] },
    };
    const name = (v: string) => ({ name: { constant_value: v } });
    const blocks = [{ ...name("a"), key: { constant_value: "approved" } }, name("b")];
    for (const written of [{ rule: blocks }, { rule: [...blocks].reverse() }]) {
      const verdict = (when_absent: "violation" | "compliant") =>
        gate(rule({ attribute: "rule.key", when_absent }), {
          after,
          unknown,
          written,
          source: tf("  size = 1"),
        })?.verdict;
      expect(verdict("violation")).toBe("fail");
      expect(verdict("compliant")).toBe("pass");
    }
  });

  it("is inconclusive when two blocks cannot be told apart and only one writes the argument", () => {
    const zones = (v: string[]) => ({ zones: { constant_value: v } });
    const verdict = gate(rule({ attribute: "rule.key", when_absent: "compliant" }), {
      after: { rule: [{ zones: ["a", "b"] }, { zones: ["c"] }, { zones: ["a", "b"] }] },
      unknown: { rule: [{ key: true }, {}, { key: true }] },
      written: {
        rule: [
          { ...zones(["b", "a"]), key: ref },
          { ...zones(["b", "a"]) },
          { ...zones(["c"]), key: { constant_value: "approved" } },
        ],
      },
      source: tf("  size = 1"),
    })?.verdict;
    expect(verdict).toBe("inconclusive");
  });

  it("reads a map with one unknown entry as set", () => {
    const tags = rule({ attribute: "tags", operator: "non_empty" });
    const { value: _none, ...nonEmpty } = tags;
    const planned = {
      after: { tags: {} },
      unknown: { tags: { Name: true } },
      written: { tags: ref },
    };
    expect(gate(nonEmpty as PolicyRuleSpec, planned)?.verdict).toBe("pass");
    expect(gate(rule({ attribute: "tags.Name" }), planned)?.verdict).toBe("inconclusive");
  });
});

describe("evaluatePolicyGate — a resource whose labels are written with an escape", () => {
  const spec = rule({ attribute: "encrypted", operator: "is_true" });
  const { value: _none, ...encrypted } = spec;
  const judge = (text: string) =>
    evaluatePolicyGate(makeDir({ "main.tf": text }), [encrypted as PolicyRuleSpec]);

  it("is inconclusive without a plan: Terraform reads it as a type the rule covers", () => {
    const plain = judge('resource "aws_ebs_volume" "v" {\n  encrypted = false\n}\n');
    expect(plain?.verdict).toBe("fail");
    const escaped = judge('resource "aws_ebs_volum\\u0065" "v" {\n  encrypted = false\n}\n');
    expect(escaped?.verdict).toBe("inconclusive");
    expect(escaped?.inconclusive).toEqual([
      expect.objectContaining({
        file: "main.tf",
        line: 1,
        reason: expect.stringMatching(/written with an escape/),
      }),
    ]);
  });

  it("judges the first block of a file that starts with a byte order mark", () => {
    const text = '\uFEFFresource "aws_ebs_volume" "v" {\n  encrypted = false\n}\n';
    expect(judge(text)?.verdict).toBe("fail");
  });

  it("is inconclusive for a dynamic block whose label is", () => {
    const nested = rule({ attribute: "rule.key", when_absent: "compliant" });
    const text =
      'resource "aws_ebs_volume" "v" {\n  dynamic "rul\\u0065" {\n    for_each = [1]\n    content {\n      key = "other"\n    }\n  }\n}\n';
    const result = evaluatePolicyGate(makeDir({ "main.tf": text }), [nested]);
    expect(result?.verdict).toBe("inconclusive");
  });
});
