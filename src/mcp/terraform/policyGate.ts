import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir as osTmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  authoredRuleId,
  evaluateSpec,
  type PolicyRuleSpec,
  validateSpec,
} from "@infraweaver-io/policy-spec/spec";
import type { LocalToolContext } from "#app/mcp/localContext";
import { walkFilesBySuffix, walkTfFiles } from "#app/mcp/modules";
import {
  DEFAULT_POLICY_DIRS,
  PLAN_JSON_NAMES,
  type PolicyResult,
  runConftest,
} from "#app/mcp/policy";
import {
  isStringLiteral,
  parseBlocks,
  stripTrailingComment,
  topLevelEntries,
} from "#app/mcp/terraform/hcl";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { run } from "#app/mcp/terraform/subprocess";
import { log } from "#app/utils/cli";
import { readTreeAtBaseRef, resolveBaseCommitRef, showAtRef } from "#app/utils/config/baseRefRead";

/**
 * The policy gate: the org's approved Cloud rules and the repo's own Rego,
 * evaluated by the ENGINE before the agent starts, so the `policy-gate` verdict
 * is computed in code rather than reported by the model.
 *
 * Credential-free by construction. The engine never runs a plan for this:
 *
 *   - when a workflow step already left a plan JSON in the workspace, both the
 *     Cloud rules and the repo Rego are judged against it — the Cloud rules the
 *     way the Rego the Cloud commits for them judges it (`resource_changes`,
 *     create/update only, `change.after`);
 *   - otherwise the Cloud rules are judged against the LITERAL values written in
 *     the `.tf` files, for the resource blocks the change adds or modifies (the
 *     static stand-in for a plan's create/update set — see `resourceChangeScope`).
 *     A value that is a variable, an expression or a `dynamic` block cannot be
 *     known without a plan, so that pair is INCONCLUSIVE — never a pass. The
 *     repo Rego targets plan JSON and is inconclusive without one.
 *
 * Nothing a pull request commits can loosen its own verdict: the Rego comes from
 * the base ref, and a plan JSON committed to the repository is ignored.
 */

export interface RuleOutcome {
  rule_id: string;
  severity: PolicyRuleSpec["severity"];
  message: string;
  /** `type.name` (static) or the plan address. */
  resource: string;
  /** repo-relative file, when judged from configuration. */
  file?: string;
  line?: number;
  reason: string;
}

export interface PolicyGateResult {
  verdict: "pass" | "fail" | "inconclusive";
  /** Cloud rules and repo Rego, both judged. */
  violations: RuleOutcome[];
  inconclusive: RuleOutcome[];
  /** what the Cloud rules were judged against, when any were delivered. */
  cloudSource?: "plan" | "static";
  /** the repo Rego's conftest result, or why it could not run. */
  repo?: { passed: boolean; failures: number } | { skipped: string };
  /** what the run log should say: base-ref overrides, ignored inputs, scope. */
  notes: string[];
}

// ── Cloud rules ─────────────────────────────────────────────────────────────

/** Validate the untrusted Cloud blob. A rule that fails validation cannot be
 *  enforced, which is reported as inconclusive rather than dropped silently —
 *  an approved rule vanishing would read as a pass. */
export function coercePolicyRules(raw: unknown[]): {
  rules: PolicyRuleSpec[];
  rejected: { id: string; reason: string }[];
} {
  const rules: PolicyRuleSpec[] = [];
  const rejected: { id: string; reason: string }[] = [];
  for (const item of raw) {
    const id =
      item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string"
        ? (item as { id: string }).id
        : "(unnamed)";
    let errors: string[];
    try {
      errors =
        item && typeof item === "object" ? validateSpec(item as PolicyRuleSpec) : ["not an object"];
    } catch (error) {
      errors = [String(error)];
    }
    if (errors.length > 0) rejected.push({ id, reason: errors.join("; ") });
    else rules.push(item as PolicyRuleSpec);
  }
  return { rules, rejected };
}

/** A value that cannot be known from configuration alone. */
const UNKNOWN: unique symbol = Symbol("unknown");

