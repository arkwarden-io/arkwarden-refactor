/**
 * Reusable proven-fix memory — "deterministic where safe, proven every time".
 *
 * When a remediation passes the `✗→✓` proof (`terraform_verify_remediation`), the
 * finding-TYPE that was fixed (its `source|bareRule` shape, plus the cross-scanner
 * `canonical_class`) and the guidance that fixed it are captured as a *pattern*.
 * On a later run — the SAME repo, or any repo in the fleet via Cloud — when a
 * finding of that type appears, the pattern is offered to the fixer as a proven
 * starting point.
 *
 * The moat is untouched: a pattern is a PRIOR, never an action. The fixer still
 * edits this repo's own resources and the run STILL re-scans `✗→✓` per target
 * before any PR — a pattern is never blind-applied. This module is the pure core
 * (identity, capture, merge, match, (de)serialize); the file read lives in
 * `loadFixMemory` and everything else is unit-testable.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FIX_MEMORY_FILE } from "#app/brand";
import {
  evidenceForEgress,
  redactEgress,
  snippetForEgress,
} from "#app/mcp/terraform/egressRedaction";
import { bareRuleOf, type Concern } from "#app/scan/index";

export const FIX_MEMORY_FILENAME = FIX_MEMORY_FILE;

/** Keep the wire + local file bounded — a pattern is a hint, not the whole file. */
const MAX_DESCRIPTION = 400;
const MAX_BEFORE_EXAMPLE = 1200;

/**
 * A proven-fix pattern. Freshly CAPTURED patterns carry only the identity +
 * guidance (no stats); LIBRARY entries (loaded from Cloud / a local file) also
 * carry the reuse stats and the operator `disabled` flag. The finding-TYPE key
 * (`finding_type`) is file-independent on purpose — the whole point is to reuse
 * across files and repos.
 */
export interface ProvenFixPattern {
  /** the finding-TYPE shape: `source|bareRule` (file-independent). The match key. */
  finding_type: string;
  /** producing scanner, when known (null for reviewer-loaded concerns). */
  source: string | null;
  /** cross-scanner canonical class (e.g. "aws-s3-encryption"), when recognised. */
  canonical_class: string | null;
  category: string;
  /** human label — the namespaced rule id (e.g. "trivy:AVD-AWS-0088"). */
  title: string;
  /** the scanner's "what is wrong" message, trimmed + capped. */
  description: string | null;
  /** the remediation guidance that proved out (trivy Resolution / fmt hint / …). */
  remediation_hint: string | null;
  /** a representative BEFORE snippet from the repo the pattern was proven on —
   *  a concrete example for the fixer to adapt, never a patch to apply verbatim. */
  before_example: string | null;
  // ── stats (library entries only; absent on fresh captures) ──
  /** how many times this type went `✗→✓` (across the fleet, from Cloud). */
  times_proven?: number;
  /** distinct repos it's been proven on. */
  repos_count?: number;
  /** ISO timestamp of the most recent proof. */
  last_proven?: string;
  /** operator retired this pattern in the dashboard — never offered to the fixer. */
  disabled?: boolean;
}

/** The finding-TYPE identity: `source|bareRule`, file-independent (unlike
 *  `concernKeyOf`, which folds in the file). Two instances of the same rule in
 *  different files/repos share this key — the reuse unit. */
export function findingTypeOf(c: Pick<Concern, "source" | "rule_id">): string {
  return canonicalFindingType(`${c.source}|${bareRuleOf(c.source, c.rule_id)}`);
}

/**
 * One key per trivy check. Trivy ≥0.7x reports `AWS-0088` where earlier releases
 * said `AVD-AWS-0088`; both become the documented `trivy|AVD-AWS-0088`, so a fix
 * proven under one trivy version is offered under the other. Applied to stored
 * patterns as they load, which migrates old keys on read. The Cloud folds keys
 * the same way at ingest (`canonicalFindingType` in its report-ingest).
 */
