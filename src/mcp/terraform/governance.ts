/**
 * Governance rules over IaC *shape* — the two Phase-3 finding classes that are
 * about how a configuration behaves as a change-control artefact, not about
 * whether a resource is misconfigured.
 *
 * Config scanners can't produce these. Checkov and Trivy answer "is this setting
 * wrong?", which presumes a setting with a right answer. Neither of these has
 * one:
 *
 * 1. **Imperative side-effects** (Terraform 1.14 `action` blocks invoked from
 *    `lifecycle.action_trigger`). An apply now runs work — restart a VM, invoke a
 *    Lambda — that is nowhere in the resource graph and leaves no trace in state.
 *    That is a legitimate feature and also a change-control fact an auditor needs:
 *    "what does an apply do?" stopped being answerable from the plan alone. So
 *    this lands in the REVIEW-REQUIRED band. Calling it a failure would be wrong;
 *    staying silent would let the one thing a plan can't show you go unmentioned.
 *
 * 2. **Input-bound destroy protection** (OpenTofu 1.12 dynamic `prevent_destroy`).
 *    Terraform requires a literal here; OpenTofu allows an expression, which is
 *    the documented way to protect production and not ephemeral environments.
 *    Whether THIS resource is protected therefore depends on values supplied at
 *    plan time. The honest verdict is UNVERIFIABLE — and the rule that matters is
 *    the one written into the roadmap: any static rule asserting on
 *    `prevent_destroy` must return unverifiable when the value is an unresolved
 *    expression, never pass and never fail. This rule is that assertion, made
 *    explicit and reported in the ADVISORY band, scoped to stateful resources so
 *    it stays signal rather than noise.
 *
 * Pure: HCL text in, findings out. No filesystem, no subprocess, no schema.
 */
import { parseBlocks, stripTrailingComment, topLevelAssignments } from "#app/mcp/terraform/hcl";
import {
  BAND_SEVERITY,
  DYNAMIC_DESTROY_PROTECTION,
  IMPERATIVE_ACTION_TRIGGER,
  NATIVE_SOURCE,
} from "#app/mcp/terraform/nativeRules";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";

// --- imperative side-effects (action blocks + action_trigger) ----------------

export interface ActionTriggerSite {
  /** the resource the trigger hangs off, `<type>.<name>`. */
  resourceAddress: string;
  /** 1-based line of the `action_trigger` block. */
  line: number;
  /** lifecycle events the trigger fires on, as written (`after_create`, …). */
  events: string[];
  /** the action references invoked, as written (`action.aws_lambda_invoke.x`). */
  actions: string[];
  /** true when the trigger is conditional — the side-effect may or may not run,
   *  which is strictly harder to reason about, not easier. */
  conditional: boolean;
}

/** Split an HCL list literal's elements. Tolerant: an unbracketed or multi-line
 *  value yields whatever elements are recognisable, and an unrecognisable one
 *  yields none — the finding still fires on the trigger itself. */