function isScalar(v: unknown): boolean {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

/** A right-hand side as a value, UNKNOWN when it is anything but a literal, or
 *  undefined for `null` (Terraform treats an explicit null as unset). */
function literalValue(raw: string): unknown {
  const v = stripTrailingComment(raw);
  if (v === "true") return true;
  if (v === "false") return false;
  if (v === "null") return undefined;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (isStringLiteral(v)) {
    if (v.includes("%{")) return UNKNOWN;
    try {
      return JSON.parse(v);
    } catch {
      return UNKNOWN;
    }
  }
  if (v.startsWith("[") && !/[$%]\{/.test(v)) {
    try {
      const list = JSON.parse(v.replace(/,\s*\]$/, "]"));
      if (Array.isArray(list) && list.every(isScalar)) return list;
    } catch {}
    return UNKNOWN;
  }
  if (v.startsWith("{")) return objectLiteral(v);
  return UNKNOWN;
}

const OBJECT_LINE = /^(?:"([^"\\]+)"|([A-Za-z_][A-Za-z0-9_-]*))\s*[=:]\s*(.+?),?$/;

/** A multi-line `{ key = literal }` map (the `tags` shape). Every line must be
 *  one readable `key = literal`, else the whole map is UNKNOWN — reading half a
 *  map would make a key that IS set look absent. */
function objectLiteral(v: string): unknown {
  const lines = v
    .slice(1, -1)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#") && !l.startsWith("//"));
  if (!v.includes("\n") && lines.length > 0) return UNKNOWN;
  const out: Record<string, unknown> = {};
  for (const line of lines) {
    const m = OBJECT_LINE.exec(line);
    if (!m) return UNKNOWN;
    const value = literalValue(m[3] ?? "");
    if (value !== undefined) out[(m[1] ?? m[2]) as string] = value;
  }
  return out;
}

/** A block body as the values object a plan would carry for it, with UNKNOWN
 *  wherever configuration alone cannot say. Repeated nested blocks become a
 *  list, which `resolvePath` flattens exactly as it flattens a plan's. */
export function staticValues(body: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const e of topLevelEntries(body)) {
    if (out[e.name] === UNKNOWN) continue;
    if (!e.complete || e.kind === "dynamic") {
      out[e.name] = UNKNOWN;
      continue;
    }
    if (e.kind === "attr") {
      const value = literalValue(e.value ?? "");
      if (value !== undefined) out[e.name] = value;
      continue;
    }
    const child = staticValues(e.value ?? "");
    const prev = out[e.name];
    out[e.name] =
      prev === undefined ? child : Array.isArray(prev) ? [...prev, child] : [prev, child];
  }
  return out;
}

/** Does resolving `path` against `root` touch an UNKNOWN? Walks the same way
 *  `resolvePath` does — arrays contribute each element as a candidate parent —
 *  so an UNKNOWN is found exactly where the evaluator would have read it. */
function touchesUnknown(root: unknown, path: string): boolean {
  let parents: unknown[] = [root];
  for (const seg of path.split(".")) {
    const next: unknown[] = [];
    for (const p of parents.flatMap((x) => (Array.isArray(x) ? x : [x]))) {
      if (p === UNKNOWN) return true;
      if (p && typeof p === "object") {
        const v = (p as Record<string, unknown>)[seg];
        if (v === UNKNOWN) return true;
        if (v !== undefined) next.push(v);
      }
    }
    parents = next;
  }
  return parents.flatMap((x) => (Array.isArray(x) ? x : [x])).some((v) => v === UNKNOWN);
}

function outcome(spec: PolicyRuleSpec, resource: string, reason: string): RuleOutcome {
  return {
    rule_id: authoredRuleId(spec.id),
    severity: spec.severity,
    message: spec.message,
    resource,
    reason,
  };
}

/**
 * Which resource blocks the static path judges.
 *
 * A plan judges only what it would create or update, and so does the Rego the
 * Cloud emits — an unchanged resource "has already been judged". The static
 * stand-in for that set is the resource blocks ADDED or CHANGED against the
 * PR's base (merge-base to working tree). Where there is no change set to mirror
 * — not a pull request, or the base can't be read — every resource is judged,
 * which is stricter, never looser, and is said in the result.
 */
export type ChangeScope =
  | { kind: "all"; reason: string }
  | {
      kind: "changed";
      isChanged: (rel: string, type: string, name: string, body: string) => boolean;
    };

const normalizeBody = (body: string): string => body.replace(/\s+/g, " ").trim();
const posix = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");
const dirOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ".");