function canonicalFindingType(findingType: string): string {
  const match = /^trivy\|(?:avd-)?([a-z]+-\d+)$/i.exec(findingType);
  return match ? `trivy|AVD-${match[1]!.toUpperCase()}` : findingType;
}

// `unknown` on purpose: the guard (`isProvenFixPattern`) only type-checks the
// identity fields, so the OPTIONAL fields of a hand-edited file can be any JSON
// value — a non-string here must degrade to null, never throw.
function cap(text: unknown, max: number): string | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/** Re-apply the size caps to a pattern from an UNTRUSTED source (a committed
 *  local file or the Cloud library blob) — captures are already capped, but a
 *  hand-edited/garbage file must not bloat the fixer prompt with an unbounded
 *  before-example, and a wrong-typed optional field must not crash the run
 *  (`last_proven` feeds a `localeCompare` sort). Pure. */
function capPattern(p: ProvenFixPattern): ProvenFixPattern {
  const { last_proven, ...rest } = p;
  return {
    ...rest,
    finding_type: canonicalFindingType(p.finding_type),
    description: cap(p.description, MAX_DESCRIPTION),
    remediation_hint: cap(p.remediation_hint, MAX_DESCRIPTION),
    before_example: cap(p.before_example, MAX_BEFORE_EXAMPLE),
    ...(typeof last_proven === "string" ? { last_proven } : {}),
  };
}

/** Build a fresh pattern from a concern that just proved out `✗→✓`. Pure. */
export function captureProvenFix(c: Concern): ProvenFixPattern {
  return {
    finding_type: findingTypeOf(c),
    source: c.source,
    canonical_class: c.canonical_class ?? null,
    category: c.category,
    title: c.rule_id,
    // the pattern is committed to the repo's fix library and sent to the org library
    // other repositories read, so the repo-derived text is scrubbed first
    description: cap(evidenceForEgress(c), MAX_DESCRIPTION),
    remediation_hint: cap(redactEgress(c.remediation_hint), MAX_DESCRIPTION),
    before_example: cap(snippetForEgress(c), MAX_BEFORE_EXAMPLE),
  };
}

/**
 * De-duplicate a run's captures to one pattern per finding-type. When the same
 * type is proven on several concerns this run, keep the FIRST that carries a
 * before-example (a concrete example beats none), else the first seen — the
 * order is otherwise stable so the wire is deterministic.
 */
export function dedupeCaptures(captures: ProvenFixPattern[]): ProvenFixPattern[] {
  const byType = new Map<string, ProvenFixPattern>();
  for (const p of captures) {
    const existing = byType.get(p.finding_type);
    if (!existing) {
      byType.set(p.finding_type, p);
    } else if (!existing.before_example && p.before_example) {
      byType.set(p.finding_type, p);
    }
  }
  return [...byType.values()];
}

/**
 * Match a loaded library against the CURRENT scan's concerns: return the patterns
 * whose finding-type is present in this scan (deduped, `disabled` excluded),
 * newest-proven first, capped. This is what the fixer is offered — a proven prior
 * for the exact finding-types it's about to fix. Pure.
 */
export function matchPatternsForConcerns(
  library: ProvenFixPattern[],
  concerns: Pick<Concern, "source" | "rule_id">[],
  max = 25,
): ProvenFixPattern[] {
  const present = new Set(concerns.map(findingTypeOf));
  const seen = new Set<string>();
  const matched = library.filter((p) => {
    if (p.disabled) return false;
    if (!present.has(p.finding_type)) return false;
    if (seen.has(p.finding_type)) return false;
    seen.add(p.finding_type);
    return true;
  });
  matched.sort((a, b) => (b.last_proven ?? "").localeCompare(a.last_proven ?? ""));
  return matched.slice(0, max);
}

export interface FixMemoryFile {
  version: 1;
  /** ISO timestamp of the last write (informational). */
  updated?: string;
  patterns: ProvenFixPattern[];
}

