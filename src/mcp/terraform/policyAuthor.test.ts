import { THEME_TO_NIST } from "@arkwarden/crosswalk/mapping";
import {
  authoredRuleId,
  buildFixtures,
  evaluateSpec,
  nestValue,
  POLICY_OPERATORS,
  type PolicyOperator,
  type PolicyRuleSpec,
  resolvePath,
  selfTestSpec,
  validateSpec,
  valueSatisfies,
} from "@arkwarden/policy-spec/spec";
import { describe, expect, it } from "vitest";
import {
  emitPlanFixture,
  emitPolicyHcl,
  emitPolicyTestHcl,
  emitRego,
  policyHclFidelity,
} from "#app/mcp/terraform/policyAuthor";
import { PolicyAuthorTool } from "#app/mcp/terraform/tools/authorPolicy";

/** Overrides for the baseline spec. `value: undefined` REMOVES the operand
 *  rather than setting it — the shape a no-operand operator needs, and one
 *  `exactOptionalPropertyTypes` will not let a plain `Partial` express. */
type SpecOverrides = Partial<Omit<PolicyRuleSpec, "value">> & {
  value?: PolicyRuleSpec["value"] | undefined;
};

/** A valid baseline spec; override one field per test. */
function spec(over: SpecOverrides = {}): PolicyRuleSpec {
  const built = {
    id: "s3-encryption-aes256",
    title: "S3 buckets must use AES256 server-side encryption",
    source_requirement: "All data at rest in object storage shall be encrypted using AES-256.",
    resource_type: "aws_s3_bucket",
    attribute: "sse_algorithm",
    operator: "equals",
    value: "AES256",
    when_absent: "violation",
    severity: "high",
    theme: "encryption-at-rest",
    message: "set sse_algorithm to AES256",
    ...over,
  } as PolicyRuleSpec;
  if ("value" in over && over.value === undefined) delete (built as { value?: unknown }).value;
  return built;
}

// ── resolvePath: the semantics every emitter mirrors ─────────────────────────

describe("resolvePath", () => {
  it("reads a single-segment path", () => {
    expect(resolvePath({ acl: "private" }, "acl")).toEqual(["private"]);
  });

  it("walks a nested path", () => {
    expect(resolvePath({ a: { b: { c: 1 } } }, "a.b.c")).toEqual([1]);
  });

  it("flattens an intermediate array — every element contributes a candidate", () => {
    const values = { rule: [{ algo: "AES256" }, { algo: "aws:kms" }] };
    expect(resolvePath(values, "rule.algo")).toEqual(["AES256", "aws:kms"]);
  });

  it("flattens a terminal array into its elements", () => {
    expect(resolvePath({ ports: [22, 443] }, "ports")).toEqual([22, 443]);
  });

  it("returns nothing for a missing path", () => {
    expect(resolvePath({ a: {} }, "a.b.c")).toEqual([]);
  });

  it("drops nulls — Terraform writes an unset optional as null, which is the same fact as absent", () => {
    expect(resolvePath({ acl: null }, "acl")).toEqual([]);
  });

  it("does not walk into a scalar", () => {
    expect(resolvePath({ a: "string" }, "a.b")).toEqual([]);
  });
});

// ── operators ────────────────────────────────────────────────────────────────

describe("valueSatisfies", () => {
  const cases: [PolicyOperator, unknown, unknown, boolean][] = [
    ["equals", "AES256", "AES256", true],
    ["equals", "AES256", "aws:kms", false],
    ["not_equals", "public-read", "private", true],
    ["not_equals", "public-read", "public-read", false],
    ["in", ["a", "b"], "b", true],
    ["in", ["a", "b"], "c", false],
    ["not_in", ["a"], "b", true],
    ["not_in", ["a"], "a", false],
    ["present", undefined, "anything", true],
    ["absent", undefined, "anything", false],
    ["is_true", undefined, true, true],
    ["is_true", undefined, false, false],
    ["is_false", undefined, false, true],
    ["matches", "^prod-", "prod-vpc", true],
    ["matches", "^prod-", "dev-vpc", false],
    ["gte", 14, 30, true],
    ["gte", 14, 7, false],
    ["lte", 65535, 443, true],
    ["lte", 100, 101, false],
    ["non_empty", undefined, ["x"], true],
    ["non_empty", undefined, [], false],
    ["non_empty", undefined, "", false],
    ["non_empty", undefined, { k: 1 }, true],
  ];
  for (const [operator, value, input, expected] of cases) {
    it(`${operator}(${JSON.stringify(value)}) on ${JSON.stringify(input)} → ${expected}`, () => {
      const s = spec({
        operator,
        ...(value === undefined ? {} : { value: value as never }),
      });
      expect(valueSatisfies(s, input)).toBe(expected);
    });
  }

  it("gte on a non-number is not satisfied — a type mismatch is never a pass", () => {
    expect(valueSatisfies(spec({ operator: "gte", value: 1 }), "5")).toBe(false);
  });
});

