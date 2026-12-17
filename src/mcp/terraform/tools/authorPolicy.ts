import { hubControlsForThemes, packControlsForThemes } from "@arkwarden/crosswalk/mapping";
import { CROSSWALK_THEMES } from "@arkwarden/crosswalk/themes";
import {
  AUTHORED_RULE_PREFIX,
  authoredRuleId,
  POLICY_OPERATORS,
  type PolicyRuleSpec,
  selfTestSpec,
  UNDETERMINED_MESSAGES,
  validateSpec,
} from "@arkwarden/policy-spec/spec";
import { type } from "arktype";
import { PRODUCT_NAME } from "#app/brand";
import { execute, skipResult, tool, toolOk } from "#app/mcp/shared";
import {
  emitPlanFixture,
  emitPolicyHcl,
  emitPolicyTestHcl,
  emitRego,
  planFixtureFileName,
  policyFileName,
  policyHclFidelity,
  policyTestFileName,
  regoFileName,
} from "#app/mcp/terraform/policyAuthor";
import { SEVERITY_SCHEMA } from "#app/scan/index";
import { log } from "#app/utils/cli";

/** The themes an author may cite, taken from the shared vocabulary `validateSpec`
 *  checks against — never a second list, or the tool would advertise a theme the
 *  gate then rejects. `crosswalk.test.ts` pins that vocabulary against this
 *  engine's `THEME_TO_NIST` keys, which are what turn a theme into a control
 *  citation. */
const THEMES = [...CROSSWALK_THEMES];

const PolicyAuthorParams = type({
  id: type.string.describe(
    `kebab-case rule id, unique within the pack — e.g. \`s3-bucket-encryption-aes256\`. Becomes the filename and the \`${AUTHORED_RULE_PREFIX}:<id>\` rule id in every emitted artifact.`,
  ),
  title: type.string.describe("one-line human title for the rule."),
  source_requirement: type.string.describe(
    "the SENTENCE OF THE SOURCE STANDARD this rule was derived from, quoted as written. This is the audit trail from prose to policy — do not paraphrase it and do not invent one; if the standard does not say it, the rule should not exist.",
  ),
  resource_type: type.string.describe(
    "the Terraform resource type the rule applies to, e.g. `aws_s3_bucket`. One type per rule.",
  ),
  attribute: type.string.describe(
    "dotted path into the resource's PLANNED VALUES (what `terraform show -json` puts in `change.after`), e.g. `server_side_encryption_configuration.rule.apply_server_side_encryption_by_default.sse_algorithm`. A segment that resolves to a list is flattened and the rule must hold for every element.",
  ),
  operator: type(`'${POLICY_OPERATORS.join("' | '")}'`).describe(
    "the comparison. `equals`/`not_equals`/`matches`/`gte`/`lte` take a scalar `value`; `in`/`not_in` take a list `value`; `present`/`absent`/`is_true`/`is_false`/`non_empty` take none.",
  ),
  "value?": type("string | number | boolean | (string | number)[]").describe(
    "the operand, when the operator takes one. Omit it entirely otherwise.",
  ),
  when_absent: type("'violation' | 'compliant'").describe(
    "REQUIRED, and the field to think hardest about: what the rule concludes when the attribute is not set at all. `sse_algorithm` missing means unencrypted (violation); `acl` missing means the private default (compliant). Same shape, opposite answer — so state it, never guess it.",
  ),
  severity: SEVERITY_SCHEMA.describe(
    "severity of a violation. critical/high emit tfpolicy `enforcement_level = mandatory`; the rest emit `advisory`.",
  ),
  theme: type.string.describe(
    `the compliance theme the rule evidences — this is what earns the control citation, so it must be one of the reviewed crosswalk themes: ${THEMES.join(", ")}.`,
  ),
  message: type.string.describe(
    "the violation message an engineer reads in CI. Say what is wrong and what to set.",
  ),
  "example_compliant?": type("string | number | boolean").describe(
    "a value that SATISFIES the rule, used to build the compliant fixture. REQUIRED when operator is `matches` (a value cannot be derived from a regex); optional elsewhere, where it overrides the synthesised fixture value.",
  ),
  "example_violating?": type("string | number | boolean").describe(
    "a value that VIOLATES the rule. REQUIRED when operator is `matches`; optional elsewhere.",
  ),
});

/**
 * The authoring surface. Turns one requirement from a written standard
 * into reviewed policy-as-code plus the fixtures that prove it is not vacuous.
 *
 * The tool is NON-MUTATING on purpose. It returns file CONTENT, never writes it:
 * the whole premise is that the output is reviewed code a human commits,
 * not a policy that appears in the repo because a model decided it should. That
 * also keeps the push allow-list untouched.
 *
 * It takes no `LocalToolContext` for the same reason: nothing here reads the
 * workspace, the run payload or the scan session. Spec in, artifacts out — which
 * is what lets the whole path be unit-tested without a fixture repo.
 */
