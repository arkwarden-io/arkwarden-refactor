import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir as osTmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import {
  authoredRuleId,
  evaluateSpec,
  type PolicyRuleSpec,
  validateSpec,
} from "@infraweaver-io/policy-spec/spec";
import { PRODUCT_NAME } from "#app/brand";
import type { LocalToolContext } from "#app/mcp/localContext";
import {
  classifyModuleSource,
  walkFilesBySuffix,
  walkFilesBySuffixDetailed,
} from "#app/mcp/modules";
import {
  DEFAULT_POLICY_DIRS,
  PLAN_JSON_NAMES,
  type PolicyResult,
  runConftest,
} from "#app/mcp/policy";
import {
  isStringLiteral,
  parseBlocks,
  skipNonCode,
  stripTrailingComment,
  topLevelEntries,
} from "#app/mcp/terraform/hcl";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { run } from "#app/mcp/terraform/subprocess";
import { log } from "#app/utils/cli";
import {
  readFileAtBaseRef,
  readTreeAtBaseRef,
  resolveBaseCommitRef,
  showAtRef,
} from "#app/utils/config/baseRefRead";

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
      // validateSpec does not check these, and an unset `when_absent` would be
      // read as "compliant" — the looser answer, decided by omission.
      const spec = item as Partial<PolicyRuleSpec>;
      if (spec.when_absent !== "violation" && spec.when_absent !== "compliant") {
        errors.push(`when_absent '${String(spec.when_absent)}' must be 'violation' or 'compliant'`);
      }
      if (Array.isArray(spec.value) && !spec.value.every(isScalar)) {
        errors.push("a list value may hold only strings, numbers and booleans");
      }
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
  // A multi-line value is a map or list whose comments sit on their own lines;
  // stripping "the trailing comment" of the whole value would cut it at the first
  // `#` and silently drop every key after it. objectLiteral strips per line.
  const v = raw.includes("\n") ? raw.trim() : stripTrailingComment(raw);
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
    // per line, so a comment ends only its own line (a `#` inside a quoted
    // value is kept — stripTrailingComment skips strings).
    .map((l) => stripTrailingComment(l.trim()))
    .filter((l) => l !== "");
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

/** True when `body` carries a `/* … *\/` comment as CODE — a `/*` inside a
 *  string, heredoc or line comment (an ARN glob like `"arn:aws:s3:::b/*"` is
 *  everyday Terraform) is not one. */
function hasBlockComment(body: string): boolean {
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "/" && body[i + 1] === "*") return true;
    if (ch === '"' || ch === "#" || ch === "<" || ch === "/") {
      const span = skipNonCode(body, i);
      if (span) i = span.end;
    }
  }
  return false;
}

/** A resource body's values, or UNKNOWN for the whole block when it carries a
 *  `/* … *\/` comment: the entry walker does not resume a statement after one,
 *  so an attribute behind it would read as absent rather than unknown. */
function resourceValues(body: string): unknown {
  return hasBlockComment(body) ? UNKNOWN : staticValues(body);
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
 * Which blocks the static path judges.
 *
 * A plan judges only what it would create or update, and so does the Rego the
 * Cloud emits — an unchanged resource "has already been judged". The static
 * stand-in for that set is the blocks ADDED or CHANGED against the PR's base
 * (merge-base to working tree). Where there is no change set to mirror — not a
 * pull request, or the base can't be read — every block is judged, which is
 * stricter, never looser, and is said in the result.
 *
 * A block's text is not the whole of its value: `acl = var.acl` changes when the
 * variable's default, a `.tfvars`, a local or a module input changes, none of
 * which is in the block. So `terraformChanged` records whether the change touched
 * ANY Terraform input, and an unchanged block whose judged path is not a literal
 * is then inconclusive rather than skipped.
 */
export type ChangeScope =
  | { kind: "all"; reason: string }
  | {
      kind: "changed";
      terraformChanged: boolean;
      isChanged: (rel: string, key: string, body: string) => boolean;
    };

const normalizeBody = (body: string): string => body.replace(/\s+/g, " ").trim();
const posix = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");
const dirOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ".");
/** every file Terraform/OpenTofu reads configuration or variable values from. */
const TERRAFORM_INPUT = /\.(tf|tofu|tfvars)(\.json)?$/;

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
  // a file the setup step generated is part of the tree the scanners read.
  const untracked = run("git", ["ls-files", "--others", "--exclude-standard", "-z"], cwd);
  if (untracked.status === 0) {
    for (const p of untracked.stdout.split("\0").filter(Boolean)) changedFiles.add(posix(p));
  }
  const terraformChanged = [...changedFiles, ...basePaths].some((p) => TERRAFORM_INPUT.test(p));

  // every block the base had in the files that changed, keyed by module
  // directory + address, so a block MOVED between files is not read as new.
  const baseBodies = new Map<string, string>();
  for (const path of basePaths.filter((p) => p.endsWith(".tf"))) {
    const raw = showAtRef(cwd, from, `./${path}`);
    if (raw === null) continue;
    for (const block of parseBlocks(raw, ["resource", "module"])) {
      baseBodies.set(`${dirOf(path)}|${blockKey(block)}`, normalizeBody(block.body));
    }
  }
  return {
    kind: "changed",
    terraformChanged,
    isChanged: (rel, key, body) => {
      const path = posix(rel);
      if (!changedFiles.has(path)) return false;
      const base = baseBodies.get(`${dirOf(path)}|${key}`);
      return base === undefined || base !== normalizeBody(body);
    },
  };
}