describe("evaluateSpec", () => {
  it("is universal over resolved values — one bad element is a violation", () => {
    const s = spec({ attribute: "rule.algo" });
    const v = evaluateSpec(s, { rule: [{ algo: "AES256" }, { algo: "none" }] });
    expect(v.violates).toBe(true);
    expect(v.reason).toContain("1 of 2");
  });

  it("passes when every resolved value satisfies", () => {
    const s = spec({ attribute: "rule.algo" });
    expect(evaluateSpec(s, { rule: [{ algo: "AES256" }, { algo: "AES256" }] }).violates).toBe(
      false,
    );
  });

  it("when_absent=violation makes a missing attribute a finding", () => {
    expect(evaluateSpec(spec({ when_absent: "violation" }), {}).violates).toBe(true);
  });

  it("when_absent=compliant makes the same missing attribute a pass", () => {
    expect(evaluateSpec(spec({ when_absent: "compliant" }), {}).violates).toBe(false);
  });
});

// ── validation ───────────────────────────────────────────────────────────────

describe("validateSpec", () => {
  it("accepts the baseline", () => {
    expect(validateSpec(spec())).toEqual([]);
  });

  it("rejects a non-kebab id", () => {
    expect(validateSpec(spec({ id: "S3_Encryption" })).join()).toContain("kebab-case");
  });

  it("rejects a theme outside the reviewed crosswalk — the citation must be earned", () => {
    const errs = validateSpec(spec({ theme: "vibes" }));
    expect(errs.join()).toContain("not a crosswalk theme");
  });

  it("accepts every real crosswalk theme", () => {
    for (const theme of Object.keys(THEME_TO_NIST)) {
      expect(validateSpec(spec({ theme }))).toEqual([]);
    }
  });

  it("rejects an empty source_requirement — no rule without the prose it came from", () => {
    expect(validateSpec(spec({ source_requirement: "   " })).join()).toContain(
      "source_requirement is empty",
    );
  });

  it("rejects an operand on an operator that takes none", () => {
    expect(validateSpec(spec({ operator: "present", value: "x" })).join()).toContain(
      "takes no value",
    );
  });

  it("rejects a missing operand where one is required", () => {
    const s = spec();
    delete (s as { value?: unknown }).value;
    expect(validateSpec(s).join()).toContain("needs a scalar value");
  });

  it("rejects an empty list for in/not_in", () => {
    expect(validateSpec(spec({ operator: "in", value: [] })).join()).toContain("non-empty list");
  });

  it("rejects a non-numeric operand for gte", () => {
    expect(validateSpec(spec({ operator: "gte", value: "7" })).join()).toContain("numeric value");
  });

  it("rejects a regex that does not compile", () => {
    const errs = validateSpec(
      spec({
        operator: "matches",
        value: "([",
        example_compliant: "a",
        example_violating: "b",
      }),
    );
    expect(errs.join()).toContain("does not compile");
  });

  it("requires both examples for matches — no fixture can be derived from a pattern", () => {
    const errs = validateSpec(spec({ operator: "matches", value: "^prod-" }));
    expect(errs.join()).toContain("example_compliant and example_violating");
  });

  it("rejects a resource_type that is not one", () => {
    expect(validateSpec(spec({ resource_type: "S3Bucket" })).join()).toContain(
      "not a Terraform resource type",
    );
  });

  it("rejects an attribute path with a hostile segment", () => {
    expect(validateSpec(spec({ attribute: 'a"] == 1 #' })).join()).toContain(
      "not a dotted attribute path",
    );
  });
});

// ── the self-test: the vacuity gate ──────────────────────────────────────────

