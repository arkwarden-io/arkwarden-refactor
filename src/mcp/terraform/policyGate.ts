import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir as osTmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  authoredRuleId,
  evaluateSpec,
  type PolicyRuleSpec,
  type SpecVerdict,
  UNDETERMINED_MESSAGES,
  type Undetermined,
  validateSpec,
} from "@arkwarden/policy-spec/spec";
import { PRODUCT_NAME } from "#app/brand";
import type { LocalToolContext } from "#app/mcp/localContext";
import {
  CONFTEST_CONFIG,
  conftestOffReason,
  conftestSelectsNamespaces,
  DEFAULT_POLICY_DIRS,
  namespaceArgs,
  type PolicyResult,
  runConftest,
} from "#app/mcp/policy";
import { hasEncodedLabel, plainText, withoutByteOrderMark } from "#app/mcp/terraform/hclPlainText";
import { judgedCommit } from "#app/mcp/terraform/judgedCommit";
import { isIgnoredConfigName } from "#app/mcp/terraform/planPreflight";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import {
  classifyModuleSource,
  findWorkflowPlanJson,
  gateBase,
  isStringLiteral,
  maskNonCode,
  parseBlocks,
  readFileAtBaseRef,
  readTextCapped,
  readTreeAtBaseRef,
  relativeToPrefix,
  resolveBaseCommitRef,
  run,
  scanPrefixOrNull,
  showAtRef,
  skipNonCode,
  stripTrailingComment,
  toPosixRepoPath,
  topLevelEntries,
  WALK_SKIP_DIRS,
  walkFilesBySuffix,
  walkFilesBySuffixDetailed,
} from "#app/scan/index";
import { log } from "#app/utils/cli";
import { runnerEnv } from "#app/utils/processEnv";

/**
 * The policy gate: the org's approved Cloud rules and the repo's own Rego,
 * evaluated by the ENGINE before the agent starts, so the `policy-gate` verdict
 * is computed in code rather than reported by the model.
 *
 * Credential-free by construction. The engine never runs a plan for this:
 *
 *   - when a workflow step already left a plan JSON in the workspace, both the
 *     Cloud rules and the repo Rego are judged against it — the Cloud rules on
 *     what the Rego the Cloud commits for them reads (`resource_changes`,
 *     create/update only, `change.after`). A value the plan marks as known only
 *     after apply is INCONCLUSIVE, never read as one that is not set;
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

interface RuleOutcome {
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
  /** the commit that was judged; an approval of any other commit cannot rest on this verdict. */
  headSha?: string | undefined;
}

// ── Cloud rules ─────────────────────────────────────────────────────────────

/** Validate the untrusted Cloud blob. A rule that fails validation cannot be
 *  enforced, which is reported as inconclusive rather than dropped silently —
 *  an approved rule vanishing would read as a pass. */