export function resourceChangeScope(cwd: string, baseRef: string | undefined): ChangeScope {
  if (!baseRef) return { kind: "all", reason: "not a pull request — every resource is judged" };
  const ref = resolveBaseCommitRef(cwd, baseRef);
  if (!ref) {
    return {
      kind: "all",
      reason: `could not read the base ref (${baseRef}) — every resource is judged; \`fetch-depth: 0\` narrows this to the change`,
    };
  }
  const mergeBase = run("git", ["merge-base", ref, "HEAD"], cwd);
  const from = mergeBase.status === 0 && mergeBase.stdout.trim() ? mergeBase.stdout.trim() : ref;
  // -z: NUL-separated and never quoted, so an unusual path can't be misread.
  const diff = run("git", ["diff", "--name-status", "-M", "-z", "--relative", from], cwd);
  if (diff.status !== 0) {
    return { kind: "all", reason: "could not diff against the base — every resource is judged" };
  }
  const changedFiles = new Set<string>();
  const basePaths: string[] = [];
  const fields = diff.stdout.split("\0");
  for (let i = 0; i < fields.length; ) {
    const status = fields[i++] ?? "";
    if (!status) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = fields[i++] ?? "";
      const newPath = fields[i++] ?? "";
      if (status.startsWith("R")) basePaths.push(posix(oldPath));
      changedFiles.add(posix(newPath));
    } else {
      const path = posix(fields[i++] ?? "");
      if (status !== "A") basePaths.push(path);
      if (status !== "D") changedFiles.add(path);
    }
  }
  // a .tf file the setup step generated is part of the tree the scanners read.
  const untracked = run("git", ["ls-files", "--others", "--exclude-standard", "-z"], cwd);
  if (untracked.status === 0) {
    for (const p of untracked.stdout.split("\0").filter(Boolean)) changedFiles.add(posix(p));
  }

  // every resource the base had in the files that changed, keyed by module
  // directory + address, so a block MOVED between files is not read as new.
  const baseBodies = new Map<string, string>();
  for (const path of basePaths.filter((p) => p.endsWith(".tf"))) {
    const raw = showAtRef(cwd, from, `./${path}`);
    if (raw === null) continue;
    for (const block of parseBlocks(raw, ["resource"])) {
      const [type, name] = block.labels;
      if (type && name) baseBodies.set(`${dirOf(path)}|${type}.${name}`, normalizeBody(block.body));
    }
  }
  return {
    kind: "changed",
    isChanged: (rel, type, name, body) => {
      const path = posix(rel);
      if (!changedFiles.has(path)) return false;
      const base = baseBodies.get(`${dirOf(path)}|${type}.${name}`);
      return base === undefined || base !== normalizeBody(body);
    },
  };
}

/** Judge every rule against the matching resource blocks in the `.tf` files
 *  that `scope` admits. */
export function evaluateRulesStatically(
  cwd: string,
  rules: PolicyRuleSpec[],
  scope: ChangeScope = { kind: "all", reason: "" },
): { violations: RuleOutcome[]; inconclusive: RuleOutcome[] } {
  const violations: RuleOutcome[] = [];
  const inconclusive: RuleOutcome[] = [];
  const types = new Set(rules.map((r) => r.resource_type));
  for (const rel of walkTfFiles(cwd)) {
    let text: string;
    try {
      text = readFileSync(join(cwd, rel), "utf-8");
    } catch {
      continue;
    }
    for (const block of parseBlocks(text, ["resource"])) {
      const [type, name] = block.labels;
      if (!type || !name || !types.has(type)) continue;
      if (scope.kind === "changed" && !scope.isChanged(rel, type, name, block.body)) continue;
      const values = staticValues(block.body);
      // `count = 0` is a resource that will not exist; a plan never judges it.
      if (values.count === 0) continue;
      const where = { file: posix(rel), line: block.line };
      for (const spec of rules) {
        if (spec.resource_type !== type) continue;
        const resource = `${type}.${name}`;
        if (touchesUnknown(values, spec.attribute)) {
          inconclusive.push({
            ...outcome(
              spec,
              resource,
              `\`${spec.attribute}\` is not a literal in the configuration (a variable, expression or dynamic block) — it needs a plan to judge`,
            ),
            ...where,
          });
          continue;
        }
        const verdict = evaluateSpec(spec, values);
        if (verdict.violates)
          violations.push({ ...outcome(spec, resource, verdict.reason), ...where });
      }
    }
  }
  return { violations, inconclusive };
}

interface PlanResourceChange {
  address?: string;
  type?: string;
  change?: { actions?: string[]; after?: unknown };
}