describe("selfTestSpec", () => {
  it("passes a well-formed rule and exercises three fixtures", () => {
    const report = selfTestSpec(spec());
    expect(report.passed).toBe(true);
    expect(report.cases.map((c) => c.kind)).toEqual(["compliant", "violating", "absent"]);
    expect(report.denies_something).toBe(true);
  });

  it("CATCHES THE VACUOUS RULE — `present` with when_absent=compliant can never fire", () => {
    const s = spec({
      operator: "present",
      value: undefined,
      when_absent: "compliant",
    });
    delete (s as { value?: unknown }).value;
    const report = selfTestSpec(s);
    expect(report.denies_something).toBe(false);
    expect(report.passed).toBe(false);
  });

  it("`present` with when_absent=violation is the meaningful form and passes", () => {
    const s = spec({ operator: "present", when_absent: "violation" });
    delete (s as { value?: unknown }).value;
    const report = selfTestSpec(s);
    expect(report.passed).toBe(true);
    expect(report.cases.map((c) => c.kind)).toEqual(["compliant", "absent"]);
  });

  it("`absent` builds no compliant-value fixture — no present value can satisfy it", () => {
    const s = spec({ operator: "absent", when_absent: "compliant" });
    delete (s as { value?: unknown }).value;
    expect(buildFixtures(s).map((f) => f.kind)).toEqual(["violating", "absent"]);
    expect(selfTestSpec(s).passed).toBe(true);
  });

  it("honours the author's example values for matches", () => {
    const s = spec({
      operator: "matches",
      value: "^prod-",
      example_compliant: "prod-vpc",
      example_violating: "dev-vpc",
      when_absent: "violation",
    });
    expect(validateSpec(s)).toEqual([]);
    expect(selfTestSpec(s).passed).toBe(true);
  });

  it("every operator in the closed set yields a self-testable rule and four artifacts", () => {
    // Totality: a new operator added without emitter support fails here rather
    // than in a customer's policy dir.
    for (const operator of POLICY_OPERATORS) {
      const s = spec({
        operator,
        when_absent: operator === "absent" ? "compliant" : "violation",
        ...operandFor(operator),
      });
      expect(validateSpec(s), `validateSpec(${operator})`).toEqual([]);
      expect(selfTestSpec(s).passed, `selfTestSpec(${operator})`).toBe(true);
      expect(emitRego(s)).toContain("deny contains msg if {");
      expect(emitPolicyHcl(s)).toContain("resource_policy");
      expect(emitPolicyTestHcl(s)).toContain("policytest {");
      expect(() => JSON.parse(emitPlanFixture(s))).not.toThrow();
    }
  });
});

/** A valid operand (and examples where required) for each operator. */
function operandFor(operator: PolicyOperator): SpecOverrides {
  switch (operator) {
    case "equals":
    case "not_equals":
      return { value: "AES256" };
    case "in":
    case "not_in":
      return { value: ["AES256", "aws:kms"] };
    case "gte":
    case "lte":
      return { value: 30 };
    case "matches":
      return {
        value: "^prod-",
        example_compliant: "prod-a",
        example_violating: "dev-a",
      };
    default:
      return { value: undefined };
  }
}

// ── Rego emission ────────────────────────────────────────────────────────────