function coercePolicyRules(raw: unknown[]): {
  rules: PolicyRuleSpec[];
  rejected: { id: string; reason: string; undetermined?: Undetermined }[];
} {
  const rules: PolicyRuleSpec[] = [];
  const rejected: { id: string; reason: string; undetermined?: Undetermined }[] = [];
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
    if (errors.length > 0) {
      // the rule's own `matches` example could not be checked: the rule is
      // readable, it is its pattern that cannot be judged.
      const undetermined = (["too_slow", "too_long"] as const).find((u) =>
        errors.includes(UNDETERMINED_MESSAGES[u]),
      );
      rejected.push({ id, reason: errors.join("; "), ...(undetermined ? { undetermined } : {}) });
    } else rules.push(item as PolicyRuleSpec);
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
 *  so an attribute behind it would read as absent rather than unknown. The same
 *  holds for a `dynamic` block whose label is written with an escape. */
function resourceValues(body: string): unknown {
  return hasBlockComment(body) || hasEncodedLabel(body) ? UNKNOWN : staticValues(body);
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
 *
 * Inputs can also live outside `cwd`: a `.tfvars` in a parent directory (the
 * `-var-file=../common.tfvars` layout) counts toward `terraformChanged`, and
 * `outsideChanged` records a change to any other Terraform file outside `cwd`,
 * which matters once a local module source reaches out there.
 */
type ChangeScope =
  | { kind: "all"; reason: string }
  | {
      kind: "changed";
      terraformChanged: boolean;
      outsideChanged: boolean;
      isChanged: (rel: string, key: string, body: string) => boolean;
    };

const normalizeBody = (body: string): string => body.replace(/\s+/g, " ").trim();
const posix = toPosixRepoPath;
const dirOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ".");
/** every file Terraform/OpenTofu reads configuration or variable values from. */
const TERRAFORM_INPUT = /\.(tf|tofu|tfvars)(\.json)?$/;
const TFVARS = /\.tfvars(\.json)?$/;

function resourceChangeScope(cwd: string, baseRef: string | undefined): ChangeScope {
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
  // the whole repository, not `--relative`: configuration can read inputs from
  // outside `cwd`. -z: NUL-separated and never quoted, so an unusual path can't
  // be misread.
  const diff = run("git", ["diff", "--name-status", "-M", "-z", from], cwd);
  // `cwd` relative to the repository root, `""` or `infra/prod/`.
  const prefix = scanPrefixOrNull(cwd);
  if (diff.status !== 0 || prefix === null) {
    return { kind: "all", reason: "could not diff against the base — every resource is judged" };
  }
  // cwd-relative paths inside `cwd`; outside it, only whether Terraform changed.
  const changedFiles = new Set<string>();
  const basePaths: string[] = [];
  let ancestorVarsChanged = false;
  let outsideChanged = false;
  const inside = (repoPath: string): string | null => {
    const rel = relativeToPrefix(repoPath, prefix);
    if (rel !== null) return rel;
    const p = toPosixRepoPath(repoPath);
    if (TERRAFORM_INPUT.test(p)) {
      outsideChanged = true;
      const dir = dirOf(p);
      if (TFVARS.test(p) && (dir === "." || prefix.startsWith(`${dir}/`))) {
        ancestorVarsChanged = true;
      }
    }
    return null;
  };
  const fields = diff.stdout.split("\0");
  for (let i = 0; i < fields.length; ) {
    const status = fields[i++] ?? "";
    if (!status) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = inside(fields[i++] ?? "");
      const newPath = inside(fields[i++] ?? "");
      if (status.startsWith("R") && oldPath !== null) basePaths.push(oldPath);
      if (newPath !== null) changedFiles.add(newPath);
    } else {
      const path = inside(fields[i++] ?? "");
      if (path === null) continue;
      if (status !== "A") basePaths.push(path);
      if (status !== "D") changedFiles.add(path);
    }
  }
  // a file the setup step generated is part of the tree the scanners read.
  const untracked = run(
    "git",
    ["ls-files", "--others", "--exclude-standard", "--full-name", "-z", ":/"],
    cwd,
  );
  if (untracked.status === 0) {
    for (const p of untracked.stdout.split("\0").filter(Boolean)) {
      const path = inside(p);
      if (path !== null) changedFiles.add(path);
    }
  }
  const terraformChanged =
    ancestorVarsChanged || [...changedFiles, ...basePaths].some((p) => TERRAFORM_INPUT.test(p));

  // every block the base had in the files that changed, keyed by module
  // directory + address, so a block MOVED between files is not read as new.
  const baseBodies = new Map<string, string>();
  for (const path of basePaths.filter((p) => p.endsWith(".tf"))) {
    const raw = showAtRef(cwd, from, `./${path}`);
    if (raw === null) continue;
    for (const block of parseBlocks(withoutByteOrderMark(raw), ["resource", "module"])) {
      baseBodies.set(`${dirOf(path)}|${blockKey(block)}`, normalizeBody(block.body));
    }
  }
  return {
    kind: "changed",
    terraformChanged,
    outsideChanged,
    isChanged: (rel, key, body) => {
      const path = posix(rel);
      if (!changedFiles.has(path)) return false;
      const base = baseBodies.get(`${dirOf(path)}|${key}`);
      return base === undefined || base !== normalizeBody(body);
    },
  };
}

/** `resource.aws_s3_bucket.b` / `module.b` — a block's identity within its module. */
/** a configuration file as Terraform reads it; null when it is too large or cannot be read. */
function readConfiguration(path: string): string | null {
  const text = readTextCapped(path);
  return text === null ? null : withoutByteOrderMark(text);
}

function blockKey(block: { keyword: string; labels: string[] }): string {
  return [block.keyword, ...block.labels].join(".");
}

/** Why the walk below never reads a module block's code, or null when it does.
 *  A local source is walked where it lives — unless its path leaves `cwd` or
 *  lands in a directory the walk skips; then it is as unseen as a registry
 *  module (git, http and s3 sources included). */
function unreadModule(
  cwd: string,
  rel: string,
  body: string,
): { reason: string; outside: boolean } | null {
  const values = resourceValues(body);
  const source = values !== UNKNOWN ? (values as Record<string, unknown>).source : UNKNOWN;
  if (typeof source !== "string" || classifyModuleSource(source) !== "local") {
    return {
      reason: "a registry or remote module's resources cannot be read without a plan",
      outside: false,
    };
  }
  const target = posix(relative(cwd, resolve(cwd, dirname(rel), source)));
  if (target === ".." || target.startsWith("../") || isAbsolute(target)) {
    return {
      reason: `the local module \`${source}\` lies outside the working directory — its resources cannot be read without a plan`,
      outside: true,
    };
  }
  if (target.split("/").some((seg) => WALK_SKIP_DIRS.has(seg))) {
    return {
      reason: `the local module \`${source}\` is in a directory the configuration walk skips — its resources cannot be read without a plan`,
      outside: false,
    };
  }
  return null;
}

/** Judge every rule against the matching resource blocks in the configuration
 *  that `scope` admits — and report, as inconclusive, everything the static
 *  path cannot see. A plan sees all of it; configuration alone does not. */
