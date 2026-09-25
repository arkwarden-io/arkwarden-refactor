/**
 * Baseline + gate (2c).
 *
 * A committed `.infraweaver.baseline.json` records the line-independent keys of the
 * concerns that already existed when the baseline was taken. With a baseline in
 * place the check fails only on findings that are NEW relative to it (and at or
 * above the gate severity) — so a first scan on a messy repo doesn't fail the
 * build wholesale, and the team isn't pushed to suppress everything at once.
 *
 * The gate defaults to High/Critical: only NEW high/critical findings fail the
 * check. Lower-severity findings are still reported (and counted) — just not
 * gated — matching the Checkov/tfsec "baseline + severity gate" convention.
 *
 * Pure module (the file read lives in `loadBaseline`); the gate evaluation is
 * fully unit-testable.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BASELINE_FILE } from "#app/brand";
import { type Concern, concernKeyOf, SEVERITY_RANK, type Severity } from "#app/mcp/terraform/types";
import { readFileAtBaseRef } from "#app/utils/config/baseRefRead";

export const BASELINE_FILENAME = BASELINE_FILE;

/** Findings at/above this severity fail the gate. High = high + critical. */
const DEFAULT_GATE_SEVERITY: Severity = "high";

export interface BaselineFile {
  version: 1;
  /** ISO date the baseline was taken (informational). */
  created?: string;
  /** line-independent concern keys (see `concernKeyOf`) present at baseline time. */
  keys: string[];
}

/** The serialized baseline for the current concern set (what a `--write-baseline` emits). */
export function serializeBaseline(concerns: Concern[], created: string): BaselineFile {
  const keys = Array.from(new Set(concerns.map((c) => concernKeyOf(c)))).sort();
  return { version: 1, created, keys };
}

/** Parse baseline JSON into a key set; tolerant of a malformed/old file (→ null). */
export function parseBaseline(raw: string): Set<string> | null {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object") return null;
  const keys = (doc as { keys?: unknown }).keys;
  if (!Array.isArray(keys)) return null;
  return new Set(keys.filter((k): k is string => typeof k === "string"));
}

/** Load `.infraweaver.baseline.json` under `cwd`; null when absent/unreadable/malformed. */
export function loadBaseline(cwd: string | undefined): Set<string> | null {
  const root = cwd ?? process.cwd();
  let raw: string;
  try {
    raw = readFileSync(join(root, BASELINE_FILENAME), "utf-8");
  } catch {
    return null;
  }
  return parseBaseline(raw);
}

/**
 * The baseline that APPLIES to this run's gate. On a pull-request run it is read
 * from the BASE ref: the baseline decides which findings count as "new", so a PR
 * that adds its own findings to it would pass the gate reviewing it. Same rule,
 * same honest degrade, as the suppression policy — see `baseRefConfig.ts`.
 */
export function loadBaselineForRun(
  cwd: string,
  baseRef: string | undefined = process.env.GITHUB_BASE_REF?.trim() || undefined,
): { keys: Set<string> | null; note?: string } {
  const head = loadBaseline(cwd);
  if (!baseRef) return { keys: head };
  const source = readFileAtBaseRef(cwd, baseRef, BASELINE_FILENAME);
  if (source.kind === "unavailable") {
    return head
      ? {
          keys: head,
          note:
            `could not read the base ref (${baseRef}) to resolve ${BASELINE_FILENAME} — using this ` +
            "ref's copy. A shallow clone causes this; `fetch-depth: 0` restores the check.",
        }
      : { keys: null };
  }
  const base = source.kind === "file" ? parseBaseline(source.raw) : null;
  const differs =
    (head === null) !== (base === null) ||
    (head !== null &&
      base !== null &&
      (head.size !== base.size || [...head].some((k) => !base.has(k))));
  return differs
    ? {
        keys: base,
        note:
          `${BASELINE_FILENAME} differs from the base ref (${source.ref}) — gating against the BASE ` +
          "baseline so this change cannot accept its own findings. It takes effect once merged.",
      }
    : { keys: base };
}

export interface LoadedBaseline {
  keys: Set<string>;
  /** ISO date the baseline was taken — the report's "since baseline (…)" label. */
  created: string | null;
}

/** Load the baseline WITH its `created` date (the report's delta needs both the
 *  keys to diff against and the date to label the comparison). Null when
 *  absent/unreadable/malformed. `loadBaseline` stays the keys-only path the gate uses. */
export function loadBaselineWithMeta(cwd: string | undefined): LoadedBaseline | null {
  const root = cwd ?? process.cwd();
  let raw: string;
  try {
    raw = readFileSync(join(root, BASELINE_FILENAME), "utf-8");
  } catch {
    return null;
  }
  const keys = parseBaseline(raw);
  if (!keys) return null;
  let created: string | null = null;
  try {
    const doc = JSON.parse(raw) as { created?: unknown };
    if (typeof doc.created === "string") created = doc.created;
  } catch {
    // parseBaseline already accepted the file, so this never throws — guard anyway.
  }
  return { keys, created };
}

export interface BaselineDelta {
  /** active keys NOT in the baseline — new since the checkpoint. */
  added: number;
  /** baseline keys no longer present — cleared since the checkpoint. */
  fixed: number;
  /** keys in both — carried, unchanged. */
  unchanged: number;
}

/**
 * The new / fixed / unchanged split of the current ACTIVE concern set against a
 * baseline checkpoint, keyed line-independently (`concernKeyOf`) so a line shift
 * never reads as a fix or a regression. Pure — the report's "what changed" line.
 */
export function baselineDelta(concerns: Concern[], baselineKeys: Set<string>): BaselineDelta {
  const current = new Set(concerns.map((c) => concernKeyOf(c)));
  let added = 0;
  let unchanged = 0;
  for (const key of current) {
    if (baselineKeys.has(key)) unchanged++;
    else added++;
  }
  let fixed = 0;
  for (const key of baselineKeys) if (!current.has(key)) fixed++;
  return { added, fixed, unchanged };
}

function meetsGate(severity: Severity, threshold: Severity): boolean {
  return SEVERITY_RANK[severity] >= SEVERITY_RANK[threshold];
}

export interface GateResult {
  /** active concerns whose key is NOT in the baseline (or all, when no baseline). */
  newConcerns: Concern[];
  /** the new concerns at/above the gate severity — these fail the check. */
  gating: Concern[];
  /** true = the gate passes (no new finding at/above the gate severity). */
  pass: boolean;
  /** whether a baseline was supplied (false ⇒ every active concern is "new"). */
  hasBaseline: boolean;
}

/**
 * Evaluate the gate. `concerns` should already be the ACTIVE set (suppressed
 * concerns excluded — a suppression keeps a finding out of the gate by design).
 * With no baseline (`baselineKeys` null) every active concern counts as new, so
 * the gate behaves as a plain High/Critical gate.
 */
export function evaluateGate(
  concerns: Concern[],
  baselineKeys: Set<string> | null,
  threshold: Severity = DEFAULT_GATE_SEVERITY,
): GateResult {
  const newConcerns = baselineKeys
    ? concerns.filter((c) => !baselineKeys.has(concernKeyOf(c)))
    : [...concerns];
  const gating = newConcerns.filter((c) => meetsGate(c.severity, threshold));
  return {
    newConcerns,
    gating,
    pass: gating.length === 0,
    hasBaseline: baselineKeys !== null,
  };
}