/**
 * Merge freshly-captured patterns into a local library, keyed by finding-type:
 * bump `times_proven`, advance `last_proven`, and prefer a non-empty
 * before-example/hint over an empty one. The local file is single-repo memory
 * (the fleet count lives in Cloud), so `repos_count` stays 1 here. Pure.
 */
export function mergeFixMemory(
  existing: ProvenFixPattern[],
  captured: ProvenFixPattern[],
  provenAt: string,
): ProvenFixPattern[] {
  const byType = new Map<string, ProvenFixPattern>();
  for (const p of existing) byType.set(p.finding_type, { ...p });
  for (const cap of dedupeCaptures(captured)) {
    const prior = byType.get(cap.finding_type);
    if (!prior) {
      byType.set(cap.finding_type, {
        ...cap,
        times_proven: 1,
        repos_count: 1,
        last_proven: provenAt,
      });
      continue;
    }
    byType.set(cap.finding_type, {
      ...prior,
      // refresh the guidance/example from the newest proof when it has richer content.
      description: cap.description ?? prior.description,
      remediation_hint: cap.remediation_hint ?? prior.remediation_hint,
      before_example: cap.before_example ?? prior.before_example,
      canonical_class: cap.canonical_class ?? prior.canonical_class,
      times_proven: (prior.times_proven ?? 0) + 1,
      repos_count: prior.repos_count ?? 1,
      last_proven: provenAt,
      // a locally-retired pattern stays retired even after a fresh local proof.
      ...(prior.disabled ? { disabled: true } : {}),
    });
  }
  return [...byType.values()].sort((a, b) =>
    (b.last_proven ?? "").localeCompare(a.last_proven ?? ""),
  );
}

export function serializeFixMemory(patterns: ProvenFixPattern[], updated: string): FixMemoryFile {
  return { version: 1, updated, patterns };
}

/** Parse fix-memory JSON into a pattern list; tolerant of a malformed/old file (→ null). */
export function parseFixMemory(raw: string): ProvenFixPattern[] | null {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object") return null;
  const patterns = (doc as { patterns?: unknown }).patterns;
  if (!Array.isArray(patterns)) return null;
  return patterns.filter(isProvenFixPattern).map(capPattern);
}

/** Structural guard for one untrusted pattern (from a file or the Cloud library). */
function isProvenFixPattern(value: unknown): value is ProvenFixPattern {
  if (!value || typeof value !== "object") return false;
  const p = value as Record<string, unknown>;
  return (
    typeof p.finding_type === "string" &&
    p.finding_type.length > 0 &&
    typeof p.title === "string" &&
    typeof p.category === "string"
  );
}

/** The pre-rename filename (shipped through v0.3.x as "fix-memory"). Still read
 *  as a fallback so a repo that committed its library under the old name keeps
 *  its in-repo recall across the upgrade instead of silently losing it. */
const LEGACY_FIX_MEMORY_FILENAME = FIX_MEMORY_FILENAME.replace(".fix-library.", ".fix-memory.");

/** Load `.arkwarden.fix-library.json` under `cwd` (falling back to the legacy
 *  `.arkwarden.fix-memory.json` name); [] when absent/unreadable/malformed.
 *  The parse sits INSIDE the try: this loader runs before main()'s error
 *  handling, so a malformed committed file must degrade, never crash the run. */
export function loadFixMemory(cwd: string | undefined): ProvenFixPattern[] {
  const root = cwd ?? process.cwd();
  for (const filename of [FIX_MEMORY_FILENAME, LEGACY_FIX_MEMORY_FILENAME]) {
    try {
      return parseFixMemory(readFileSync(join(root, filename), "utf-8")) ?? [];
    } catch {
      // absent or unreadable — try the legacy name, then give up quietly.
    }
  }
  return [];
}

/**
 * Coerce an untrusted library payload (the Cloud run-context `provenFixes` blob)
 * into typed patterns, keeping only structurally-valid, non-disabled entries.
 * Pure — the wire boundary can't be typechecked across repos.
 */
export function coerceLibrary(raw: unknown): ProvenFixPattern[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isProvenFixPattern).map(capPattern);
}
