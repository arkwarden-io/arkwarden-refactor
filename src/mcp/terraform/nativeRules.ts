/**
 * The NATIVE rule pack — the small set of findings Infraweaver produces itself,
 * rather than normalising out of trivy / checkov / tflint.
 *
 * WHY A NATIVE SOURCE AT ALL. Everything else here is deliberately a
 * normalisation layer over other people's scanners, and that is the right
 * default: re-implementing Checkov would be worse Checkov. These three rules
 * exist because no upstream scanner can produce them:
 *
 *   - `secret-persisted-to-state` needs the INSTALLED provider schema to know a
 *     write-only (`_wo`) equivalent exists for this provider version. It is a
 *     fact about the customer's pinned provider, not about a rule database.
 *   - the two governance rules are about IaC *shape* (imperative side-effects,
 *     input-bound destroy protection), which config scanners do not model at all.
 *
 * BANDS, AND WHY THEY ARE NOT ALL PASS/FAIL. A finding that says "this is a
 * violation" when it is really "a human should look at this" is the fastest way
 * to lose an assessor. Each rule declares a band, and the band — not the
 * severity — decides what the five-status verdict may claim:
 *
 *   - `verified`        → `fail`. Code-verified from evidence we hold.
 *   - `review-required` → `not-code-verifiable`. Real signal, but whether it is
 *                         acceptable is a governance decision, not a code fact.
 *   - `advisory`        → `not-code-verifiable`. Legitimate patterns live here;
 *                         we surface them and explicitly decline to judge.
 *
 * [[verification]] reads the band, so a rule cannot quietly upgrade itself into a
 * verdict it has no evidence for, and [[crosswalk]] can cite a control without
 * the citation implying a pass/fail the engine never proved.
 */
import { TOOL_NAME } from "#app/brand";
import type { Concern, Severity } from "#app/mcp/terraform/types";

/** The `Concern.source` every native rule carries. Equal to the emitted-artifact
 *  wordmark, so a SARIF report we produce round-trips back through
 *  `read_findings` as native (not `reviewer`) and stays ✗→✓ verifiable. */
export const NATIVE_SOURCE = TOOL_NAME;

/** What a rule's finding is allowed to claim. See the module note. */
export type NativeBand = "verified" | "review-required" | "advisory";

export interface NativeRule {
  /** bare rule id — the `rule_id` is `infraweaver:<id>` and the content hash uses
   *  this bare form (see `buildConcern`). */
  id: string;
  title: string;
  band: NativeBand;
  category: Concern["category"];
  /** the precise claim the finding makes. Copied into evidence/docs verbatim so
   *  the report and the code can never drift apart. */
  asserts: string;
  /** the claim a reader might infer that this rule explicitly does NOT make. */
  doesNotAssert: string;
}

export const SECRET_PERSISTED_TO_STATE = "secret-persisted-to-state";
export const IMPERATIVE_ACTION_TRIGGER = "imperative-action-trigger";
export const DYNAMIC_DESTROY_PROTECTION = "dynamic-destroy-protection";
export const DEPRECATED_STATE_LOCKING = "deprecated-state-locking";
export const CROSS_DIALECT_SYNTAX = "cross-dialect-syntax";
export const SHADOWED_CONFIGURATION_FILE = "shadowed-configuration-file";