/** Judge every rule against a plan JSON the way the Cloud-emitted Rego does. */
export function evaluateRulesAgainstPlan(
  plan: { resource_changes?: PlanResourceChange[] },
  rules: PolicyRuleSpec[],
): RuleOutcome[] {
  const violations: RuleOutcome[] = [];
  for (const rc of plan.resource_changes ?? []) {
    const actions = rc.change?.actions ?? [];
    if (!actions.some((a) => a === "create" || a === "update")) continue;
    for (const spec of rules) {
      if (spec.resource_type !== rc.type) continue;
      const verdict = evaluateSpec(spec, rc.change?.after ?? {});
      if (verdict.violates) {
        violations.push(outcome(spec, rc.address ?? `${rc.type}`, verdict.reason));
      }
    }
  }
  return violations;
}

// ── the gate ────────────────────────────────────────────────────────────────

/** The first conventional policy directory under `root` that holds Rego — a
 *  `policies/` of IAM JSON documents is common in Terraform repos and is not a
 *  policy set. Returned relative to `root`. */
function regoDirIn(root: string): string | null {
  for (const dir of DEFAULT_POLICY_DIRS) {
    const abs = join(root, dir);
    if (existsSync(abs) && walkFilesBySuffix(abs, ".rego").length > 0) return dir;
  }
  return null;
}

/**
 * The Rego policy set that APPLIES to this run. On a pull request it is the BASE
 * ref's, materialized into `tmpdir`: the policy is the gate, and a PR that edits
 * or deletes a rule would otherwise pass the gate reviewing it. Same rule and the
 * same honest degrade as the suppression policy (see `baseRefConfig.ts`).
 */
function resolveRepoPolicyDir(
  cwd: string,
  baseRef: string | undefined,
  tmpdir: string | undefined,
  notes: string[],
): string | null {
  const head = regoDirIn(cwd);
  if (!baseRef) return head ? join(cwd, head) : null;
  for (const dir of DEFAULT_POLICY_DIRS) {
    const tree = readTreeAtBaseRef(cwd, baseRef, dir);
    if (tree.kind === "unavailable") {
      if (head) {
        notes.push(
          `could not read the base ref (${baseRef}) to resolve the Rego policy — using this ref's ` +
            `${head}/. A shallow clone causes this; \`fetch-depth: 0\` restores the check.`,
        );
      }
      return head ? join(cwd, head) : null;
    }
    if (!tree.files.some((f) => f.path.endsWith(".rego"))) continue;
    const root = mkdtempSync(join(tmpdir ?? osTmpdir(), "policy-base-"));
    for (const f of tree.files) {
      mkdirSync(dirname(join(root, f.path)), { recursive: true });
      writeFileSync(join(root, f.path), f.raw);
    }
    const same =
      head === dir &&
      readdirSync(join(cwd, dir), { recursive: true, withFileTypes: true }).filter((e) =>
        e.isFile(),
      ).length === tree.files.length &&
      tree.files.every((f) => {
        try {
          return readFileSync(join(cwd, f.path), "utf-8") === f.raw;
        } catch {
          return false;
        }
      });
    if (!same) {
      notes.push(
        `the Rego policy differs from the base ref (${tree.ref}) — applying the BASE ${dir}/ so ` +
          "this change cannot relax the policy reviewing it. It takes effect once merged.",
      );
    }
    return join(root, dir);
  }
  if (head) {
    notes.push(
      `the base ref has no Rego policy set — this change's ${head}/ applies once merged, not to ` +
        "the change that adds it.",
    );
  }
  return null;
}

/** A plan JSON a workflow step left in the workspace. One COMMITTED to the
 *  repository is refused: a PR could otherwise supply its own "plan" that passes
 *  every rule, and the gate would judge that instead of the configuration. */
function findWorkflowPlanJson(cwd: string, notes: string[]): string | null {
  for (const name of PLAN_JSON_NAMES) {
    const abs = join(cwd, name);
    if (!existsSync(abs)) continue;
    if (run("git", ["ls-files", "--error-unmatch", "--", name], cwd).status === 0) {
      notes.push(
        `${name} is committed to the repository — ignored; only a plan the workflow produced is judged`,
      );
      continue;
    }
    return abs;
  }
  return null;
}

/**
 * Evaluate both policy sources. Returns undefined when neither is configured —
 * no approved Cloud rules and no policy directory — so the outputs stay unset
 * rather than reading "pass" for a repo that has no policy at all.
 */
