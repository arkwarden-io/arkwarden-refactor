/**
 * Plain-language standard → REVIEWED policy-as-code.
 *
 * The feature a compliance officer asks for is "paste our internal standard, get
 * a policy". The feature that is safe to ship is narrower, and the difference is
 * the whole design.
 *
 * WHY NOT "MODEL WRITES REGO". Rego's worst failure mode is silent: a rule that
 * references a field name the plan JSON does not have is not an error, it is
 * *vacuously satisfied* — it never denies. A generated policy that looks
 * enforced and passes everything is strictly worse than no policy, because a
 * control owner will tick the box. Free-form generation cannot rule that out,
 * and neither can reading the diff.
 *
 * WHAT THIS MODULE IS. The EMITTERS — Rego, tfpolicy HCL, the plan fixture, and
 * the file names for each. The spec itself (validate / evaluate / self-test) is
 * `@infraweaver-io/policy-spec`, shared with the Cloud, because both sides have
 * to reach the same verdict on the same rule: the Cloud when a human saves it,
 * the engine here when the agent tries to emit it. Generation is the engine's
 * job and stays here; the package emits no Rego.
 *
 * WHAT THE DESIGN DOES INSTEAD OF FREE-FORM GENERATION. The model's job is
 * reduced to filling in a CLOSED intermediate representation
 * ([[PolicyRuleSpec]]) — one resource type, one attribute path, one operator
 * drawn from a fixed set. Everything downstream is deterministic:
 *
 *   1. `emitRego` / `emitPolicyHcl` / `emitPolicyTestHcl` are pure functions of
 *      the spec. The same spec always produces the same bytes.
 *   2. `selfTestSpec` evaluates the spec IN PROCESS against three generated
 *      fixtures — violating, compliant, and attribute-absent — and REJECTS a
 *      spec that does not deny the violating case. That is the vacuous-rule
 *      check, and it runs before a human is ever shown the policy.
 *   3. The crosswalk mapping is not generated at all: the spec names one of the
 *      existing themes, so the control citation comes from the reviewed
 *      [[crosswalk]] table by the same mechanical hop every other finding uses.
 *
 * WHAT IT DELIBERATELY DOES NOT CLAIM. We do not ship OPA or tfpolicy, so this
 * module cannot assert that the EMITTED text behaves like the spec — only that
 * the spec itself is non-vacuous and that the emission is deterministic. The
 * caller reports that distinction (`rego_verified`, `policy_hcl_fidelity`)
 * rather than papering over it; `policy_check` (conftest) and the customer's own
 * `tfpolicy validate`/`test` are where the emitted artifacts get executed. The
 * `.policytest.hcl` exists precisely so that step is one command, not a project.
 *
 * ONE MORE HONESTY POINT, AND IT IS THE SUBTLE ONE. "The attribute is missing"
 * is not a verdict a policy engine can guess. `acl != "public-read"` on a bucket
 * with no `acl` is compliant (the default is private); `sse_algorithm == "AES256"`
 * on a bucket with no encryption block is a violation. Same shape, opposite
 * answer. So `when_absent` is a REQUIRED field with no default — the author
 * states it, the self-test exercises it, and the reviewing human sees it.
 */
import {
  authoredRuleId,
  buildFixtures,
  type PolicyRuleSpec,
} from "@infraweaver-io/policy-spec/spec";
import { PRODUCT_NAME } from "#app/brand";
import type { Severity } from "#app/mcp/terraform/types";

// ── Rego emission ────────────────────────────────────────────────────────────

/** A Rego identifier derived from the rule id. */
function regoIdent(id: string): string {
  return id.replace(/-/g, "_");
}

/** A Rego (JSON-compatible) literal. */
function lit(v: unknown): string {
  return JSON.stringify(v);
}

/**
 * The shared helper every emitted policy imports by inclusion. Kept as ONE
 * reviewed block rather than inlined per rule, because the array-flattening
 * semantics are the part a reader must check — and they should only have to
 * check it once.
 *
 * Rego forbids recursion, so per-rule path traversal is unrolled at generation
 * time (see `pathComprehension`); `_members` is the non-recursive primitive that
 * makes each step uniform.
 */
