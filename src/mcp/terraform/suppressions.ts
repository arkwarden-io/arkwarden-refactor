import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isPathAllowed, validateGlob } from "@arkwarden/sandbox/glob";
import { parse as parseYaml } from "yaml";
import { CONFIG_FILE, CONFIG_FILE_JSON } from "#app/brand";
import { blockAddress, parseBlocks } from "#app/mcp/terraform/hcl";
import { NATIVE_SOURCE } from "#app/mcp/terraform/nativeRules";
import {
  type Concern,
  type ConcernSuppression,
  canonicalTrivyRule,
} from "#app/mcp/terraform/types";
import { neutralizeMarkup } from "#app/mcp/untrustedContent";
import { log } from "#app/utils/cli";
import { ARKWARDEN_CONFIG_FILENAMES, readConfigFile } from "#app/utils/config/arkwardenConfig";
import { readConfigAtBaseRef } from "#app/utils/config/baseRefConfig";
import { readFileAtBaseRef } from "#app/utils/config/baseRefRead";
import { gateBase } from "#app/utils/config/gateBaseRef";

type SuppressionSource = ConcernSuppression["source"];

export interface Suppression {
  source: SuppressionSource;
  rule: string;
  reason: string;
  expires: string | null;
  paths: string[];
  /** resource-address matcher — `aws_s3_bucket.data`, or a trailing-wildcard
   *  prefix like `aws_s3_bucket.*`. Empty when the entry does not scope by
   *  resource. A Concern carries file+line only, so the address is derived from
   *  the enclosing HCL block at match time; see `resourceAddressAt`. */
  resources: string[];
  file: string | null;
  /** 1-based line of an INLINE directive — what scopes it to a line/block
   *  instead of the whole file. Policy entries have none. */
  line?: number;
  /** Set when this came from a NATIVE scanner skip directive (checkov/tfsec/trivy)
   *  rather than a `#arkwarden:ignore`. The owning scanner already honours it; we
   *  carry the provenance so the unified audit trail shows where it came from. */
  tool?: string;
}

export interface ParsedSuppressions {
  suppressions: Suppression[];
  warnings: string[];
}

const NAMESPACES: ReadonlySet<string> = new Set([
  "trivy",
  "checkov",
  "tflint",
  "tfsec",
  "terraform-fmt",
  "terraform-validate",
  // the native rule pack — `#arkwarden:ignore:arkwarden:<rule>: reason`. The bare
  // form (`#arkwarden:ignore:<rule>: reason`) also works via `ruleMatches`.
  NATIVE_SOURCE,
]);

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const INLINE_DIRECTIVE = /#\s*arkwarden:ignore:(.+)$/i;
const EXPIRES_TOKEN = /\b(?:expires|until)=(\d{4}-\d{2}-\d{2})\b/i;

function splitRuleAndReason(rest: string): { rule: string; reason: string } | null {
  const parts = rest.split(":");
  if (parts.length < 2) return null;
  const first = (parts[0] ?? "").trim();
  let rule: string;
  let reasonParts: string[];
  if (NAMESPACES.has(first.toLowerCase()) && parts.length >= 3) {
    rule = `${first}:${(parts[1] ?? "").trim()}`;
    reasonParts = parts.slice(2);
  } else {
    rule = first;
    reasonParts = parts.slice(1);
  }
  const reason = reasonParts.join(":").trim();
  if (!rule || !reason) return null;
  return { rule, reason };
}