function evaluateRulesStatically(
  cwd: string,
  rules: PolicyRuleSpec[],
  scope: ChangeScope = { kind: "all", reason: "" },
): { violations: RuleOutcome[]; inconclusive: RuleOutcome[] } {
  const violations: RuleOutcome[] = [];
  const inconclusive: RuleOutcome[] = [];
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
  const files: { rel: string; text: string }[] = [];
  for (const rel of walk.files) {
    const text = readConfiguration(join(cwd, rel));
    if (text !== null) files.push({ rel, text });
  }
  const modules = new Map(
    files.map(({ rel, text }) => [
      rel,
      parseBlocks(text, ["module"]).map((block) => ({
        block,
        unread: unreadModule(cwd, rel, block.body),
      })),
    ]),
  );
  // a module that reaches outside `cwd` can read anything around it, so any
  // Terraform change out there is a change to this configuration's inputs.
  const readsOutside = [...modules.values()].some((ms) => ms.some((m) => m.unread?.outside));
  const terraformChanged =
    scope.kind === "changed" && (scope.terraformChanged || (readsOutside && scope.outsideChanged));
  /** something the static path cannot read — relevant only when it can have
   *  changed: always on a full judgement, on a PR only if Terraform changed. */
  const blindSpotMatters = scope.kind === "all" || terraformChanged;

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
  for (const { rel, text } of files) {
    const file = posix(rel);
    for (const { block, unread } of modules.get(rel) ?? []) {
      if (!unread) continue; // its resources are walked where they live
      const changed = scope.kind === "all" || scope.isChanged(rel, blockKey(block), block.body);
      if (changed || terraformChanged) {
        blind(`module.${block.labels[0] ?? "?"}`, unread.reason, {
          file,
          line: block.line,
        });
      }
    }

    for (const block of parseBlocks(text, ["resource"])) {
      const [type, name] = block.labels;
      // Terraform decodes an escape in a label: the block can be of any type a rule covers
      if (!block.labels.every(plainText)) {
        if (
          terraformChanged ||
          scope.kind === "all" ||
          scope.isChanged(rel, blockKey(block), block.body)
        ) {
          blind(
            block.labels.join("."),
            "the resource's type or name is written with an escape, so what it declares is not certain",
            { file, line: block.line },
          );
        }
        continue;
      }
      if (!type || !name || !types.has(type)) continue;
      const values = resourceValues(block.body);
      // `count = 0` is a resource that will not exist; a plan never judges it.
      if (values !== UNKNOWN && (values as Record<string, unknown>).count === 0) continue;
      const changed = scope.kind === "all" || scope.isChanged(rel, blockKey(block), block.body);
      // a `count`/`for_each` fed from outside the block: whether the resource
      // exists can change without its text changing (a tfvars flipping `enabled`).
      const existenceUnknown =
        values !== UNKNOWN &&
        ((values as Record<string, unknown>).count === UNKNOWN ||
          (values as Record<string, unknown>).for_each === UNKNOWN);
      const where = { file, line: block.line };
      const resource = `${type}.${name}`;
      for (const spec of rules) {
        if (spec.resource_type !== type) continue;
        if (touchesUnknown(values, spec.attribute)) {
          // unchanged text, but the value comes from outside the block — it can
          // still have changed if any Terraform input did.
          if (!changed && !terraformChanged) continue;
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
        const verdict = evaluateSpec(spec, values);
        if (!changed) {
          // unchanged text with a literal value was judged when it landed —
          // unless its existence is not literal and an input changed: the
          // violation may then be one this change brings into being, or an old
          // one, and only a plan can say which.
          if (verdict.violates && existenceUnknown && terraformChanged) {
            inconclusive.push({
              ...outcome(
                spec,
                resource,
                `${verdict.undetermined ? "could not be evaluated" : "violates the rule"} (${verdict.reason}), but the block is unchanged and its \`count\`/\`for_each\` is not a literal — whether this change creates it needs a plan to judge`,
              ),
              ...where,
            });
          }
          continue;
        }
        // a value the rule could not check still counts as violating: the change
        // controls both its length and how long the pattern takes on it, so neither
        // may turn a fail into anything softer.
        if (verdict.violates)
          violations.push({ ...outcome(spec, resource, violationReason(verdict)), ...where });
      }
    }
  }
  return { violations, inconclusive };
}

interface PlanResourceChange {
  address?: string;
  module_address?: string;
  type?: string;
  name?: string;
  change?: { actions?: string[]; after?: unknown; after_unknown?: unknown };
}

interface PlanModuleCall {
  source?: string;
  module?: PlanModule;
}

interface PlanModule {
  resources?: { mode?: string; type?: string; name?: string; expressions?: unknown }[];
  module_calls?: Record<string, PlanModuleCall>;
}

interface PlanJson {
  resource_changes?: PlanResourceChange[];
  configuration?: { root_module?: PlanModule };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** `after` with UNKNOWN wherever `after_unknown`, which mirrors it, says the value is known
 *  only after apply. The plan leaves such a value out of `after`, or null in a list. */
function plannedValues(after: unknown, unknown: unknown): unknown {
  if (unknown === true) return UNKNOWN;
  if (Array.isArray(unknown)) {
    const known = Array.isArray(after) ? after : [];
    return Array.from({ length: Math.max(known.length, unknown.length) }, (_, i) =>
      plannedValues(known[i], unknown[i]),
    );
  }
  if (!isRecord(unknown)) return after;
  const known = isRecord(after) ? after : {};
  const own = (o: Record<string, unknown>, k: string) => (Object.hasOwn(o, k) ? o[k] : undefined);
  return Object.fromEntries(
    [...new Set([...Object.keys(known), ...Object.keys(unknown)])]
      .map((k) => [k, plannedValues(own(known, k), own(unknown, k))] as const)
      .filter(([, v]) => v !== undefined),
  );
}

/** `node` without the blocks and list elements whose value at `path` is UNKNOWN; undefined when
 *  none is left. What a rule finds wrong in the rest is wrong whatever the unknown values are. */
function knownPart(node: unknown, path: readonly string[]): unknown {
  if (node === UNKNOWN) return undefined;
  if (Array.isArray(node)) {
    const kept = node.map((n) => knownPart(n, path)).filter((n) => n !== undefined);
    return kept.length === 0 && node.length > 0 ? undefined : kept;
  }
  const [segment, ...rest] = path;
  // the judged value itself: an unknown inside it (one tag of a map) is a value that is set
  if (segment === undefined) return withPlaceholders(node);
  if (!isRecord(node) || !Object.hasOwn(node, segment)) return node;
  const child = knownPart(node[segment], rest);
  return child === undefined ? undefined : { ...node, [segment]: child };
}

function withPlaceholders(node: unknown): unknown {
  if (node === UNKNOWN) return "(known after apply)";
  if (Array.isArray(node)) return node.map(withPlaceholders);
  if (!isRecord(node)) return node;
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, withPlaceholders(v)]));
}