export function PolicyAuthorTool() {
  return tool({
    name: "policy_author",
    description:
      "Turn ONE requirement from a written standard (an internal policy, a control objective, a customer " +
      "security schedule) into reviewed policy-as-code: an OPA/Rego file `policy_check` can enforce, a " +
      "HashiCorp tfpolicy `.policy.hcl`, a `.policytest.hcl` of fixtures, a plan-JSON fixture, and the " +
      "compliance controls the rule evidences. Call it ONCE PER RULE. " +
      "You do not write Rego here — you fill in a closed rule spec, and the generator emits every artifact " +
      "deterministically, which is what makes the result reviewable. Before emitting, it SELF-TESTS the " +
      "rule against violating / compliant / attribute-absent fixtures and REFUSES a spec that fails or that " +
      "denies nothing (a policy that never fires is the failure mode that matters — it reads as enforced " +
      "and passes everything). " +
      "Only express what a Terraform plan can actually decide: one resource type, one attribute, one " +
      "comparison. A requirement about people, process, or runtime state is NOT authorable — say so and " +
      "move on rather than encoding a rule that cannot be evaluated. " +
      "It writes nothing: return the content to the human who reviews and commits it.",
    parameters: PolicyAuthorParams,
    execute: execute(async (params) => {
      const spec = params as PolicyRuleSpec;

      const errors = validateSpec(spec);
      // the `matches` examples could not be checked in time: the pattern is the
      // problem, not the spec's shape — say so instead of "not valid".
      const undetermined = (["too_slow", "too_long"] as const).find((u) =>
        errors.includes(UNDETERMINED_MESSAGES[u]),
      );
      if (undetermined) {
        return skipResult(
          "undetermined",
          `the rule's pattern could not be checked against its own examples: ${UNDETERMINED_MESSAGES[undetermined]}`,
          { key: "found", reasonKey: "reason", extra: { errors, undetermined } },
        );
      }
      if (errors.length > 0) {
        return skipResult("invalid_spec", `the rule spec is not valid: ${errors.join("; ")}`, {
          key: "found",
          reasonKey: "reason",
          extra: { errors },
        });
      }

      // The vacuity gate. A spec that does not deny its own violating fixture,
      // or that denies nothing at all, is never emitted — handing a human a
      // policy that contradicts its own description is worse than handing them
      // nothing, because it will be reviewed as if it worked.
      const selfTest = selfTestSpec(spec);
      // a fixture that could not be checked proves nothing either way, even when
      // `passed` counted it: the strict reading, and its own reason.
      if (selfTest.undetermined) {
        return skipResult(
          "undetermined",
          `the rule could not be checked against its own fixtures: ${UNDETERMINED_MESSAGES[selfTest.undetermined]}`,
          { key: "found", reasonKey: "reason", extra: { self_test: selfTest } },
        );
      }
      if (!selfTest.passed) {
        const failed = selfTest.cases.filter((c) => !c.passed);
        const detail = !selfTest.denies_something
          ? "the rule denies none of its own fixtures — as written it can never fire. Re-check `when_absent` and the operator."
          : `the rule disagreed with its own fixtures: ${failed
              .map(
                (c) =>
                  `${c.kind} expected ${c.expected ? "violation" : "pass"}, got ${c.actual ? "violation" : "pass"} (${c.reason})`,
              )
              .join("; ")}`;
        return skipResult("self_test_failed", detail, {
          key: "found",
          reasonKey: "reason",
          extra: { self_test: selfTest },
        });
      }

      const controls = hubControlsForThemes([spec.theme]);
      const fidelity = policyHclFidelity(spec);
      log.info(
        `» policy_author: ${authoredRuleId(spec.id)} self-test PASS (${selfTest.cases.length} fixtures), ${controls.length} control(s), .policy.hcl fidelity=${fidelity}`,
      );

      return toolOk({
        rule_id: authoredRuleId(spec.id),
        self_test: selfTest,
        // what was verified, and — the part that matters — what was not.
        asserts:
          "the rule's SEMANTICS were evaluated in-process against a violating, a compliant and an " +
          "attribute-absent fixture and behaved as each demands, and the emitted artifacts are a " +
          "deterministic function of the spec",
        does_not_assert:
          "that the emitted Rego or .policy.hcl was EXECUTED — no OPA or tfpolicy binary is bundled. Run " +
          "`policy_check` (conftest) against the plan fixture, and `tfpolicy validate` + `tfpolicy test` " +
          "against the .policy.hcl and .policytest.hcl, before relying on either in a gate",
        crosswalk: {
          theme: spec.theme,
          controls,
          pack_control_ids: packControlsForThemes([spec.theme]),
        },
        artifacts: [
          {
            path: `policy/${regoFileName(spec)}`,
            purpose: "OPA/Rego — the enforceable artifact; policy_check runs it via conftest",
            content: emitRego(spec),
          },
          {
            path: `policy/${planFixtureFileName(spec)}`,
            purpose:
              "plan-JSON fixture — run `conftest test -p policy <this file>` to execute the Rego above",
            content: emitPlanFixture(spec),
          },
          {
            path: policyFileName(spec),
            purpose: `HashiCorp tfpolicy (authored, not enforced by ${PRODUCT_NAME}) — fidelity: ${fidelity}`,
            content: emitPolicyHcl(spec),
          },
          {
            path: policyTestFileName(spec),
            purpose: "tfpolicy fixtures — `tfpolicy test --policies=. --tests=.`",
            content: emitPolicyTestHcl(spec),
          },
        ],
        policy_hcl_fidelity: fidelity,
        next_step:
          "show the human the Rego and the source requirement it came from, state the self-test result, and let " +
          "them commit it — this tool deliberately writes nothing",
      });
    }),
  });
}