function extractExpiry(reason: string): {
  reason: string;
  expires: string | null;
} {
  const match = reason.match(EXPIRES_TOKEN);
  if (!match) return { reason, expires: null };
  const cleaned = reason
    .replace(EXPIRES_TOKEN, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return { reason: cleaned, expires: match[1] ?? null };
}

export function parseInlineSuppressions(content: string, file: string): ParsedSuppressions {
  const suppressions: Suppression[] = [];
  const warnings: string[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const directive = line.match(INLINE_DIRECTIVE);
    if (!directive) continue;
    const split = splitRuleAndReason((directive[1] ?? "").trim());
    if (!split) {
      warnings.push(
        `${file}:${i + 1}: #arkwarden:ignore needs <rule>:<reason> — "${line.trim()}" ignored`,
      );
      continue;
    }
    const { reason: rawReason, expires } = extractExpiry(split.reason);
    // LLM01. The reason is free text written by whoever authored the file under
    // examination, and it travels a long way: into the agent's context via
    // `terraform_scan`'s `suppressed[].suppression`, and outward into the SARIF
    // suppression justification and the PR body. Neutralise the markup here, at
    // the single parse point, rather than at each of those surfaces. The
    // directive is matched per line, so the newline collapse is a no-op and the
    // reason stays readable. A reason that neutralises to nothing was never a
    // reason — it falls into the existing "needs a reason" warning below.
    const reason = neutralizeMarkup(rawReason);
    if (!reason) {
      warnings.push(`${file}:${i + 1}: #arkwarden:ignore needs a reason — ignored`);
      continue;
    }
    suppressions.push({
      source: "inline",
      rule: split.rule,
      reason,
      expires,
      paths: [],
      resources: [],
      file,
      line: i + 1,
    });
  }
  return { suppressions, warnings };
}

interface NativePattern {
  tool: string;
  re: RegExp;
}

// Native scanner skip directives. The owning scanner already honours these (so the
// finding never reaches ArkWarden), but we parse them too so a native skip is
// VISIBLE in ArkWarden's unified audit trail — carrying the scanner provenance —
// instead of silently vanishing. `#arkwarden:ignore` (above) remains the portable,
// reason-mandatory form; these stay honoured by their own scanners (pass-through).
const NATIVE_PATTERNS: readonly NativePattern[] = [
  // checkov:skip=CKV_AWS_20[:optional reason]
  {
    tool: "checkov",
    re: /(?:#|\/\/)\s*checkov:skip=([A-Za-z0-9_]+)(?::\s*(.*\S))?\s*$/i,
  },
  // tfsec:ignore:rule[:exp:YYYY-MM-DD]
  {
    tool: "tfsec",
    re: /(?:#|\/\/)\s*tfsec:ignore:([A-Za-z0-9._-]+)(?::exp:(\d{4}-\d{2}-\d{2}))?\s*$/i,
  },
  // trivy:ignore:rule [exp:YYYY-MM-DD]
  {
    tool: "trivy",
    re: /(?:#|\/\/)\s*trivy:ignore:([A-Za-z0-9._\-*]+)(?:\s+exp:(\d{4}-\d{2}-\d{2}))?\s*$/i,
  },
];

/** A native scanner-skip directive with its source location — the line-aware shape
 *  behind both the suppression pipeline and the orphan-skip audit. */
export interface NativeSkip {
  tool: string;
  /** namespaced rule, e.g. "checkov:CKV_AWS_20" — matches a concern's `rule_id`. */
  rule: string;
  reason: string;
  expires: string | null;
  file: string;
  /** 1-based line of the directive. */
  line: number;
}

/** Collect every native scanner-skip directive in a file, WITH line numbers. The
 *  single source of truth for native-skip parsing (used by the suppression pipeline
 *  and the orphan-skip audit). At most one directive per line. */
export function collectNativeSkips(content: string, file: string): NativeSkip[] {
  const out: NativeSkip[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    for (const { tool, re } of NATIVE_PATTERNS) {
      const m = line.match(re);
      if (!m) continue;
      const ruleId = (m[1] ?? "").trim();
      if (!ruleId) break;
      // checkov captures a reason in group 2; tfsec/trivy capture an expiry there.
      // The reason is repo-authored free text — neutralised for the same reason
      // as `parseInlineSuppressions` below, and it reaches one channel that form
      // doesn't: `orphan_native_skips[].reason`, which is surfaced precisely
      // because nothing else audits it.
      const reason = tool === "checkov" ? neutralizeMarkup(m[2] ?? "") : "";
      const expires = tool === "checkov" ? null : (m[2] ?? null);
      out.push({
        tool,
        rule: `${tool}:${ruleId}`,
        reason: reason || `Native ${tool} skip directive`,
        expires,
        file,
        line: i + 1,
      });
      break; // at most one directive per line
    }
  }
  return out;
}

/**
 * Parse native scanner skip directives (`#checkov:skip=…`, `#tfsec:ignore:…`,
 * `#trivy:ignore:…`) into the unified `Suppression` shape so they can be honoured
 * and audited alongside `#arkwarden:ignore`. Native skips don't mandate a reason
 * (their tools don't), so a synthetic one records the provenance. The rule is
 * namespaced (`checkov:CKV_AWS_20`) so it matches a surviving concern's `rule_id`.
 */
export function parseNativeSuppressions(content: string, file: string): ParsedSuppressions {
  const suppressions: Suppression[] = collectNativeSkips(content, file).map((s) => ({
    source: "inline",
    resources: [],
    tool: s.tool,
    rule: s.rule,
    reason: s.reason,
    expires: s.expires,
    paths: [],
    file: s.file,
    line: s.line,
  }));
  return { suppressions, warnings: [] };
}

/**
 * Native skips that NO concern corresponds to — the owning scanner already dropped
 * the finding (or the rule never fired), so the skip is invisible to ArkWarden's
 * gate and posture. Surfacing these keeps scanner-native suppressions auditable
 * (a `#checkov:skip` can silently hide a real issue forever). A skip "matches" a
 * concern when its rule matches (exact / bare / `:suffix`) AND the file is the same.
 * Canonical cross-rule matching (a trivy skip vs a checkov concern for the *same*
 * issue) is a future taxonomy refinement — see `taxonomy.ts`.
 */
export function findOrphanNativeSkips(skips: NativeSkip[], concerns: Concern[]): NativeSkip[] {
  return skips.filter(
    (s) => !concerns.some((c) => c.location.file === s.file && ruleMatches(s.rule, c)),
  );
}

export interface NativeSkipAudit {
  /** every native skip found in the scanned tree. */
  skips: NativeSkip[];
  /** the subset with no corresponding concern (the audit signal). */
  orphans: NativeSkip[];
}

/**
 * Walk a file list, collect native skips, and partition them against the scan's
 * concern set. `read` returns a file's content or null (missing). Pure given its
 * inputs, so it's unit-testable without a real tree.
 */
export function auditNativeSkips(
  files: string[],
  concerns: Concern[],
  read: (relPath: string) => string | null,
): NativeSkipAudit {
  const skips: NativeSkip[] = [];
  for (const f of files) {
    const content = read(f);
    if (content === null) continue;
    skips.push(...collectNativeSkips(content, f));
  }
  return { skips, orphans: findOrphanNativeSkips(skips, concerns) };
}

interface RawPolicyEntry {
  rule?: unknown;
  reason?: unknown;
  expires?: unknown;
  paths?: unknown;
  /** `resource: aws_s3_bucket.data` or a list — G13. */
  resource?: unknown;
  resources?: unknown;
}

function normalizePaths(value: unknown): string[] {
  if (typeof value === "string") {
    return value
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(value)) {
    return value
      .filter((v): v is string => typeof v === "string")
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return [];
}

export function parseSuppressionPolicy(raw: string, format: "yaml" | "json"): ParsedSuppressions {
  const label = format === "json" ? CONFIG_FILE_JSON : CONFIG_FILE;
  const suppressions: Suppression[] = [];
  const warnings: string[] = [];
  let doc: unknown;
  try {
    if (format === "json") {
      if (raw.trim() === "") return { suppressions, warnings };
      doc = JSON.parse(raw);
    } else {
      doc = parseYaml(raw);
    }
  } catch {
    return { suppressions, warnings };
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { suppressions, warnings };
  const block = (doc as Record<string, unknown>).suppressions;
  if (block === undefined) return { suppressions, warnings };
  if (!Array.isArray(block)) {
    warnings.push(`${label}: "suppressions" must be a list of { rule, reason } entries — ignored`);
    return { suppressions, warnings };
  }
  block.forEach((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      warnings.push(`${label}: suppressions[${idx}] must be a mapping — ignored`);
      return;
    }
    const e = entry as RawPolicyEntry;
    const rule = typeof e.rule === "string" ? e.rule.trim() : "";
    // Neutralised like the two inline forms above, so all three suppression
    // sources are treated identically at their parse point. This one is
    // base-ref-read (a fork PR cannot introduce it), but it is the only form
    // that can carry a multi-line YAML scalar — exactly the shape that renders
    // as its own section in a PR body.
    const reason = typeof e.reason === "string" ? neutralizeMarkup(e.reason) : "";
    if (!rule || !reason) {
      warnings.push(
        `${label}: suppressions[${idx}] needs a non-empty "rule" and "reason" — ignored`,
      );
      return;
    }
    let expires: string | null = null;
    if (e.expires !== undefined && e.expires !== null) {
      const exp = String(e.expires).trim();
      if (!ISO_DATE.test(exp)) {
        warnings.push(
          `${label}: suppressions[${idx}] "expires" must be YYYY-MM-DD — entry ignored`,
        );
        return;
      }
      expires = exp;
    }
    // `resource:` and `resources:` are the same field; accepting both spellings
    // costs one line and removes the commonest possible authoring mistake.
    const resources = [...normalizePaths(e.resource), ...normalizePaths(e.resources)];
    const paths = normalizePaths(e.paths);
    // a path glob this dialect reads literally (`{a,b}`, `[ab]`, `!x`, `dir/`) matches
    // nothing the author meant, so the suppression would silently cover no finding
    for (const glob of paths) {
      const problem = validateGlob(glob);
      if (problem !== null) {
        warnings.push(
          `${label}: suppressions[${idx}] path "${glob}" ${problem} — it is matched literally`,
        );
      }
    }
    suppressions.push({
      source: "policy",
      rule,
      reason,
      expires,
      paths,
      resources,
      file: null,
    });
  });
  return { suppressions, warnings };
}

/**
 * The `suppressions:` block of the first config file found under `cwd`. The file is read the way
 * the run's config is ({@link readConfigFile}): a symlink, a non-regular file or an oversized one
 * throws rather than reading as "no waivers".
 */
export function loadSuppressionPolicy(cwd: string | undefined): ParsedSuppressions {
  const root = cwd ?? process.cwd();
  for (const name of ARKWARDEN_CONFIG_FILENAMES) {
    const raw = readConfigFile(join(root, name), name);
    if (raw === null) continue;
    return parseSuppressionPolicy(raw, name.endsWith(".json") ? "json" : "yaml");
  }
  return { suppressions: [], warnings: [] };
}

/**
 * The suppression policy that APPLIES to this run.
 *
 * On a pull-request run the `suppressions:` block is read from the **base ref**,
 * not the PR's head: a waiver is an accepted risk, and accepting it is exactly
 * what the review is for. Letting a PR silence the finding that would otherwise
 * block it is the self-approval hole the two-person SoD on waivers exists
 * to close — this closes the file-shaped version of it. A PR that adds a waiver
 * still sees the finding; the waiver applies from the next run on the merged base.
 *
 * A run that is not a PR reads the checkout. A PR run whose base ref can't be read
 * (shallow clone) applies no waiver at all, with a warning — never the head's copy.
 */
export function loadSuppressionPolicyForRun(cwd: string | undefined): ParsedSuppressions {
  const root = cwd ?? process.cwd();
  const gated = gateBase();
  if (gated.kind === "none-trusted") {
    // the tree is a PR's own and no base can vouch for its waivers
    return {
      suppressions: [],
      warnings: [
        "this run checks out a pull request's own code but names no base to read the suppression " +
          "policy from, so none applies — a waiver the change wrote cannot silence the findings " +
          "reviewing it.",
      ],
    };
  }
  if (gated.kind === "not-a-pr") return loadSuppressionPolicy(root);
  const baseRef = gated.ref;

  const source = readConfigAtBaseRef(root, baseRef);
  if (source.kind === "unavailable") {
    // the head's file is the PR's own: with no base to vouch for it, no waiver applies
    const headCount = loadSuppressionPolicy(root).suppressions.length;
    return {
      suppressions: [],
      warnings: [
        `could not read the base ref (${baseRef}) to resolve the suppression policy, so none ` +
          `applies${headCount > 0 ? ` (ignoring this ref's ${headCount} suppression(s))` : ""} — a ` +
          "waiver the change wrote cannot silence the findings reviewing it. A shallow clone causes " +
          "this; `fetch-depth: 0` (or fetching the base branch) restores the check.",
      ],
    };
  }

  const base =
    source.kind === "file"
      ? parseSuppressionPolicy(source.raw, source.format)
      : { suppressions: [], warnings: [] };
  const headCount = loadSuppressionPolicy(root).suppressions.length;
  if (headCount !== base.suppressions.length) {
    base.warnings.push(
      `the suppression policy differs from the base ref (${source.ref}) — applying the BASE ` +
        `policy (${base.suppressions.length} entry/entries, not ${headCount}) so this change ` +
        "cannot waive the findings reviewing it. It takes effect once merged.",
    );
  }
  return base;
}

function toIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** `today` is `toIsoDate(now)`, computed once by the caller rather than per entry. */
function isActive(s: Suppression, today: string): boolean {
  if (!s.expires) return true;
  return s.expires >= today;
}

function ruleMatches(rule: string, concern: Concern): boolean {
  const wanted = rule.toLowerCase();
  const ruleId = concern.rule_id.toLowerCase();
  if (ruleId === wanted) return true;
  const prefix = `${concern.source.toLowerCase()}:`;
  const bare = ruleId.startsWith(prefix) ? ruleId.slice(prefix.length) : ruleId;
  if (bare === wanted) return true;
  if (ruleId.endsWith(`:${wanted}`)) return true;
  // a waiver written as AVD-AWS-0088 still names trivy ≥0.7x's AWS-0088, and back
  if (concern.source !== "trivy") return false;
  const wantedBare = wanted.startsWith("trivy:") ? wanted.slice("trivy:".length) : wanted;
  return canonicalTrivyRule(wantedBare) === canonicalTrivyRule(bare);
}

/**
 * Where a suppression reaches.
 *
 * An INLINE directive is line-scoped, the way its native counterparts are:
 * `#tfsec:ignore` and `#trivy:ignore` cover the line they sit on or the line
 * below, and `#checkov:skip` covers the resource block it sits inside. Until
 * 2026-08-28 the inline forms here were FILE-wide — one directive anywhere in a
 * file waived every matching concern in it, a strictly wider reach than the
 * same directive has under the tool that defines it. Now a directive matches a
 * concern on its own line, on the line immediately below (the above-the-line
 * placement), or anywhere in the same enclosing resource/data block (the
 * checkov placement). Two deliberate leftovers of the old reach: a concern
 * with NO line (a file-scoped finding like `terraform-fmt:unformatted`) is
 * matched by any directive in its file, because a file-scoped finding has no
 * line to put the directive on; and a directive parsed without a line keeps
 * the file-wide reach rather than silently matching nothing.
 */
function scopeMatches(
  s: Suppression,
  concern: Concern,
  resolveAddress: (file: string, line: number | null) => string | null,
): boolean {
  if (s.source !== "inline") {
    if (s.paths.length === 0) return true;
    return isPathAllowed(concern.location.file, s.paths);
  }
  if (s.file !== concern.location.file) return false;
  const concernLine = concern.location.line;
  if (concernLine === null || s.line === undefined) return true;
  if (concernLine === s.line || concernLine === s.line + 1) return true;
  const directiveAddress = resolveAddress(s.file, s.line);
  return (
    directiveAddress !== null &&
    directiveAddress === resolveAddress(concern.location.file, concernLine)
  );
}

/**
 * The `type.name` address of the resource/data block containing `line`, or null.
 *
 * A `Concern` carries file + line only — the wire contract has never had a
 * resource address — so scoping a waiver to one resource means asking the source
 * which block that line falls inside. Innermost wins: a `dynamic` or nested
 * block sits inside its resource, and the resource is the address a human wrote
 * in the waiver.
 *
 * Returns null for a line in no block at all (a provider block, a stray
 * comment), which a resource-scoped waiver must treat as NOT a match — guessing
 * would waive a finding the author never named.
 */
export function resourceAddressAt(content: string, line: number | null): string | null {
  if (line === null) return null;
  let best: { address: string; span: number } | null = null;
  for (const block of parseBlocks(content, ["resource", "data"])) {
    if (line < block.line || line > block.endLine) continue;
    const address = blockAddress(block);
    if (!address) continue;
    const span = block.endLine - block.line;
    if (!best || span < best.span) best = { address, span };
  }
  return best?.address ?? null;
}

/** Exact match, or a trailing-`*` prefix (`aws_s3_bucket.*`). Deliberately not
 *  a full glob: a waiver is a security-relevant statement, and `*` in the middle
 *  of an address reads as more precise than it is. */
function addressMatches(pattern: string, address: string): boolean {
  const p = pattern.trim();
  if (!p) return false;
  if (p.endsWith(".*")) return address.startsWith(p.slice(0, -1));
  if (p === "*") return true;
  return p === address;
}

/** True when the entry does not scope by resource, or the concern's enclosing
 *  resource matches one of the named addresses. */
function resourceMatches(
  s: Suppression,
  concern: Concern,
  resolveAddress: (file: string, line: number | null) => string | null,
): boolean {
  if (s.resources.length === 0) return true;
  const address = resolveAddress(concern.location.file, concern.location.line);
  if (address === null) return false;
  return s.resources.some((pattern) => addressMatches(pattern, address));
}

function matches(
  s: Suppression,
  concern: Concern,
  today: string,
  resolveAddress: (file: string, line: number | null) => string | null,
): boolean {
  return (
    isActive(s, today) &&
    ruleMatches(s.rule, concern) &&
    scopeMatches(s, concern, resolveAddress) &&
    resourceMatches(s, concern, resolveAddress)
  );
}

export interface ApplySuppressionsOptions {
  policy: Suppression[];
  cwd: string;
  now?: Date;
  readFile?: (relPath: string) => string | null;
  onWarn?: (warning: string) => void;
  /**
   * Called once per POLICY entry that matched nothing in this run.
   *
   * A waiver naming a rule id that does not exist — a typo, a renamed rule, a
   * scanner that no longer runs — is silently inert today: nothing is
   * suppressed, nothing is said, and the author believes a finding is covered
   * when it is not. That is the same class of hole `auditNativeSkips` closes
   * for native skips. Not an error: an entry can legitimately match nothing on
   * a clean tree, so this is a signal, never a gate.
   */
  onUnused?: (suppression: Suppression) => void;
  /**
   * Which INLINE directives may suppress. Absent: all of them. A pull-request
   * review passes one that admits only the directives the base already carries
   * (see {@link inlineDirectiveKey}), because an inline directive is policy the
   * PR itself wrote, and policy takes effect once it is merged.
   */
  inlineAccepted?: (directive: Suppression) => boolean;
}

export function applySuppressions(concerns: Concern[], opts: ApplySuppressionsOptions): Concern[] {
  const today = toIsoDate(opts.now ?? new Date());
  const readUncached = opts.readFile ?? ((rel) => defaultRead(opts.cwd, rel));
  // one read per file: the inline directives and the resource address both need
  // its text, and a tree with many concerns per file would otherwise read it
  // once per distinct line.
  const contentByFile = new Map<string, string | null>();
  const read = (file: string): string | null => {
    if (contentByFile.has(file)) return contentByFile.get(file) ?? null;
    const content = readUncached(file);
    contentByFile.set(file, content);
    return content;
  };
  // the policy entries still in force, filtered once; per file, inline
  // directives first, then policy, exactly as before.
  const activePolicy = opts.policy.filter((entry) => isActive(entry, today));
  const candidatesByFile = new Map<string, Suppression[]>();

  const candidatesFor = (file: string): Suppression[] => {
    const cached = candidatesByFile.get(file);
    if (cached) return cached;
    const content = read(file);
    const inline = content === null ? [] : collectInline(content, file, opts.onWarn);
    const accepted = opts.inlineAccepted ?? (() => true);
    const candidates = [
      ...inline.filter((entry) => isActive(entry, today) && accepted(entry)),
      ...activePolicy,
    ];
    candidatesByFile.set(file, candidates);
    return candidates;
  };

  // Memoises the ADDRESS per file+line, so repeat concerns on the same line cost
  // nothing; the parse itself is deduped one layer down by `parseBlocks`, which
  // memoises on the content string. That memo has an eviction budget, so on a
  // tree larger than the budget this still re-parses — acceptable because the
  // lookup is only reached at all when a waiver actually scopes by resource.
  const addressCache = new Map<string, string | null>();
  const resolveAddress = (file: string, line: number | null): string | null => {
    if (line === null) return null;
    const key = `${file}:${line}`;
    const cached = addressCache.get(key);
    if (cached !== undefined) return cached;
    const content = read(file);
    const address = content === null ? null : resourceAddressAt(content, line);
    addressCache.set(key, address);
    return address;
  };

  const used = new Set<Suppression>();
  const out = concerns.map((concern) => {
    const candidates = candidatesFor(concern.location.file);
    const hit = candidates.find((s) => matches(s, concern, today, resolveAddress));
    if (!hit) return concern;
    used.add(hit);
    return {
      ...concern,
      // A native skip keeps source "inline" (it IS an inline directive) but tags its
      // scanner provenance into the reason so the audit trail shows where it came from.
      suppression: {
        source: hit.source,
        reason: hit.tool ? `${hit.reason} [via ${hit.tool} skip]` : hit.reason,
        expires: hit.expires,
      },
    };
  });

  if (opts.onUnused) {
    // Only POLICY entries: an inline directive that matched nothing is already
    // covered by the native-skip orphan audit, and an inline entry in a file
    // with no concerns is the normal, quiet case.
    for (const entry of opts.policy) {
      if (!used.has(entry) && isActive(entry, today)) opts.onUnused(entry);
    }
  }

  return out;
}

function collectInline(
  content: string,
  file: string,
  onWarn: ((warning: string) => void) | undefined,
): Suppression[] {
  const inline = parseInlineSuppressions(content, file);
  // Also fold in native scanner skips so they're honoured + audited in one pipeline.
  const native = parseNativeSuppressions(content, file);
  if (onWarn) for (const w of [...inline.warnings, ...native.warnings]) onWarn(w);
  return [...inline.suppressions, ...native.suppressions];
}

function defaultRead(cwd: string, rel: string): string | null {
  try {
    return readFileSync(join(cwd, rel), "utf-8");
  } catch {
    return null;
  }
}

/**
 * Which inline directives may suppress on this run, for a caller that has no base checkout to
 * compare against (`assess`, the Azure DevOps gate). On a pull request run an inline directive is
 * policy the PR wrote, like a `suppressions:` entry, so only the ones the target branch already
 * carries apply. Undefined (every directive) when the run is not a pull request's. When the target
 * branch cannot be read, or none is named, no directive applies. With `countsOnly` (a log that counts
 * findings without naming them) the warning for a directive it ignores names no rule, file or line.
 */
export function inlineAcceptedForRun(
  cwd: string | undefined,
  { countsOnly = false }: { countsOnly?: boolean | undefined } = {},
): ((directive: Suppression) => boolean) | undefined {
  const root = cwd ?? process.cwd();
  const gated = gateBase();
  if (gated.kind === "not-a-pr") return undefined;
  const baseKeys = new Map<string, Set<string>>();
  const keysOnBase = (file: string): Set<string> => {
    const hit = baseKeys.get(file);
    if (hit) return hit;
    const keys = new Set<string>();
    if (gated.kind === "base") {
      try {
        const source = readFileAtBaseRef(root, gated.ref, file);
        if (source.kind === "file") {
          for (const d of inlineDirectivesOf(source.raw, file)) {
            keys.add(inlineDirectiveKey(source.raw, d));
          }
        }
      } catch {
        // the base could not be fetched: nothing on it can vouch for a directive
      }
    }
    baseKeys.set(file, keys);
    return keys;
  };
  return (directive) => {
    const file = directive.file ?? "";
    const head = defaultRead(root, file);
    const accepted = head !== null && keysOnBase(file).has(inlineDirectiveKey(head, directive));
    if (!accepted) {
      log.warning(
        countsOnly
          ? "» ignoring an inline suppression this pull request wrote: it applies once merged"
          : `» ignoring the inline suppression for "${neutralizeMarkup(directive.rule)}" at ${neutralizeMarkup(file)}:${directive.line ?? 0}: this pull request wrote it, so it applies once merged`,
      );
    }
    return accepted;
  };
}

export function suppressConcerns(
  concerns: Concern[],
  cwd: string,
  now?: Date,
  inlineAccepted?: (directive: Suppression) => boolean,
): Concern[] {
  const { suppressions, warnings } = loadSuppressionPolicyForRun(cwd);
  for (const w of warnings) log.warning(`» ${w}`);
  return applySuppressions(concerns, {
    policy: suppressions,
    cwd,
    ...(now ? { now } : {}),
    ...(inlineAccepted ? { inlineAccepted } : {}),
    onWarn: (w) => log.warning(`» ${w}`),
    onUnused: (s) =>
      log.warning(
        `» suppression for "${s.rule}" matched nothing this run — check the rule id ` +
          "(a typo or a renamed rule waives nothing, silently)",
      ),
  });
}

/** Every inline directive in a file: `#arkwarden:ignore` and the native scanner skips. */
export function inlineDirectivesOf(content: string, file: string): Suppression[] {
  return collectInline(content, file, undefined);
}

/**
 * What an inline directive is ABOUT, independent of the line number it sits on:
 * file, rule, scanner, and the resource it annotates (the enclosing block, or
 * the block header on the next line for the above-the-resource placement). The
 * same directive on the same resource in two trees has the same key, so a
 * review can tell the directives a PR added from the ones it inherited.
 */
export function inlineDirectiveKey(content: string, directive: Suppression): string {
  const line = directive.line ?? 0;
  const lines = content.split(/\r?\n/);
  let anchor = resourceAddressAt(content, line);
  if (anchor === null) {
    for (let i = line; i < lines.length; i++) {
      const text = (lines[i] ?? "").trim();
      if (text === "" || text.startsWith("#") || text.startsWith("//")) continue;
      anchor = text;
      break;
    }
  }
  return [
    directive.file ?? "",
    directive.rule.toLowerCase(),
    directive.tool ?? "",
    anchor ?? "",
  ].join("\u0000");
}