/** What one directory of configuration declares: its resources, each with the labels of its
 *  `dynamic` blocks, and its module calls. */
interface ModuleSource {
  resources: Map<string, Set<string>>;
  calls: Set<string>;
}

const ANY_LABEL = "*";
/** the operators that can judge a nested block as well as an argument. */
const PRESENCE: ReadonlySet<string> = new Set(["present", "absent", "non_empty"]);
const DYNAMIC = /(?<![\w-])dynamic\s+(?:"([^"\n]*)"|([A-Za-z_][\w-]*))/g;
const CONFIGURATION = /\.(?:tf|tofu)(\.json)?$/;

/** undefined when the directory, or a file in it, cannot be read. */
function readModuleSource(dir: string): ModuleSource | undefined {
  const out: ModuleSource = { resources: new Map(), calls: new Set() };
  const add = (address: string, labels: string[]) => {
    const known = out.resources.get(address) ?? new Set<string>();
    for (const label of labels) known.add(label);
    out.resources.set(address, known);
  };
  const named = (v: unknown): [string, unknown][] =>
    (Array.isArray(v) ? v : [v]).flatMap((group) => (isRecord(group) ? Object.entries(group) : []));
  try {
    for (const name of readdirSync(dir)) {
      if (!CONFIGURATION.test(name) || isIgnoredConfigName(name)) continue;
      const json = CONFIGURATION.exec(name)?.[1] !== undefined;
      const text = readConfiguration(join(dir, name));
      if (text === null) return undefined;
      if (json) {
        const doc = JSON.parse(text) as Record<string, unknown> | null;
        for (const [call] of named(doc?.module)) out.calls.add(call);
        for (const [type, instances] of named(doc?.resource)) {
          for (const [label, body] of named(instances))
            add(`${type}.${label}`, JSON.stringify(body).includes('"dynamic"') ? [ANY_LABEL] : []);
        }
        continue;
      }
      for (const { keyword, labels, body } of parseBlocks(maskNonCode(text), [
        "resource",
        "module",
      ])) {
        if (keyword === "module") out.calls.add(labels[0] ?? "");
        else if (hasEncodedLabel(body)) add(labels.join("."), [ANY_LABEL]);
        else
          add(
            labels.join("."),
            [...body.matchAll(DYNAMIC)].map((m) => (m[1] ?? m[2]) as string),
          );
      }
    }
  } catch {
    return undefined;
  }
  return out;
}

/**
 * Finds the `dynamic` blocks of a planned resource, which a plan's configuration does not show, in
 * the source of the module that declares it. The answer is undefined when that source is not in
 * the workspace. The plan does not name the directory it was taken in, so every directory that
 * declares all of its root module stands for it.
 */