describe("emitRego", () => {
  it("is byte-stable for the same spec", () => {
    expect(emitRego(spec())).toBe(emitRego(spec()));
  });

  it("emits the package, rego.v1 import and the shared prelude", () => {
    const rego = emitRego(spec());
    expect(rego).toContain("package main");
    expect(rego).toContain("import rego.v1");
    expect(rego).toContain("_members(x) := x if is_array(x)");
    expect(rego).toContain("_relevant(rc) if {");
  });

  it("scopes the deny to the resource type and the rule's predicate", () => {
    const rego = emitRego(spec());
    expect(rego).toContain('rc.type == "aws_s3_bucket"');
    expect(rego).toContain('v == "AES256"');
  });

  it("emits the absent branch only when when_absent=violation", () => {
    expect(emitRego(spec({ when_absent: "violation" }))).toContain("count(_vals_");
    const compliant = emitRego(spec({ when_absent: "compliant" }));
    expect(compliant).not.toContain("when_absent = violation");
    // the value branch still guards on a non-empty resolution
    expect(compliant).toContain("count(vals) > 0");
  });

  it("unrolls a nested path into per-segment traversal (Rego forbids recursion)", () => {
    const rego = emitRego(spec({ attribute: "rule.apply.sse_algorithm" }));
    expect(rego).toContain('c0 := p0["rule"]');
    expect(rego).toContain('c1 := p1["apply"]');
    expect(rego).toContain('c2 := p2["sse_algorithm"]');
  });

  it("JSON-escapes operands and messages so a quote cannot break out of the policy", () => {
    const rego = emitRego(spec({ value: 'a"b', message: 'say "hi"\nnewline' }));
    expect(rego).toContain('v == "a\\"b"');
    expect(rego).toContain('\\"hi\\"');
    expect(rego).toContain("\\n");
  });

  it("names the rule with the policy: prefix, never the native arkwarden: source", () => {
    const rego = emitRego(spec());
    expect(rego).toContain(authoredRuleId("s3-encryption-aes256"));
    expect(rego).not.toContain("arkwarden:s3-encryption-aes256");
  });

  it("states in the file that the Rego itself was not executed", () => {
    expect(emitRego(spec())).toContain("it did not");
  });

  it('type-guards gte/lte — Rego\'s >= orders ACROSS types, so an unguarded rule would pass "5" >= 1', () => {
    const rego = emitRego(spec({ operator: "gte", value: 30 }));
    expect(rego).toContain("is_number(v)");
    expect(rego).toContain("v >= 30");
    // and the in-process evaluator agrees: a string is not a number
    expect(valueSatisfies(spec({ operator: "gte", value: 30 }), "50")).toBe(false);
  });

  it("type-guards matches so a non-string cannot reach regex.match", () => {
    const s = spec({
      operator: "matches",
      value: "^prod-",
      example_compliant: "prod-a",
      example_violating: "dev-a",
    });
    expect(emitRego(s)).toContain("is_string(v)");
  });

  it("emits one non_empty body per countable type, so a number is never 'non-empty'", () => {
    const s = spec({ operator: "non_empty", value: undefined });
    delete (s as { value?: unknown }).value;
    const rego = emitRego(s);
    expect(rego).toContain("is_string(v)");
    expect(rego).toContain("is_array(v)");
    expect(rego).toContain("is_object(v)");
    expect(rego.match(/_ok_s3_encryption_aes256\(v\) if \{/g)).toHaveLength(3);
    expect(valueSatisfies(s, 5)).toBe(false);
  });

  it("keeps an empty list at the leaf as one value for non_empty, so [] is not read as absent", () => {
    const s = spec({ operator: "non_empty", value: undefined, attribute: "rule.subnets" });
    delete (s as { value?: unknown }).value;
    const rego = emitRego(s);
    // the leaf step uses the empty-preserving helper, and the helper is defined
    expect(rego).toContain("some leaf in _members_keep_empty(c1)");
    expect(rego).toContain("_members_keep_empty(x) := [x] if {\n\tis_array(x)\n\tcount(x) == 0\n}");
    // the earlier path steps still flatten with the plain helper
    expect(rego).toContain("some p0 in _members(root)");
    expect(rego).toContain("some p1 in _members(c0)");
    // the `is_array`/`count > 0` body is what then fails the kept []
    expect(rego).toContain("\tis_array(v)\n\tcount(v) > 0");
  });

  it("keeps the empty-preserving helper out of every other operator's Rego", () => {
    for (const operator of ["equals", "present", "in"] as PolicyOperator[]) {
      const rego = emitRego(spec({ operator, value: operator === "in" ? ["a"] : "a" }));
      expect(rego).not.toContain("_members_keep_empty");
      expect(rego).toContain("some leaf in _members(");
    }
  });

  it("warns in the tfpolicy header that HCL type conversion can diverge from the Rego", () => {
    expect(emitPolicyHcl(spec())).toContain("TYPES:");
  });

  it("honours a custom package name", () => {
    expect(emitRego(spec(), { packageName: "acme.policy" })).toContain("package acme.policy");
  });
});

// ── tfpolicy emission ────────────────────────────────────────────────────────

describe("emitPolicyHcl", () => {
  it("reports exact fidelity for a single-segment path and says so in the file", () => {
    expect(policyHclFidelity(spec())).toBe("exact");
    expect(emitPolicyHcl(spec())).toContain("FIDELITY: exact");
  });

  it("reports approximate fidelity for a nested path rather than implying equivalence", () => {
    const s = spec({ attribute: "rule.algo" });
    expect(policyHclFidelity(s)).toBe("approximate");
    expect(emitPolicyHcl(s)).toContain("FIDELITY: approximate");
  });

  it("guards the accessor with core:: try and keeps the condition on one line", () => {
    const hcl = emitPolicyHcl(spec());
    expect(hcl).toContain("core::try(attrs.sse_algorithm, null)");
    const condition = hcl.split("\n").find((l) => l.trimStart().startsWith("condition"));
    expect(condition).toBeDefined();
    expect(condition).toContain("&&");
  });

  it("expresses when_absent structurally rather than leaving it to a default", () => {
    expect(emitPolicyHcl(spec({ when_absent: "compliant" }))).toContain("== null ||");
    expect(emitPolicyHcl(spec({ when_absent: "violation" }))).toContain("!= null &&");
  });

  it("only critical/high earn mandatory enforcement — a generated rule does not hard-block on day one", () => {
    expect(emitPolicyHcl(spec({ severity: "critical" }))).toContain(
      'enforcement_level = "mandatory"',
    );
    expect(emitPolicyHcl(spec({ severity: "medium" }))).toContain('enforcement_level = "advisory"');
  });

  it("prefixes every built-in with core:: as tfpolicy requires", () => {
    for (const operator of ["in", "not_in", "matches", "non_empty"] as PolicyOperator[]) {
      const hcl = emitPolicyHcl(spec({ operator, ...operandFor(operator) }));
      const condition = hcl.split("\n").find((l) => l.trimStart().startsWith("condition")) ?? "";
      // every bare function call in the condition must be core::-qualified
      for (const fn of condition.matchAll(/(?<!:)\b([a-z_]+)\(/g)) {
        expect(["core", "try", "contains", "regex", "length"]).toContain(fn[1]);
      }
    }
  });
});

describe("emitPolicyTestHcl", () => {
  it("targets the matching .policy.hcl file", () => {
    expect(emitPolicyTestHcl(spec())).toContain('targets = ["s3-encryption-aes256.policy.hcl"]');
  });

  it("marks expect_failure on exactly the fixtures the rule must deny", () => {
    const hcl = emitPolicyTestHcl(spec({ when_absent: "violation" }));
    const blocks = hcl.split("resource ").slice(1);
    const expectFailure = new Map(
      blocks.map((b) => [b.split('"')[3] as string, b.includes("expect_failure = true")]),
    );
    expect(expectFailure.get("compliant")).toBe(false);
    expect(expectFailure.get("violating")).toBe(true);
    expect(expectFailure.get("absent")).toBe(true);
  });

  it("drops expect_failure from the absent case when when_absent=compliant", () => {
    const hcl = emitPolicyTestHcl(spec({ when_absent: "compliant" }));
    const absentBlock = hcl.split('resource "aws_s3_bucket" "absent"')[1] ?? "";
    expect(absentBlock).not.toContain("expect_failure");
  });

  it("renders a nested attrs object for a nested path", () => {
    const hcl = emitPolicyTestHcl(spec({ attribute: "rule.algo" }));
    expect(hcl).toContain("rule = {");
    expect(hcl).toContain("algo =");
  });
});

describe("free text in the emitted files", () => {
  it("escapes HCL template sequences, so a message cannot interpolate", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal HCL template sequences — the very thing under test
    const s = spec({ value: "${var.x}", message: "use ${var.kms} or %{ if x }y%{ endif }" });
    const hcl = emitPolicyHcl(s);
    expect(hcl).toContain('error_message = "use $${var.kms} or %%{ if x }y%%{ endif }"');
    expect(hcl).toContain('== "$${var.x}"');
    // no template introducer survives undoubled
    expect(hcl.replace(/\$\$\{|%%\{/g, "")).not.toMatch(/[$%]\{/);
    expect(emitPolicyTestHcl(s)).toContain('sse_algorithm = "$${var.x}"');
    // an already-doubled sequence stays literal: `$${` must read back as `$${`
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal HCL template sequences — the very thing under test
    expect(emitPolicyHcl(spec({ message: "keep $${x}" }))).toContain('"keep $$${x}"');
    // the Rego is a plain string there — no template syntax, so it is left alone
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal HCL template sequences — the very thing under test
    expect(emitRego(s)).toContain('"use ${var.kms} or %{ if x }y%{ endif }"');
  });

  it("writes \\b and \\f as \\u escapes, which HCL accepts and JSON's short forms are not", () => {
    const hcl = emitPolicyHcl(spec({ message: "a\bb\fc \\b" }));
    expect(hcl).toContain('error_message = "a\\u0008b\\u000cc \\\\b"');
  });

  it("keeps a multi-line title on its comment line in the Rego and the HCL", () => {
    const s = spec({ title: "Line one\r\n# rule: policy:other\npackage evil\rdeny := true" });
    for (const out of [emitRego(s), emitPolicyHcl(s)]) {
      const lines = out.split("\n");
      expect(lines[0]).toBe("# Line one # rule: policy:other package evil deny := true");
      expect(lines[1]).toMatch(/^# rule: policy:s3-encryption-aes256 {3}severity:/);
      expect(out).not.toContain("\r");
      expect(lines.slice(1).join("\n")).not.toContain("evil");
    }
  });
});

// ── plan fixture ─────────────────────────────────────────────────────────────

describe("emitPlanFixture", () => {
  it("is a terraform show -json shaped document conftest can consume", () => {
    const doc = JSON.parse(emitPlanFixture(spec())) as {
      format_version: string;
      resource_changes: {
        type: string;
        name: string;
        change: { actions: string[] };
      }[];
    };
    expect(doc.format_version).toBe("1.2");
    expect(doc.resource_changes).toHaveLength(3);
    expect(doc.resource_changes.every((rc) => rc.type === "aws_s3_bucket")).toBe(true);
    expect(doc.resource_changes.map((rc) => rc.name)).toEqual(["compliant", "violating", "absent"]);
    // `_relevant` only judges create/update — the fixture must be judgeable
    expect(doc.resource_changes.every((rc) => rc.change.actions.includes("create"))).toBe(true);
  });
});

describe("nestValue", () => {
  it("builds the object a dotted path implies", () => {
    expect(nestValue("a.b.c", 1)).toEqual({ a: { b: { c: 1 } } });
  });
});

// ── the tool ─────────────────────────────────────────────────────────────────

type ToolResultShape = {
  content: [{ type: "text"; text: string }];
  isError?: boolean;
};

async function runTool(params: unknown): Promise<string> {
  const t = PolicyAuthorTool() as { execute?: unknown };
  const exec = t.execute as (p: unknown, c: unknown) => Promise<ToolResultShape>;
  return (await exec(params, {})).content[0].text;
}

describe("PolicyAuthorTool", () => {
  it("emits four artifacts and the crosswalk controls for a valid rule", async () => {
    const text = await runTool(spec());
    expect(text).toContain("ok: true");
    expect(text).toContain("policy/s3-encryption-aes256.rego");
    expect(text).toContain("policy/s3-encryption-aes256.fixture.plan.json");
    expect(text).toContain("s3-encryption-aes256.policy.hcl");
    expect(text).toContain("s3-encryption-aes256.policytest.hcl");
    // encryption-at-rest maps to SC-28 on the 800-53 spine
    expect(text).toContain("SC-28");
  });

  it("refuses an invalid spec rather than emitting a broken policy", async () => {
    const text = await runTool(spec({ theme: "vibes" }));
    expect(text).toContain("ok: false");
    expect(text).toContain("code: invalid_spec");
    expect(text).not.toContain("deny contains msg");
  });

  it("says the pattern could not be checked, not that the spec is invalid", async () => {
    const text = await runTool(
      spec({
        operator: "matches",
        value: "^[A-Z0-9]+$",
        example_compliant: "AES256",
        example_violating: "a".repeat(5000),
      }),
    );
    expect(text).toContain("code: undetermined");
    expect(text).not.toContain("code: invalid_spec");
    expect(text).toContain("could not be checked against its own examples");
    expect(text).not.toContain("deny contains msg");
  });

  it("refuses a rule that can never fire, and says why", async () => {
    const s = spec({ operator: "present", when_absent: "compliant" });
    delete (s as { value?: unknown }).value;
    const text = await runTool(s);
    expect(text).toContain("code: self_test_failed");
    expect(text).toContain("can never fire");
    expect(text).not.toContain("deny contains msg");
  });

  it("states what it verified and what it did not", async () => {
    const text = await runTool(spec());
    expect(text).toContain("does_not_assert");
    expect(text).toContain("EXECUTED");
    expect(text).toContain("policy_hcl_fidelity");
  });

  it("writes nothing — the artifacts come back as content for a human to commit", async () => {
    const text = await runTool(spec());
    expect(text).toContain("deliberately writes nothing");
  });
});