const REGO_PRELUDE = `# Shared helpers for ${PRODUCT_NAME}-authored policies. Reviewed once, used by every rule.
# _members normalises a node to a list so an array-valued block and a single
# block traverse identically — the same rule ${PRODUCT_NAME}'s own evaluator applies.
_members(x) := x if is_array(x)
_members(x) := [x] if not is_array(x)

# Only plan actions that produce or change configuration are judged. A delete
# leaves no "after" to assert on, and a no-op has already been judged.
_relevant(rc) if {
	some action in rc.change.actions
	action in {"create", "update"}
}
`;

/**
 * `non_empty` only. `_members` flattens a list into its elements, so an empty
 * list at the leaf contributes nothing and reads as absent, which is exactly the
 * value `non_empty` exists to fail. This variant keeps an empty list as one value
 * (the list itself) and flattens every other node as `_members` does, so "present
 * but empty" stays distinct from "absent". Mirrors `resolvePath`'s
 * `keepEmptyList`.
 */
const REGO_KEEP_EMPTY = `# _members_keep_empty is _members, except that an empty list stays one value.
_members_keep_empty(x) := [x] if {
	is_array(x)
	count(x) == 0
}

_members_keep_empty(x) := x if {
	is_array(x)
	count(x) > 0
}

_members_keep_empty(x) := [x] if not is_array(x)
`;

/**
 * The unrolled comprehension resolving `path` against `root`, mirroring
 * `resolvePath`. `keepEmptyList` makes the final step keep an empty list as a value.
 */
function pathComprehension(path: string, root: string, keepEmptyList = false): string {
  const segs = path.split(".");
  const lines: string[] = [];
  let cur = root;
  for (let i = 0; i < segs.length; i++) {
    const parent = `p${i}`;
    lines.push(`\tsome ${parent} in _members(${cur})`);
    lines.push(`\tis_object(${parent})`);
    const child = `c${i}`;
    lines.push(`\t${child} := ${parent}[${lit(segs[i])}]`);
    cur = child;
  }
  // terminal flatten + null drop, matching resolvePath's tail (an empty list kept for non_empty)
  lines.push(`\tsome leaf in ${keepEmptyList ? "_members_keep_empty" : "_members"}(${cur})`);
  lines.push(`\tleaf != null`);
  return `[leaf |\n${lines.join("\n")}\n]`;
}

/**
 * The alternative bodies of the per-value predicate, each a list of Rego
 * expressions ANDed together. Multiple bodies become multiple definitions of the
 * same function, which Rego ORs.
 *
 * The TYPE GUARDS are not decoration. Rego's comparison operators order ACROSS
 * types rather than erroring — `"5" >= 1` is true, because numbers sort before
 * strings — so an unguarded `gte` would pass a string where the in-process
 * evaluator (and any reasonable reading of the rule) fails it. Every operator
 * whose meaning depends on the operand's type states that type explicitly, so
 * the emitted Rego and `valueSatisfies` cannot disagree.
 */
function regoPredicateBodies(spec: PolicyRuleSpec, v: string): string[][] {
  const val = spec.value;
  switch (spec.operator) {
    case "equals":
      return [[`${v} == ${lit(val)}`]];
    case "not_equals":
      return [[`${v} != ${lit(val)}`]];
    case "in":
      return [[`${v} in ${lit(val)}`]];
    case "not_in":
      return [[`not ${v} in ${lit(val)}`]];
    case "present":
      return [[`${v} != null`]];
    case "absent":
      return [[`${v} == null`]];
    case "is_true":
      return [[`${v} == true`]];
    case "is_false":
      return [[`${v} == false`]];
    case "matches":
      return [[`is_string(${v})`, `regex.match(${lit(val)}, ${v})`]];
    case "gte":
      return [[`is_number(${v})`, `${v} >= ${lit(val)}`]];
    case "lte":
      return [[`is_number(${v})`, `${v} <= ${lit(val)}`]];
    // `count` accepts strings, arrays and objects and errors on anything else;
    // one body per accepted type keeps a number or a boolean from being "empty".
    case "non_empty":
      return [
        [`is_string(${v})`, `count(${v}) > 0`],
        [`is_array(${v})`, `count(${v}) > 0`],
        [`is_object(${v})`, `count(${v}) > 0`],
      ];
  }
}