function dynamicBlocksOf(cwd: string, plan: PlanJson) {
  const read = new Map<string, ModuleSource | undefined>();
  const sourceOf = (dir: string) => {
    if (!read.has(dir)) read.set(dir, readModuleSource(dir));
    return read.get(dir);
  };
  const root = plan.configuration?.root_module;
  const walk = walkFilesBySuffixDetailed(cwd, [".tf", ".tofu", ".tf.json", ".tofu.json"]);
  // the planned directory can be among what was not seen, and one like it must not stand in for it
  if (walk.truncated || walk.symlinks) return () => undefined;
  const dirs = new Set(walk.files.map((rel) => dirname(join(cwd, rel))));
  // nor for one that cannot be read
  if ([...dirs].some((dir) => sourceOf(dir) === undefined)) return () => undefined;
  const roots = [...dirs].filter((dir) => {
    const source = sourceOf(dir);
    return (
      source !== undefined &&
      Object.keys(root?.module_calls ?? {}).every((name) => source.calls.has(name)) &&
      (root?.resources ?? []).every(
        (r) => r.mode !== "managed" || source.resources.has(`${r.type}.${r.name}`),
      )
    );
  });
  /** where `init` put each module, by its path of call names. A committed `.terraform` is not init's. */
  const installed = (dir: string): Map<string, string> => {
    const file = join(dir, ".terraform/modules/modules.json");
    if (!root?.module_calls || !existsSync(file)) return new Map();
    const tracked = run("git", ["ls-files", "-z", "--", ".terraform"], dir);
    if (tracked.status !== 0 || tracked.stdout !== "") return new Map();
    try {
      const manifest = JSON.parse(readFileSync(file, "utf-8")) as {
        Modules?: { Key?: unknown; Dir?: unknown }[];
      };
      return new Map(
        (manifest.Modules ?? []).map((m) => [String(m.Key), resolve(dir, String(m.Dir))]),
      );
    } catch {
      return new Map();
    }
  };
  const manifests = new Map(roots.map((dir) => [dir, installed(dir)]));
  return (calls: readonly string[], address: string): ReadonlySet<string> | undefined => {
    const labels = new Set<string>();
    let found = false;
    for (const start of roots) {
      let dir: string | undefined = start;
      let module = root;
      for (const name of calls) {
        const call: PlanModuleCall | undefined = module?.module_calls?.[name];
        dir =
          dir && /^\.\.?\//.test(call?.source ?? "") ? resolve(dir, call?.source ?? "") : undefined;
        module = call?.module;
      }
      dir = manifests.get(start)?.get(calls.join(".")) ?? dir;
      const own = dir === undefined ? undefined : sourceOf(dir)?.resources.get(address);
      if (!own) return undefined;
      for (const label of own) labels.add(label);
      found = true;
    }
    return found ? labels : undefined;
  };
}