function listElements(raw: string): string[] {
  const v = stripTrailingComment(raw);
  const inner = v.startsWith("[") ? v.slice(1, v.endsWith("]") ? -1 : undefined) : v;
  return inner
    .split(",")
    .map((s) => s.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
}

/**
 * Every `lifecycle { action_trigger { … } }` in `hcl`, with the resource it
 * belongs to. Walks resource → lifecycle → action_trigger explicitly rather than
 * matching `action_trigger` anywhere, so a same-named argument elsewhere can't
 * fabricate a governance finding.
 */
export function findActionTriggers(hcl: string): ActionTriggerSite[] {
  const out: ActionTriggerSite[] = [];
  for (const resource of parseBlocks(hcl, ["resource"])) {
    const [type = "", name = ""] = resource.labels;
    for (const lifecycle of parseBlocks(resource.body, ["lifecycle"])) {
      const lifecycleBase = resource.bodyLine + lifecycle.bodyLine - 1;
      for (const trigger of parseBlocks(lifecycle.body, ["action_trigger"])) {
        const args = topLevelAssignments(trigger.body);
        const get = (key: string): string | undefined => args.find((a) => a.name === key)?.value;
        out.push({
          resourceAddress: `${type}.${name}`,
          line: lifecycleBase + trigger.line - 1,
          events: listElements(get("events") ?? ""),
          actions: listElements(get("actions") ?? ""),
          // the docs spell it both ways across pages; accept either rather than
          // silently mis-report a conditional trigger as unconditional.
          conditional: get("condition") !== undefined || get("conditions") !== undefined,
        });
      }
    }
  }
  return out;
}

/** Declared `action "<type>" "<name>" {}` blocks — the definitions the triggers
 *  reference. Reported as inventory, never as a finding: declaring an action is
 *  inert; only invoking one from a lifecycle event has an effect. The two-label
 *  guard keeps unlabelled `action {}` blocks nested inside resource bodies
 *  (aws_wafv2_web_acl rules, for one) out of the inventory. */
export function findActionDeclarations(hcl: string): { address: string; line: number }[] {
  return parseBlocks(hcl, ["action"])
    .filter((b) => b.labels.length === 2)
    .map((b) => ({
      address: `action.${b.labels[0] ?? ""}.${b.labels[1] ?? ""}`,
      line: b.line,
    }));
}

export function actionTriggersToConcerns(sites: ActionTriggerSite[], file: string): Concern[] {
  return sites.map((site) =>
    buildConcern({
      source: NATIVE_SOURCE,
      rule: IMPERATIVE_ACTION_TRIGGER,
      file,
      line: site.line,
      severity: BAND_SEVERITY["review-required"],
      category: "correctness",
      evidence:
        `${site.resourceAddress}: an apply invokes ${site.actions.length || "one or more"} provider ` +
        `action(s) on ${site.events.join(", ") || "a lifecycle event"}` +
        (site.conditional ? ", conditionally" : "") +
        (site.actions.length ? ` — ${site.actions.join(", ")}` : "") +
        ". The side-effect is outside the resource graph and leaves no record in state",
      remediation_hint:
        "Not a defect to fix — a change to record. Confirm the invoked action is covered by your change " +
        "approval process, that its effect is idempotent (Terraform will re-run it on the next matching " +
        "event), and that whoever reads the plan knows the apply does more than the plan shows.",
    }),
  );
}

// --- input-bound destroy protection (OpenTofu dynamic prevent_destroy) -------

/**
 * Resource types whose destruction loses data rather than just capacity. Only
 * these are worth an advisory: a dynamic `prevent_destroy` on a security group is
 * a deployment-shape choice, on a database it is the difference between an
 * environment teardown and an incident. Matched on TYPE SUFFIX so the list stays
 * provider-agnostic (`aws_db_instance`, `azurerm_mssql_database`,
 * `google_sql_database_instance` all end in a stateful noun).
 */
const STATEFUL_TYPE_SIGNAL =
  /(?:^|_)(?:db|database|sql|instance|cluster|bucket|volume|disk|filesystem|file_system|table|vault|keyvault|key_vault|secret|snapshot|backup|registry|repository|share|queue|topic|stream|warehouse)$/;

export function isStatefulResourceType(resourceType: string): boolean {
  return STATEFUL_TYPE_SIGNAL.test(resourceType);
}

/** `true` / `false` — the only values standard Terraform accepts for
 *  `prevent_destroy`. Anything else is an expression whose value we cannot know. */
function isBooleanLiteral(value: string): boolean {
  const v = stripTrailingComment(value);
  return v === "true" || v === "false";
}

export interface DynamicDestroyProtectionSite {
  resourceAddress: string;
  resourceType: string;
  /** 1-based line of the `prevent_destroy` assignment. */
  line: number;
  /** the expression as written, e.g. `var.protect`. */
  expression: string;
}

/**
 * Every `prevent_destroy` on a STATEFUL resource whose value is an expression
 * rather than a literal. A literal `true` or `false` is decidable from the code
 * and reported by nobody here; a non-stateful resource is out of scope by design.
 */
export function findDynamicDestroyProtection(hcl: string): DynamicDestroyProtectionSite[] {
  const out: DynamicDestroyProtectionSite[] = [];
  for (const resource of parseBlocks(hcl, ["resource"])) {
    const [type = "", name = ""] = resource.labels;
    if (!isStatefulResourceType(type)) continue;
    for (const lifecycle of parseBlocks(resource.body, ["lifecycle"])) {
      const lifecycleBase = resource.bodyLine + lifecycle.bodyLine - 1;
      for (const a of topLevelAssignments(lifecycle.body)) {
        if (a.name !== "prevent_destroy" || isBooleanLiteral(a.value)) continue;
        out.push({
          resourceAddress: `${type}.${name}`,
          resourceType: type,
          line: lifecycleBase + a.bodyLine - 1,
          expression: stripTrailingComment(a.value),
        });
      }
    }
  }
  return out;
}

export function dynamicDestroyProtectionToConcerns(
  sites: DynamicDestroyProtectionSite[],
  file: string,
): Concern[] {
  return sites.map((site) =>
    buildConcern({
      source: NATIVE_SOURCE,
      rule: DYNAMIC_DESTROY_PROTECTION,
      file,
      line: site.line,
      severity: BAND_SEVERITY.advisory,
      category: "correctness",
      evidence:
        `${site.resourceAddress} is stateful and its destroy protection is bound to \`${site.expression}\` ` +
        "— whether a destroy is blocked depends on plan-time input, so it cannot be determined from code",
      remediation_hint:
        "Legitimate for multi-environment stacks (protect production, not ephemeral environments) and " +
        "reported as advisory for exactly that reason. If this resource should always be protected, a " +
        "literal `prevent_destroy = true` makes the guarantee readable from the code; if it varies, record " +
        "which environments resolve it to true so the protection claim is auditable.",
    }),
  );
}

// --- combined pack ------------------------------------------------------------

export interface GovernanceScan {
  concerns: Concern[];
  /** action declarations found — inventory for the run summary, not findings. */
  actionDeclarations: { address: string; line: number; file: string }[];
}

/** Both governance rules over one file's HCL. Pure. */
export function scanGovernanceFile(hcl: string, file: string): GovernanceScan {
  return {
    concerns: [
      ...actionTriggersToConcerns(findActionTriggers(hcl), file),
      ...dynamicDestroyProtectionToConcerns(findDynamicDestroyProtection(hcl), file),
    ],
    actionDeclarations: findActionDeclarations(hcl).map((d) => ({ ...d, file })),
  };
}