/**
 * Emit conftest-ready Rego for one spec. Pure and byte-stable — the same spec
 * always yields the same file, so a re-run produces no diff and a diff means the
 * spec changed.
 *
 * Targets `terraform show -json` output (`input.resource_changes`), which is what
 * `policy_check` already feeds conftest.
 */
export function emitRego(spec: PolicyRuleSpec, opts: { packageName?: string } = {}): string {
  const pkg = opts.packageName ?? "main";
  const ident = regoIdent(spec.id);
  const ruleId = authoredRuleId(spec.id);
  const header = [
    `# ${spec.title.replace(/\s+/g, " ").trim()}`,
    `# rule: ${ruleId}   severity: ${spec.severity}   theme: ${spec.theme}`,
    `# source requirement: ${spec.source_requirement.replace(/\s+/g, " ").trim()}`,
    "#",
    "# GENERATED BY INFRAWEAVER — review before committing. The generator self-tested",
    "# this rule's SEMANTICS against violating/compliant/absent fixtures; it did not",
    `# execute this Rego. Run \`conftest test\` (or ${PRODUCT_NAME}'s policy_check) to do that.`,
  ].join("\n");

  const okRule = regoPredicateBodies(spec, "v")
    .map((body) => `_ok_${ident}(v) if {\n${body.map((line) => `\t${line}`).join("\n")}\n}`)
    .join("\n\n");
  const keepEmpty = spec.operator === "non_empty";
  const valsRule = `_vals_${ident}(root) := ${pathComprehension(spec.attribute, "root", keepEmpty)}`;

  const msg = `sprintf("[%s] %s: %s", [${lit(ruleId)}, rc.address, ${lit(spec.message)}])`;

  const denyValue = [
    "deny contains msg if {",
    "\tsome rc in input.resource_changes",
    `\trc.type == ${lit(spec.resource_type)}`,
    "\t_relevant(rc)",
    `\tvals := _vals_${ident}(rc.change.after)`,
    "\tcount(vals) > 0",
    "\tsome v in vals",
    `\tnot _ok_${ident}(v)`,
    `\tmsg := ${msg}`,
    "}",
  ].join("\n");

  const denyAbsent =
    spec.when_absent === "violation"
      ? [
          "",
          "# when_absent = violation: nothing to assert on is itself the finding.",
          "deny contains msg if {",
          "\tsome rc in input.resource_changes",
          `\trc.type == ${lit(spec.resource_type)}`,
          "\t_relevant(rc)",
          `\tcount(_vals_${ident}(rc.change.after)) == 0`,
          `\tmsg := ${msg}`,
          "}",
        ].join("\n")
      : "";

  const helpers = keepEmpty ? `${REGO_KEEP_EMPTY}\n` : "";

  return `${header}\n\npackage ${pkg}\n\nimport rego.v1\n\n${REGO_PRELUDE}\n${helpers}${valsRule}\n\n${okRule}\n\n${denyValue}\n${denyAbsent}\n`;
}

// ── tfpolicy (.policy.hcl) emission ──────────────────────────────────────────

/**
 * How faithful the `.policy.hcl` translation is to the spec.
 *
 * `exact` — a single-segment attribute path, where `attrs.<name>` means exactly
 * what our resolver means.
 * `approximate` — a nested path. tfpolicy's `attrs` traversal does not flatten
 * arrays the way our resolver does, so a nested block that Terraform represents
 * as a list needs `[0]` indexing and the translation asserts on the FIRST
 * element rather than all of them. We emit it, we say so in the file, and the
 * generated `.policytest.hcl` is how the customer confirms it before relying
 * on it.
 *
 * This axis is about PATH SHAPE only. A second, unavoidable difference applies
 * to every rule and is stated in the emitted header instead: HCL converts
 * between types where it can, so a comparison there can succeed on an operand
 * the Rego — which is explicitly type-guarded — rejects.
 */