/** The names of the module calls that lead to a resource: `module.a["x.y"].module.b` is a, b. */
const callsOf = (rc: PlanResourceChange): string[] =>
  (rc.module_address ?? "")
    .replace(/\[(?:"(?:[^"\\]|\\.)*"|\d+)\]/g, "")
    .split(".")
    .filter((_, i) => i % 2 === 1);

/** The resource's arguments as the plan's configuration has them; undefined when it has none for it. */
function expressionsOf(plan: PlanJson, rc: PlanResourceChange): unknown {
  let module = plan.configuration?.root_module;
  for (const name of callsOf(rc)) module = module?.module_calls?.[name]?.module;
  const resource = module?.resources?.find(
    (r) => r.mode === "managed" && r.type === rc.type && r.name === rc.name,
  );
  return resource && (resource.expressions ?? {});
}

/** `x = null` is not set, as in the static path. */
const isWritten = (expression: unknown): boolean =>
  expression !== undefined && !(isRecord(expression) && expression.constant_value === null);

/** The blocks an expression of the plan's configuration stands for; undefined for an argument.
 *  `{}` is a call with no reference (`uuid()`) as well as an empty block, so it is not read as one. */
function writtenBlocks(expression: unknown): unknown[] | undefined {
  if (Array.isArray(expression)) return expression;
  if (!isRecord(expression) || Object.keys(expression).length === 0) return undefined;
  return "constant_value" in expression || "references" in expression ? undefined : [expression];
}

/** Can `block` be what was planned for the block written as `written`? Its literals must be there. */
function agrees(written: unknown, block: unknown): boolean {
  if (!isRecord(written) || !isRecord(block)) return false;
  // a set is planned in an order of its own, and a number may be written as a string
  const text = (v: unknown): string =>
    Array.isArray(v) ? v.map(text).sort().join("\0") : isScalar(v) ? `${v}` : JSON.stringify(v);
  return Object.entries(written).every(([name, expression]) => {
    const literal = isRecord(expression) ? expression.constant_value : undefined;
    if (literal === undefined || literal === null) return true;
    const value = Object.hasOwn(block, name) ? block[name] : undefined;
    return value !== undefined && value !== UNKNOWN && text(value) === text(literal);
  });
}

function withoutUnknown(node: unknown): unknown {
  if (node === UNKNOWN) return undefined;
  if (Array.isArray(node)) return node.map(withoutUnknown).filter((n) => n !== undefined);
  if (!isRecord(node)) return node;
  return Object.fromEntries(
    Object.entries(node)
      .map(([k, v]) => [k, withoutUnknown(v)] as const)
      .filter(([, v]) => v !== undefined),
  );
}

/**
 * The planned `block` without the UNKNOWN values at `path` that the configuration does not write.
 * An argument the provider fills in itself is unknown at plan time too, and a rule's `when_absent`
 * is about exactly that case. Decided for each block, as one container can write an argument the
 * next leaves out. `written` is what `block` can have been written as: the plan has a set in an
 * order of its own, so a block is known by its literals and not by its position. An UNKNOWN stays
 * wherever that is not certain: a block that may be `dynamic`, or two that cannot be told apart.
 */
function withoutLeftOut(
  block: unknown,
  written: readonly unknown[],
  path: readonly string[],
  dynamic: ReadonlySet<string> | undefined,
): unknown {
  const [segment, ...rest] = path;
  if (segment === undefined || !isRecord(block) || !Object.hasOwn(block, segment)) return block;
  if (dynamic?.has(segment) || dynamic?.has(ANY_LABEL)) return block;
  const value = block[segment];
  const expressions = written.map((w) =>
    isRecord(w) && Object.hasOwn(w, segment) ? w[segment] : undefined,
  );
  const inside = rest.length > 0;
  if (!expressions.some(isWritten)) {
    // with no source to read, a nested block that is not written may be a dynamic one
    if (inside && !dynamic) return block;
    const { [segment]: _, ...others } = block;
    const known = withoutUnknown(value);
    return known === undefined ? others : { ...others, [segment]: known };
  }
  if (!inside) return block;
  const blocks = Array.isArray(value) ? value : isRecord(value) ? [value] : undefined;
  const sources = expressions.map(writtenBlocks);
  if (!blocks || sources.includes(undefined)) return block;
  const candidates = sources.flat();
  if (!dynamic && candidates.length !== blocks.length) return block;
  const settled = blocks.map((b) => {
    const own = candidates.filter((c) => agrees(c, b));
    return own.length === 0 ? b : withoutLeftOut(b, own, rest, dynamic);
  });
  return { ...block, [segment]: Array.isArray(value) ? settled : settled[0] };
}

/** Judge every rule against a plan JSON: on the values the Cloud-emitted Rego reads, except that a
 *  value known only after apply is reported as inconclusive. `cwd` holds the configuration. */
function evaluateRulesAgainstPlan(
  cwd: string,
  plan: PlanJson,
  rules: PolicyRuleSpec[],
): { violations: RuleOutcome[]; inconclusive: RuleOutcome[] } {
  const violations: RuleOutcome[] = [];
  const inconclusive: RuleOutcome[] = [];
  let dynamicBlocks: ReturnType<typeof dynamicBlocksOf> | undefined;
  for (const rc of plan.resource_changes ?? []) {
    const actions = rc.change?.actions ?? [];
    if (!actions.some((a) => a === "create" || a === "update")) continue;
    const after = rc.change?.after ?? {};
    const planned = plannedValues(after, rc.change?.after_unknown);
    for (const spec of rules) {
      if (spec.resource_type !== rc.type) continue;
      const resource = rc.address ?? `${rc.type}`;
      const path = spec.attribute.split(".");
      let judged = planned;
      if (touchesUnknown(planned, spec.attribute)) {
        const written = expressionsOf(plan, rc);
        if (written) {
          dynamicBlocks ??= dynamicBlocksOf(cwd, plan);
          const dynamic = dynamicBlocks(callsOf(rc), `${rc.type}.${rc.name}`);
          judged = withoutLeftOut(planned, [written], path, dynamic);
          // with no source to read, what a rule on its presence judges may be a dynamic block
          if (!dynamic && PRESENCE.has(spec.operator)) {
            const settled = knownPart(judged, path);
            if (settled === undefined || !evaluateSpec(spec, settled).violates) judged = planned;
          }
        } else {
          // with no configuration a violation stays one: it is not softened to "not known"
          const verdict = evaluateSpec(spec, after);
          if (verdict.violates) {
            violations.push(outcome(spec, resource, violationReason(verdict)));
            continue;
          }
        }
      }
      const known = knownPart(judged, path);
      const verdict = known === undefined ? undefined : evaluateSpec(spec, known);
      if (verdict?.violates) {
        violations.push(outcome(spec, resource, violationReason(verdict)));
      } else if (touchesUnknown(judged, spec.attribute)) {
        inconclusive.push(
          outcome(
            spec,
            resource,
            `\`${spec.attribute}\` is known only after apply, so the plan cannot show whether it satisfies the rule`,
          ),
        );
      }
    }
  }
  return { violations, inconclusive };
}

/** A violation's reason, saying so when the rule could not check the value at all. */
function violationReason(verdict: SpecVerdict): string {
  if (!verdict.undetermined) return verdict.reason;
  const why = verdict.undetermined === "too_slow" ? "pattern too slow" : "value too long";
  return `could not be checked (${why}), counted as violating: ${verdict.reason}`;
}

// ── the gate ────────────────────────────────────────────────────────────────

/** Is this policy file one the gate must not evaluate as the repo's own? */
type SkipFile = (path: string, raw: string) => boolean;

/**
 * The Rego the Cloud's policy PR committed for an approved rule this run already
 * judges from its Cloud spec. Evaluating it as repo policy too would count every
 * violation twice with a plan, and without one would make every run
 * inconclusive. Identified by rule id, not by directory: `<id>.rego` whose second
 * line is the emitter's `# rule: policy:<id>` header. A file for a rule the Cloud
 * no longer delivers, or any other Rego, is still the repo's policy.
 *
 * Skipping cannot relax a rule: the skipped file's rule is judged from the Cloud
 * spec either way, and on a pull request the file read is the base ref's, so a
 * PR editing it (header or body) changes nothing.
 */
function cloudEmittedRego(rules: PolicyRuleSpec[]): SkipFile {
  const ids = new Set(rules.map((r) => r.id));
  return (path, raw) => {
    const name = posix(path).split("/").pop() ?? "";
    if (!name.endsWith(".rego")) return false;
    const id = name.slice(0, -".rego".length);
    if (!ids.has(id)) return false;
    return (raw.split(/\r?\n/, 2)[1] ?? "").startsWith(`# rule: ${authoredRuleId(id)} `);
  };
}

function readOrEmpty(path: string): string {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return "";
  }
}

