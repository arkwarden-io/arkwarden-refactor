/**
 * Baseline + gate (2c).
 *
 * A committed `.terramend.baseline.json` records the line-independent keys of the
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
import { type Concern, concernKeyOf, SEVERITY_RANK, type Severity } from "#app/mcp/terraform/types";

export const BASELINE_FILENAME = ".terramend.baseline.json";

/** Findings at/above this severity fail the gate. High = high + critical. */
export const DEFAULT_GATE_SEVERITY: Severity = "high";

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

/** Load `.terramend.baseline.json` under `cwd`; null when absent/unreadable/malformed. */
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
  return { newConcerns, gating, pass: gating.length === 0, hasBaseline: baselineKeys !== null };
}