export type PolicyHclFidelity = "exact" | "approximate";

export function policyHclFidelity(spec: PolicyRuleSpec): PolicyHclFidelity {
  return spec.attribute.includes(".") ? "approximate" : "exact";
}

/** An HCL literal for a scalar or list operand. JSON's string escapes are
 *  HCL's except `\b` and `\f`, which HCL rejects; and HCL reads `${` / `%{` in a
 *  quoted string as a template sequence, which doubling the introducer makes
 *  literal. */
function hcl(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(hcl).join(", ")}]`;
  return JSON.stringify(v)
    .replace(/\\(.)/g, (m, c) => (c === "b" ? "\\u0008" : c === "f" ? "\\u000c" : m))
    .replace(/([$%])\{/g, "$1$1{");
}

/** The tfpolicy accessor for the spec's path — `core::try` guarded, single line. */
function hclAccessor(spec: PolicyRuleSpec): string {
  return `core::try(attrs.${spec.attribute}, null)`;
}

/** The tfpolicy predicate over the accessor, as a single-line boolean expression. */
function hclPredicate(spec: PolicyRuleSpec, acc: string): string {
  const v = spec.value;
  switch (spec.operator) {
    case "equals":
      return `${acc} == ${hcl(v)}`;
    case "not_equals":
      return `${acc} != ${hcl(v)}`;
    case "in":
      return `core::contains(${hcl(v)}, ${acc})`;
    case "not_in":
      return `!core::contains(${hcl(v)}, ${acc})`;
    case "present":
      return `${acc} != null`;
    case "absent":
      return `${acc} == null`;
    case "is_true":
      return `${acc} == true`;
    case "is_false":
      return `${acc} == false`;
    case "matches":
      return `core::try(core::regex(${hcl(v)}, ${acc}) != null, false)`;
    case "gte":
      return `${acc} >= ${hcl(v)}`;
    case "lte":
      return `${acc} <= ${hcl(v)}`;
    case "non_empty":
      return `core::length(core::try(${acc}, [])) > 0`;
  }
}

/** Severity → tfpolicy enforcement level. Only a code-verified `critical`/`high`
 *  earns `mandatory`; the rest advise, matching the band doctrine in
 *  [[nativeRules]] — a generated rule does not get to hard-block on day one. */
function enforcementLevel(severity: Severity): "mandatory" | "advisory" {
  return severity === "critical" || severity === "high" ? "mandatory" : "advisory";
}

/**
 * Emit a HashiCorp tfpolicy `.policy.hcl` for one spec.
 *
 * We AUTHOR this dialect; we do not enforce it. `tfpolicy` has no
 * credential-free local plan evaluation and its binary is source-closed, so it
 * cannot replace the OPA gate — the value is that an HCP customer gets a native
 * artifact they can validate and run in their own pipeline.
 */
export function emitPolicyHcl(spec: PolicyRuleSpec): string {
  const acc = hclAccessor(spec);
  const predicate = hclPredicate(spec, acc);
  // `when_absent` is expressed structurally rather than left to core::try's
  // default, so the absent case reads the same way it does in the spec.
  const condition =
    spec.when_absent === "compliant"
      ? `${acc} == null || (${predicate})`
      : `${acc} != null && (${predicate})`;
  const fidelity = policyHclFidelity(spec);
  const caveat =
    fidelity === "approximate"
      ? [
          "# FIDELITY: approximate. This rule's attribute path is nested, and tfpolicy's",
          `# attrs traversal does not flatten list-shaped blocks the way ${PRODUCT_NAME}'s`,
          "# resolver does — a block Terraform represents as a list may need [0] indexing,",
          "# and this condition then asserts on the first element only. Run the generated",
          "# .policytest.hcl with `tfpolicy test` before relying on it.",
        ].join("\n")
      : "# FIDELITY: exact. Single-segment attribute path — no traversal ambiguity.";

  return `# ${spec.title.replace(/\s+/g, " ").trim()}
# rule: ${authoredRuleId(spec.id)}   severity: ${spec.severity}   theme: ${spec.theme}
# source requirement: ${spec.source_requirement.replace(/\s+/g, " ").trim()}
#
# GENERATED BY INFRAWEAVER — review before committing. ${PRODUCT_NAME} authors this
# dialect but does not execute it: validate with \`tfpolicy validate\` and run the
# generated .policytest.hcl with \`tfpolicy test\`.
#
# TYPES: HCL converts between types where it can, so this condition may accept an
# operand the companion Rego rejects — that one is explicitly type-guarded. Where
# the two must agree exactly, the Rego is the reference.
${caveat}

resource_policy ${hcl(spec.resource_type)} ${hcl(regoIdent(spec.id))} {
  enforcement_level = ${hcl(enforcementLevel(spec.severity))}

  enforce {
    condition     = ${condition}
    error_message = ${hcl(spec.message)}
  }
}
`;
}