/** `resource.aws_s3_bucket.b` / `module.b` — a block's identity within its module. */
function blockKey(block: { keyword: string; labels: string[] }): string {
  return [block.keyword, ...block.labels].join(".");
}

/** A `resource` or `module` header whose first label is NOT quoted. Valid HCL,
 *  but `parseBlocks` reads quoted labels only, so such a block would be invisible
 *  — and an invisible violation is a pass. */
const UNQUOTED_BLOCK = /(?:^|\n)[ \t]*(?:resource|module)[ \t]+[A-Za-z_][A-Za-z0-9_-]*[ \t{]/;

/** A local module path; anything else (registry, git, http, s3) is code this
 *  walker never sees. */
const isLocalSource = (source: unknown): boolean =>
  typeof source === "string" && classifyModuleSource(source) === "local";

/** Judge every rule against the matching resource blocks in the configuration
 *  that `scope` admits — and report, as inconclusive, everything the static
 *  path cannot see. A plan sees all of it; configuration alone does not. */
export function evaluateRulesStatically(
  cwd: string,
  rules: PolicyRuleSpec[],
  scope: ChangeScope = { kind: "all", reason: "" },
): { violations: RuleOutcome[]; inconclusive: RuleOutcome[] } {
  const violations: RuleOutcome[] = [];
  const inconclusive: RuleOutcome[] = [];
  /** something the static path cannot read — relevant only when it can have
   *  changed: always on a full judgement, on a PR only if Terraform changed. */
  const blindSpotMatters = scope.kind === "all" || scope.terraformChanged;
  const blind = (resource: string, reason: string, where: { file?: string; line?: number } = {}) =>
    inconclusive.push({
      rule_id: "(all rules)",
      severity: "high",
      message: "the policy gate cannot judge this without a plan",
      resource,
      reason,
      ...where,
    });

  const walk = walkFilesBySuffixDetailed(cwd, ".tf");
  if (walk.truncated && blindSpotMatters) {
    blind(
      "(configuration)",
      "the file walk stopped at its depth or file cap — some .tf files were not read",
    );
  }
  if (blindSpotMatters) {
    for (const suffix of [".tf.json", ".tofu", ".tofu.json"]) {
      for (const rel of walkFilesBySuffixDetailed(cwd, suffix).files) {
        blind(posix(rel), `${suffix} configuration is not read by the static path`, {
          file: posix(rel),
        });
      }
    }
  }

  const types = new Set(rules.map((r) => r.resource_type));
  for (const rel of walk.files) {
    let text: string;
    try {
      text = readFileSync(join(cwd, rel), "utf-8");
    } catch {
      continue;
    }
    const file = posix(rel);
    if (blindSpotMatters && UNQUOTED_BLOCK.test(text)) {
      blind(
        file,
        "a resource or module block with an unquoted label is not read by the static path",
        {
          file,
        },
      );
    }

    for (const block of parseBlocks(text, ["module"])) {
      const values = resourceValues(block.body);
      const source = values !== UNKNOWN ? (values as Record<string, unknown>).source : UNKNOWN;
      if (isLocalSource(source)) continue; // its resources are walked where they live
      const changed = scope.kind === "all" || scope.isChanged(rel, blockKey(block), block.body);
      if (changed || scope.terraformChanged) {
        blind(
          `module.${block.labels[0] ?? "?"}`,
          "a registry or remote module's resources cannot be read without a plan",
          {
            file,
            line: block.line,
          },
        );
      }
    }

    for (const block of parseBlocks(text, ["resource"])) {
      const [type, name] = block.labels;
      if (!type || !name || !types.has(type)) continue;
      const values = resourceValues(block.body);
      // `count = 0` is a resource that will not exist; a plan never judges it.
      if (values !== UNKNOWN && (values as Record<string, unknown>).count === 0) continue;
      const changed = scope.kind === "all" || scope.isChanged(rel, blockKey(block), block.body);
      const where = { file, line: block.line };
      const resource = `${type}.${name}`;
      for (const spec of rules) {
        if (spec.resource_type !== type) continue;
        if (touchesUnknown(values, spec.attribute)) {
          // unchanged text, but the value comes from outside the block — it can
          // still have changed if any Terraform input did.
          if (!changed && !scope.terraformChanged) continue;
          inconclusive.push({
            ...outcome(
              spec,
              resource,
              `\`${spec.attribute}\` is not a literal in the configuration (a variable, expression, dynamic block or comment) — it needs a plan to judge`,
            ),
            ...where,
          });
          continue;
        }
        if (!changed) continue;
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
 * The Rego policy set that APPLIES to this run, and the directory conftest runs
 * in (it reads `conftest.toml` from there — namespace, data, parser — so that
 * file is part of the policy too). On a pull request both are the BASE ref's,
 * materialized into `tmpdir`: the policy is the gate, and a PR that edits or
 * deletes a rule, or points conftest at an empty namespace, would otherwise pass
 * the gate reviewing it. Same rule and the same honest degrade as the
 * suppression policy (see `baseRefConfig.ts`).
 */
function resolveRepoPolicy(
  cwd: string,
  baseRef: string | undefined,
  tmpdir: string | undefined,
  notes: string[],
): { policyDir: string; conftestCwd: string } | null {
  const head = regoDirIn(cwd);
  const headPolicy = head ? { policyDir: join(cwd, head), conftestCwd: cwd } : null;
  if (!baseRef) return headPolicy;
  for (const dir of DEFAULT_POLICY_DIRS) {
    const tree = readTreeAtBaseRef(cwd, baseRef, dir);
    if (tree.kind === "unavailable") {
      if (head) {
        notes.push(
          `could not read the base ref (${baseRef}) to resolve the Rego policy — using this ref's ` +
            `${head}/. A shallow clone causes this; \`fetch-depth: 0\` restores the check.`,
        );
      }
      return headPolicy;
    }
    if (!tree.files.some((f) => f.path.endsWith(".rego"))) continue;
    const root = mkdtempSync(join(tmpdir ?? osTmpdir(), "policy-base-"));
    for (const f of tree.files) {
      mkdirSync(dirname(join(root, f.path)), { recursive: true });
      writeFileSync(join(root, f.path), f.raw);
    }
    const toml = readFileAtBaseRef(cwd, baseRef, CONFTEST_CONFIG);
    if (toml.kind === "file") writeFileSync(join(root, CONFTEST_CONFIG), toml.raw);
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
    return { policyDir: join(root, dir), conftestCwd: root };
  }
  if (head) {
    notes.push(
      `the base ref has no Rego policy set — this change's ${head}/ applies once merged, not to ` +
        "the change that adds it.",
    );
  }
  return null;
}

const CONFTEST_CONFIG = "conftest.toml";

/**
 * Whether the policy's `conftest.toml` chooses the Rego namespaces itself
 * (a top-level `namespace` or `all-namespaces` key). conftest ranks a flag above
 * its config file, so passing `--all-namespaces` would silently override that
 * choice. A key under a `[table]` header is not conftest's, so it does not count.
 */
function conftestSelectsNamespaces(conftestCwd: string): boolean {
  let raw: string;
  try {
    raw = readFileSync(join(conftestCwd, CONFTEST_CONFIG), "utf-8");
  } catch {
    return false;
  }
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith("[")) return false;
    if (/^(["']?)(namespace|all-namespaces)\1\s*=/.test(t)) return true;
  }
  return false;
}

/**
 * A plan JSON a workflow step left in the workspace. One COMMITTED to the
 * repository is refused: a PR could otherwise supply its own "plan" that passes
 * every rule, and the gate would judge that instead of the configuration.
 *
 * Compared case-insensitively, because on a Windows or macOS runner a committed
 * `Plan.json` IS `plan.json`. And when git cannot answer (no `.git`, a dubious-
 * ownership refusal) the file is refused too: "could not tell" is not "untracked".
 */
function findWorkflowPlanJson(cwd: string, notes: string[]): string | null {
  const present = PLAN_JSON_NAMES.filter((name) => existsSync(join(cwd, name)));
  if (present.length === 0) return null;
  const listing = run("git", ["ls-files", "-z"], cwd);
  if (listing.status !== 0) {
    notes.push(
      `${present.join(", ")} ignored — git could not say whether it is committed, and only a plan the workflow produced is judged`,
    );
    return null;
  }
  const tracked = new Set(listing.stdout.split("\0").map((p) => posix(p).toLowerCase()));
  for (const name of present) {
    if (tracked.has(name.toLowerCase())) {
      notes.push(
        `${name} is committed to the repository — ignored; only a plan the workflow produced is judged`,
      );
      continue;
    }
    return join(cwd, name);
  }
  return null;
}

/** `terraform show -json` of a PLAN: a state or an arbitrary JSON document must
 *  not be judged as one (its missing `resource_changes` would read as "nothing
 *  to judge", i.e. a pass). */
function asPlan(doc: unknown): { resource_changes?: PlanResourceChange[] } | undefined {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return undefined;
  const d = doc as Record<string, unknown>;
  if (typeof d.format_version !== "string") return undefined;
  if (!d.planned_values || typeof d.planned_values !== "object") return undefined;
  if (d.resource_changes !== undefined && !Array.isArray(d.resource_changes)) return undefined;
  return d as { resource_changes?: PlanResourceChange[] };
}

/**
 * Evaluate both policy sources. Returns undefined when neither is configured —
 * no approved Cloud rules and no policy directory — so the outputs stay unset
 * rather than reading "pass" for a repo that has no policy at all.
 *
 * `rawRules` is null when the Cloud is configured but did not answer: the org's
 * rules are then UNKNOWN, which is inconclusive, never "no rules".
 */
export function evaluatePolicyGate(
  cwd: string,
  rawRules: unknown[] | null,
  opts: {
    /** the PR's base branch (`GITHUB_BASE_REF`); undefined on a non-PR run. */
    baseRef?: string | undefined;
    /** where the base ref's policy set is materialized. */
    tmpdir?: string | undefined;
    conftest?: typeof runConftest;
  } = {},
): PolicyGateResult | undefined {
  const notes: string[] = [];
  const { rules, rejected } = coercePolicyRules(rawRules ?? []);
  const repoPolicy = resolveRepoPolicy(cwd, opts.baseRef, opts.tmpdir, notes);
  if (rawRules !== null && rules.length === 0 && rejected.length === 0 && !repoPolicy) {
    for (const n of notes) log.warning(`» policy gate: ${n}`);
    return undefined;
  }

  const planPath = findWorkflowPlanJson(cwd, notes);
  let plan: { resource_changes?: PlanResourceChange[] } | undefined;
  if (planPath) {
    try {
      plan = asPlan(JSON.parse(readFileSync(planPath, "utf-8")));
    } catch {}
    if (!plan) notes.push(`${planPath} is not a Terraform plan JSON — ignored`);
  }

  const violations: RuleOutcome[] = [];
  const inconclusive: RuleOutcome[] = rejected.map((r) => ({
    rule_id: authoredRuleId(r.id),
    severity: "high",
    message: "approved Cloud rule could not be read",
    resource: "(rule)",
    reason: r.reason,
  }));
  if (rawRules === null) {
    inconclusive.push({
      rule_id: "(Cloud rules)",
      severity: "high",
      message: "the org's approved Cloud policy rules could not be fetched",
      resource: "(rules)",
      reason: `${PRODUCT_NAME} Cloud is configured but did not answer — its rules are unknown this run`,
    });
  }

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
  if (repoPolicy) {
    if (!planPath || !plan) {
      repo = {
        skipped: "no plan JSON from the workflow in the workspace (plan.json / tfplan.json)",
      };
      repoInconclusive = true;
    } else {
      // every namespace, not conftest's default `main`: a policy in another
      // package must not pass by never being evaluated. Unless the policy's own
      // conftest.toml (the base ref's, on a PR) picks them — then that choice is
      // the policy, and a pick that matches nothing still tests 0 rules below.
      const ownNamespaces = conftestSelectsNamespaces(repoPolicy.conftestCwd);
      if (ownNamespaces) {
        notes.push(
          `${CONFTEST_CONFIG} selects which Rego namespaces conftest evaluates — packages outside them are not judged`,
        );
      }
      const result = (opts.conftest ?? runConftest)(
        repoPolicy.conftestCwd,
        repoPolicy.policyDir,
        planPath,
        ownNamespaces ? [] : ["--all-namespaces"],
      );
      if (!result.ok) {
        repo = { skipped: result.message };
        repoInconclusive = true;
      } else if (result.result.tested === 0) {
        repo = { skipped: "conftest evaluated no policy rule against the plan" };
        repoInconclusive = true;
      } else {
        repo = { passed: result.result.passed, failures: result.result.failures.length };
        violations.push(...repoViolations(result.result));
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
    const cwd = ctx.payload.cwd ?? process.cwd();
    const result = evaluatePolicyGate(
      cwd,
      session.policyRules === undefined ? [] : session.policyRules,
      {
        baseRef: process.env.GITHUB_BASE_REF?.trim() || undefined,
        tmpdir: ctx.tmpdir,
      },
    );
    if (!result) return;
    // annotations attach by WORKSPACE-relative path; the gate read cwd-relative.
    const workspace = process.env.GITHUB_WORKSPACE ?? cwd;
    for (const o of [...result.violations, ...result.inconclusive]) {
      if (o.file) o.file = posix(relative(workspace, join(cwd, o.file)));
    }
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