export const NATIVE_RULES: readonly NativeRule[] = [
  {
    id: SECRET_PERSISTED_TO_STATE,
    title: "Secret argument persisted to state where a write-only equivalent exists",
    band: "verified",
    category: "security",
    asserts:
      "the INSTALLED provider's schema declares a write-only counterpart for this argument, and the " +
      "configuration assigns the persisted form — so the value is written to Terraform state in plain text",
    doesNotAssert:
      "that the state file is exposed, or that the value is a real credential — state may be encrypted " +
      "and the value may be a placeholder; the finding is about persistence, not about who can read it",
  },
  {
    id: IMPERATIVE_ACTION_TRIGGER,
    title: "Imperative side-effect invoked from declarative IaC (action / action_trigger)",
    band: "review-required",
    category: "correctness",
    asserts:
      "this configuration invokes a provider action as a side-effect of a resource lifecycle event, so an " +
      "apply performs work that is not described by the resource graph and is not reproducible from state",
    doesNotAssert:
      "that the action is wrong or unsafe — actions are a supported Terraform feature and many uses are " +
      "legitimate; the change-control question of who approved an out-of-graph side-effect is a human one",
  },
  {
    id: DYNAMIC_DESTROY_PROTECTION,
    title: "Destroy protection on a stateful resource is bound to an input variable",
    band: "advisory",
    category: "correctness",
    asserts:
      "`prevent_destroy` is set from an expression rather than a literal, so whether this resource is " +
      "protected depends on the values supplied at plan time and cannot be determined from the code alone",
    doesNotAssert:
      "that protection is absent — the dynamic form is the documented OpenTofu pattern for varying " +
      "protection across environments; this is reported as UNVERIFIABLE, never as a failure",
  },
  {
    id: DEPRECATED_STATE_LOCKING,
    title: "S3 backend relies on deprecated DynamoDB state locking",
    band: "advisory",
    category: "correctness",
    asserts:
      'this `backend "s3"` block configures DynamoDB-based locking (`dynamodb_table`) without also ' +
      "setting `use_lockfile`, so the only thing preventing two concurrent applies from corrupting state " +
      "is a mechanism HashiCorp has deprecated and will remove in a future release",
    doesNotAssert:
      "that state is currently unlocked or at risk — DynamoDB locking works today; this is a currency " +
      "finding about a mechanism with an end date, not a security failure, and the backend block cannot " +
      "be changed without an operator running `terraform init -migrate-state`",
  },
  {
    id: CROSS_DIALECT_SYNTAX,
    title: "No IaC binary can apply this tree — it excludes both Terraform and OpenTofu",
    band: "verified",
    category: "correctness",
    asserts:
      "the files Terraform loads use OpenTofu-exclusive syntax AND the files OpenTofu loads use " +
      "Terraform-exclusive syntax — accounting for `.tofu` shadowing `.tf` — so neither binary can parse " +
      "this configuration, whichever one the pipeline runs",
    doesNotAssert:
      "anything about a tree only ONE binary can apply: a repo of `.tf` files using OpenTofu-exclusive " +
      "syntax is a normal OpenTofu repo (OpenTofu reads `.tf` natively), and the rule stays silent rather " +
      "than guess which binary the customer runs",
  },
  {
    id: SHADOWED_CONFIGURATION_FILE,
    title: "A `.tf` and a `.tofu` file share a base name, so one is never loaded",
    band: "advisory",
    category: "correctness",
    asserts:
      "two files in the same directory share a base name across the `.tf`/`.tofu` extensions, and the " +
      "loading rules mean exactly one of them is read: OpenTofu prefers the `.tofu` and ignores the `.tf`, " +
      "while Terraform never reads `.tofu` at all",
    doesNotAssert:
      "that this is a mistake — it is the documented way to ship one module both binaries can apply; it is " +
      "reported so that an edit landing in the file the runner ignores is a visible risk rather than a " +
      "silent no-op",
  },
];

const BY_ID: ReadonlyMap<string, NativeRule> = new Map(NATIVE_RULES.map((r) => [r.id, r]));

/**
 * The native rule a concern belongs to, or null when it isn't one of ours.
 * Accepts both the namespaced `infraweaver:<id>` and the bare `<id>` form so it
 * works on a concern before and after `buildConcern` namespaces it.
 */
export function nativeRuleOf(ruleId: string): NativeRule | null {
  const prefix = `${NATIVE_SOURCE}:`;
  const bare = ruleId.startsWith(prefix) ? ruleId.slice(prefix.length) : ruleId;
  return BY_ID.get(bare) ?? null;
}

/** The severity floor a band implies. A rule may report HIGHER than its floor for
 *  a worse instance (a hardcoded literal secret beats a referenced one), but a
 *  non-`verified` band can never present as a critical/high violation — that is
 *  the loudness a code-verified `fail` has earned and these have not. */
export const BAND_SEVERITY: Record<NativeBand, Severity> = {
  verified: "medium",
  "review-required": "medium",
  advisory: "low",
};

/** The reason text a non-`verified` band carries into the five-status verdict. */
export function bandVerdictReason(rule: NativeRule): string | null {
  switch (rule.band) {
    case "verified":
      return null;
    case "review-required":
      return `${rule.doesNotAssert} — reported for review, not as a violation`;
    case "advisory":
      return `${rule.doesNotAssert} — reported as advisory, not as a violation`;
  }
}