export function evaluatePolicyGate(
  cwd: string,
  rawRules: unknown[],
  opts: {
    /** the PR's base branch (`GITHUB_BASE_REF`); undefined on a non-PR run. */
    baseRef?: string | undefined;
    /** where the base ref's policy set is materialized. */
    tmpdir?: string | undefined;
    conftest?: typeof runConftest;
  } = {},
): PolicyGateResult | undefined {
  const notes: string[] = [];
  const { rules, rejected } = coercePolicyRules(rawRules);
  const policyDir = resolveRepoPolicyDir(cwd, opts.baseRef, opts.tmpdir, notes);
  if (rules.length === 0 && rejected.length === 0 && !policyDir) {
    for (const n of notes) log.warning(`» policy gate: ${n}`);
    return undefined;
  }

  const planPath = findWorkflowPlanJson(cwd, notes);
  let plan: { resource_changes?: PlanResourceChange[] } | undefined;
  if (planPath) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(planPath, "utf-8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        plan = parsed as { resource_changes?: PlanResourceChange[] };
      }
    } catch {}
    if (!plan) notes.push(`${planPath} is not a readable plan JSON — ignored`);
  }

  const violations: RuleOutcome[] = [];
  const inconclusive: RuleOutcome[] = rejected.map((r) => ({
    rule_id: authoredRuleId(r.id),
    severity: "high",
    message: "approved Cloud rule could not be read",
    resource: "(rule)",
    reason: r.reason,
  }));

  let cloudSource: PolicyGateResult["cloudSource"];
  if (rules.length > 0) {
    if (plan) {
      cloudSource = "plan";
      violations.push(...evaluateRulesAgainstPlan(plan, rules));
    } else {
      cloudSource = "static";
      const scope = resourceChangeScope(cwd, opts.baseRef);
      if (scope.kind === "all") notes.push(`Cloud rules: ${scope.reason}`);
      const judged = evaluateRulesStatically(cwd, rules, scope);
      violations.push(...judged.violations);
      inconclusive.push(...judged.inconclusive);
    }
  }

  let repo: PolicyGateResult["repo"];
  let repoInconclusive = false;
  if (policyDir) {
    if (!planPath || !plan) {
      repo = {
        skipped: "no plan JSON from the workflow in the workspace (plan.json / tfplan.json)",
      };
      repoInconclusive = true;
    } else {
      const result = (opts.conftest ?? runConftest)(cwd, policyDir, planPath);
      if (result.ok) {
        repo = { passed: result.result.passed, failures: result.result.failures.length };
        violations.push(...repoViolations(result.result));
      } else {
        repo = { skipped: result.message };
        repoInconclusive = true;
      }
    }
  }

  const verdict =
    violations.length > 0
      ? "fail"
      : inconclusive.length > 0 || repoInconclusive
        ? "inconclusive"
        : "pass";
  return {
    verdict,
    violations,
    inconclusive,
    notes,
    ...(cloudSource ? { cloudSource } : {}),
    ...(repo ? { repo } : {}),
  };
}

function repoViolations(result: PolicyResult): RuleOutcome[] {
  return result.failures.map((f) => ({
    rule_id: "repo-policy",
    severity: "high",
    message: f.msg,
    resource: f.file,
    reason: f.msg,
  }));
}

/** Record the policy gate on the session. Never throws: a failure leaves the
 *  outputs unset, which a workflow can tell apart from a pass. */
export function capturePolicyGate(ctx: LocalToolContext): void {
  const session = scanSessionOf(ctx.toolState);
  try {
    const result = evaluatePolicyGate(ctx.payload.cwd ?? process.cwd(), session.policyRules ?? [], {
      baseRef: process.env.GITHUB_BASE_REF?.trim() || undefined,
      tmpdir: ctx.tmpdir,
    });
    if (!result) return;
    session.policyGate = result;
    for (const n of result.notes) log.warning(`» policy gate: ${n}`);
    log.info(
      `» policy gate: ${result.verdict.toUpperCase()} — ${result.violations.length} violation(s), ` +
        `${result.inconclusive.length} inconclusive` +
        (result.cloudSource ? ` (Cloud rules judged from ${result.cloudSource})` : ""),
    );
  } catch (error) {
    log.warning(`» policy gate: evaluation failed, policy-* outputs will be unset — ${error}`);
  }
}