/** The first conventional policy directory under `root` that holds Rego of the
 *  repo's own — a `policies/` of IAM JSON documents is common in Terraform repos
 *  and is not a policy set. Returned relative to `root`. */
function regoDirIn(root: string, skip: SkipFile): string | null {
  for (const dir of DEFAULT_POLICY_DIRS) {
    const abs = join(root, dir);
    if (
      existsSync(abs) &&
      walkFilesBySuffix(abs, ".rego").some(
        (rel) => !skip(join(dir, rel), readOrEmpty(join(abs, rel))),
      )
    ) {
      return dir;
    }
  }
  return null;
}

/** `root/dir` as conftest should see it: the directory itself, or — when it
 *  holds files `skip` excludes — a copy without them under `tmpdir`. */
function withoutSkipped(
  root: string,
  dir: string,
  skip: SkipFile,
  tmpdir: string | undefined,
): string {
  const abs = join(root, dir);
  const files = readdirSync(abs, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(abs, join(e.parentPath, e.name)));
  const kept = files.filter((rel) => !skip(join(dir, rel), readOrEmpty(join(abs, rel))));
  if (kept.length === files.length) return abs;
  const copy = join(mkdtempSync(join(tmpdir ?? osTmpdir(), "policy-own-")), dir);
  for (const rel of kept) {
    mkdirSync(dirname(join(copy, rel)), { recursive: true });
    writeFileSync(join(copy, rel), readFileSync(join(abs, rel)));
  }
  return copy;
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
  skip: SkipFile,
  headUntrusted = false,
): { policyDir: string; conftestCwd: string; baseUnread?: true } | { unknown: string } | null {
  const head = regoDirIn(cwd, skip);
  const headPolicy = (dir: string) => ({
    policyDir: withoutSkipped(cwd, dir, skip, tmpdir),
    conftestCwd: cwd,
  });
  if (!baseRef && headUntrusted) {
    // a PR's own tree and no base to read the reviewed policy from: what it
    // denies still stands, but what it passes is not a pass. A tree with no policy
    // is no proof the repo has none (the change may have deleted it), so the
    // repo's policy is unknown, never "no policy".
    if (!head) {
      notes.push(
        "this run checks out a pull request's own code but names no base to read the Rego " +
          "policy from, and the tree carries none — whether the repo has a policy is unknown.",
      );
      return {
        unknown:
          "no base to read the repo's Rego policy from and none in the checked-out tree, so it cannot be told whether one applies",
      };
    }
    notes.push(
      `this run checks out a pull request's own code but names no base to read the Rego policy ` +
        `from — ran this ref's ${head}/, which the change can edit, so it cannot pass the gate.`,
    );
    return { ...headPolicy(head), baseUnread: true };
  }
  if (!baseRef) return head ? headPolicy(head) : null;
  for (const dir of DEFAULT_POLICY_DIRS) {
    const tree = readTreeAtBaseRef(cwd, baseRef, dir);
    if (tree.kind === "unavailable") {
      if (!head) {
        // as with no base at all: a tree with no policy is no proof the repo has none, since
        // the change may have deleted it, so the repo's policy is unknown, never "no policy"
        notes.push(
          `could not read the base ref (${baseRef}) to resolve the Rego policy, and the tree ` +
            "carries none — whether the repo has a policy is unknown.",
        );
        return {
          unknown: `the base ref (${baseRef}) could not be read and the checked-out tree carries no Rego policy, so it cannot be told whether one applies`,
        };
      }
      // this ref's policy is one the change itself may have relaxed, so what it
      // passes is not a pass — only what it denies still stands.
      notes.push(
        `could not read the base ref (${baseRef}) to resolve the Rego policy — ran this ref's ` +
          `${head}/, which this change can edit, so it cannot pass the gate. A shallow clone ` +
          "causes this; check out with `fetch-depth: 0` (or fetch the base branch) to restore the check.",
      );
      return { ...headPolicy(head), baseUnread: true };
    }
    const own = tree.files.filter((f) => !skip(f.path, f.raw));
    if (!own.some((f) => f.path.endsWith(".rego"))) continue;
    const root = mkdtempSync(join(tmpdir ?? osTmpdir(), "policy-base-"));
    for (const f of own) {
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

/** `terraform show -json` of a PLAN: a state or an arbitrary JSON document must
 *  not be judged as one (its missing `resource_changes` would read as "nothing
 *  to judge", i.e. a pass). */
function asPlan(doc: unknown): PlanJson | undefined {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return undefined;
  const d = doc as Record<string, unknown>;
  if (typeof d.format_version !== "string") return undefined;
  if (!d.planned_values || typeof d.planned_values !== "object") return undefined;
  if (d.resource_changes !== undefined && !Array.isArray(d.resource_changes)) return undefined;
  return d as PlanJson;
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
    /** the run checked out a PR's own code but names no base ({@link gateBase}): its
     *  tree is no reviewed policy. */
    headUntrusted?: boolean | undefined;
    /** where the base ref's policy set is materialized. */
    tmpdir?: string | undefined;
    conftest?: typeof runConftest;
    /** why `tools_enabled` keeps conftest from running: the repo Rego is then not judged,
     *  which is inconclusive, never a pass. */
    conftestOff?: string | undefined;
  } = {},
): PolicyGateResult | undefined {
  const notes: string[] = [];
  const { rules, rejected } = coercePolicyRules(rawRules ?? []);
  const repoPolicy = resolveRepoPolicy(
    cwd,
    opts.baseRef,
    opts.tmpdir,
    notes,
    cloudEmittedRego(rules),
    opts.headUntrusted,
  );
  if (rawRules !== null && rules.length === 0 && rejected.length === 0 && !repoPolicy) {
    for (const n of notes) log.warning(`» policy gate: ${n}`);
    return undefined;
  }

  const planPath = findWorkflowPlanJson(cwd, notes);
  let plan: PlanJson | undefined;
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
    message:
      r.undetermined === "too_slow"
        ? "approved Cloud rule's pattern is too slow to check"
        : r.undetermined === "too_long"
          ? "approved Cloud rule's example is too long to check"
          : "approved Cloud rule could not be read",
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
      const judged = evaluateRulesAgainstPlan(cwd, plan, rules);
      violations.push(...judged.violations);
      inconclusive.push(...judged.inconclusive);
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
  if (repoPolicy && "unknown" in repoPolicy) {
    repo = { skipped: repoPolicy.unknown };
    repoInconclusive = true;
  } else if (repoPolicy && opts.conftestOff !== undefined) {
    repo = { skipped: `conftest not run: ${opts.conftestOff}` };
    repoInconclusive = true;
  } else if (repoPolicy) {
    if (!planPath || !plan) {
      repo = {
        skipped: "no plan JSON from the workflow in the workspace (plan.json / tfplan.json)",
      };
      repoInconclusive = true;
    } else {
      // the conftest.toml consulted is the base ref's on a PR, and a namespace
      // pick that matches nothing still tests 0 rules below.
      if (conftestSelectsNamespaces(repoPolicy.conftestCwd)) {
        notes.push(
          `${CONFTEST_CONFIG} selects which Rego namespaces conftest evaluates — packages outside them are not judged`,
        );
      }
      const result = (opts.conftest ?? runConftest)(
        repoPolicy.conftestCwd,
        repoPolicy.policyDir,
        planPath,
        namespaceArgs(repoPolicy.conftestCwd),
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
    if (repoPolicy.baseUnread) repoInconclusive = true;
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

/** The rule id and resource of the one inconclusive outcome a crashed evaluation records. */
export const POLICY_GATE_UNEVALUATED = "(policy gate)";

/** Record the policy gate on the session. Never throws: an evaluation that
 *  crashed is recorded as an inconclusive gate, never a pass and never unset. */
export function capturePolicyGate(ctx: LocalToolContext): void {
  const session = scanSessionOf(ctx.toolState);
  // the scan gate, run just before, read the tree's commit before its own `terraform init` wrote
  const headSha =
    session.gateHeadSha ??
    judgedCommit(ctx.payload.cwd ?? process.cwd(), ctx.payload.pullRequest?.headSha);
  try {
    const cwd = ctx.payload.cwd ?? process.cwd();
    const base = gateBase();
    const result = evaluatePolicyGate(
      cwd,
      session.policyRules === undefined ? [] : session.policyRules,
      {
        baseRef: base.kind === "base" ? base.ref : undefined,
        headUntrusted: base.kind === "none-trusted",
        tmpdir: ctx.tmpdir,
        conftestOff: conftestOffReason(ctx.payload),
      },
    );
    if (!result) return;
    // annotations attach by WORKSPACE-relative path; the gate read cwd-relative.
    const workspace = runnerEnv.GITHUB_WORKSPACE ?? cwd;
    for (const o of [...result.violations, ...result.inconclusive]) {
      if (o.file) o.file = posix(relative(workspace, join(cwd, o.file)));
    }
    session.policyGate = { ...result, headSha };
    for (const n of result.notes) log.warning(`» policy gate: ${n}`);
    log.info(
      `» policy gate: ${result.verdict === "inconclusive" ? "Not verified" : result.verdict.toUpperCase()} — ${result.violations.length} violation(s), ` +
        `${result.inconclusive.length} not verified` +
        (result.cloudSource ? ` (Cloud rules judged from ${result.cloudSource})` : ""),
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    session.policyGate = {
      verdict: "inconclusive",
      violations: [],
      inconclusive: [
        {
          rule_id: POLICY_GATE_UNEVALUATED,
          severity: "high",
          message: "the policy gate could not be evaluated",
          resource: POLICY_GATE_UNEVALUATED,
          reason: `evaluation failed: ${reason}`,
        },
      ],
      notes: [],
      headSha,
    };
    log.warning(`» policy gate: evaluation failed, so policy-gate is Not verified — ${reason}`);
  }
}