/** Render a fixture's values as a tfpolicy `attrs = { … }` body. */
function hclAttrs(values: Record<string, unknown>, indent: string): string {
  const entries = Object.entries(values);
  if (entries.length === 0) return "{}";
  const inner = entries
    .map(([k, v]) => {
      const rendered =
        v !== null && typeof v === "object" && !Array.isArray(v)
          ? hclAttrs(v as Record<string, unknown>, `${indent}  `)
          : hcl(v);
      return `${indent}  ${k} = ${rendered}`;
    })
    .join("\n");
  return `{\n${inner}\n${indent}}`;
}

/** The generated strings in the fixtures, carrying the product's own brand so a leaked one
 *  (in a plan or a policy test in a customer's repository) is traceable to it. */
const FIXTURE_VALUES = {
  sentinel: "__infraweaver_fixture_noncompliant__",
  placeholder: "infraweaver-fixture-value",
} as const;

/**
 * Emit the `.policytest.hcl` companion — the same three fixtures the in-process
 * self-test used, expressed as tfpolicy mocks. This is what turns "we authored
 * it" into something the customer can verify in one command.
 */
export function emitPolicyTestHcl(spec: PolicyRuleSpec): string {
  const blocks = buildFixtures(spec, FIXTURE_VALUES).map((f) => {
    const expect = f.expect_violation ? "\n  expect_failure = true" : "";
    return `resource ${hcl(spec.resource_type)} ${hcl(f.kind)} {${expect}\n  attrs = ${hclAttrs(f.values, "  ")}\n}`;
  });
  return `# Fixtures for ${authoredRuleId(spec.id)} — the same violating / compliant / absent
# cases ${PRODUCT_NAME} self-tested the rule's semantics against. Run with:
#   tfpolicy test --policies=. --tests=.

policytest {
  targets = [${hcl(policyFileName(spec))}]
}

${blocks.join("\n\n")}
`;
}

// ── plan-JSON fixture (for conftest / policy_check) ──────────────────────────

/**
 * The generated fixtures as a `terraform show -json`-shaped document, so the
 * emitted Rego can be executed against them by conftest without a real plan.
 * One resource per fixture, named for its role.
 */
export function emitPlanFixture(spec: PolicyRuleSpec): string {
  const resource_changes = buildFixtures(spec, FIXTURE_VALUES).map((f) => ({
    address: `${spec.resource_type}.${f.kind}`,
    mode: "managed",
    type: spec.resource_type,
    name: f.kind,
    provider_name: `registry.terraform.io/hashicorp/${spec.resource_type.split("_")[0]}`,
    change: { actions: ["create"], before: null, after: f.values },
  }));
  return `${JSON.stringify({ format_version: "1.2", resource_changes }, null, 2)}\n`;
}

// ── file naming ──────────────────────────────────────────────────────────────

export function regoFileName(spec: PolicyRuleSpec): string {
  return `${spec.id}.rego`;
}
export function policyFileName(spec: PolicyRuleSpec): string {
  return `${spec.id}.policy.hcl`;
}
export function policyTestFileName(spec: PolicyRuleSpec): string {
  return `${spec.id}.policytest.hcl`;
}
export function planFixtureFileName(spec: PolicyRuleSpec): string {
  return `${spec.id}.fixture.plan.json`;
}
