/**
 * Baseline + gate (2c).
 *
 * A committed `.arkwarden.baseline.json` records the line-independent keys of the
 * concerns that already existed when the baseline was taken. With a baseline in
 * place the check fails only on findings that are NEW relative to it (and at or
 * above the gate severity) — so a first scan on a messy repo doesn't fail the
 * build wholesale, and the team isn't pushed to suppress everything at once.
 *
 * The gate defaults to High/Critical: only NEW high/critical findings fail the
 * check. Lower-severity findings are still reported (and counted) — just not
 * gated — matching the Checkov/tfsec "baseline + severity gate" convention.
 *
 * `arkwarden-refactor assess --write-baseline` writes the file. Each write also keeps a
 * resolved ledger: keys an earlier baseline accepted and a later scan no longer
 * found, so a finding the team fixed is named as reintroduced if it returns.
 *
 * Pure apart from `loadBaseline*` / `loadResolvedLedger` / `writeBaseline`,
 * which are the only file access; the gate evaluation is fully unit-testable.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BASELINE_FILE } from "#app/brand";
import { compareText } from "#app/mcp/terraform/text";
import { type Concern, concernKeyOf, SEVERITY_RANK, type Severity } from "#app/mcp/terraform/types";
import { BaseRefUnavailableError, readFileAtBaseRef } from "#app/utils/config/baseRefRead";
import { type GateBase, gateBase } from "#app/utils/config/gateBaseRef";

export const BASELINE_FILENAME = BASELINE_FILE;

/** Findings at/above this severity fail the gate. High = high + critical. */
const DEFAULT_GATE_SEVERITY: Severity = "high";

export interface BaselineFile {
  version: 1;
  /** ISO date the baseline was taken (informational). */
  created?: string;
  /** line-independent concern keys (see `concernKeyOf`) present at baseline time. */
  keys: string[];
  /**
   * The resolved ledger: keys an EARLIER baseline accepted that a later one no
   * longer saw, with the date that write first noticed. A finding whose key is
   * here is reported as reintroduced (see `lineage.ts`). Optional and additive:
   * a file without it is the same version, and older readers ignore it.
   */
  resolved?: ResolvedEntry[];
  /**
   * What each accepted key stands for. A key is a hash, so without this the
   * ledger could say THAT something was fixed but never WHAT — and an advisory
   * that cannot name the rule cannot warn anyone off reintroducing it.
   */
  index?: Record<string, FindingRef>;
}

interface FindingRef {
  rule_id: string;
  file: string;
}

interface ResolvedEntry extends Partial<FindingRef> {
  key: string;
  /** ISO date of the baseline write that first found the key gone. */
  resolved_at: string;
}

/** The serialized baseline for the current concern set, with no ledger. */
export function serializeBaseline(concerns: Concern[], created: string): BaselineFile {
  const keys = Array.from(new Set(concerns.map((c) => concernKeyOf(c)))).sort();
  return { version: 1, created, keys };
}

/**
 * The next baseline, carrying the resolved ledger forward from `previous`.
 *
 * - a key the previous baseline accepted and this scan no longer has is
 *   resolved as of `created`;
 * - a ledger entry keeps its ORIGINAL date, so re-writing the baseline never
 *   makes an old fix look recent;
 * - a ledger key that is present again leaves the ledger: the author is
 *   re-accepting it into `keys` with this write, and a finding cannot be both
 *   accepted and reported as having returned.
 */
export function nextBaseline(
  concerns: Concern[],
  previous: BaselineFile | null,
  created: string,
): BaselineFile {
  const next = serializeBaseline(concerns, created);
  const current = new Set(next.keys);
  const index: Record<string, FindingRef> = {};
  for (const c of concerns) {
    index[concernKeyOf(c)] ??= { rule_id: c.rule_id, file: c.location.file };
  }
  const resolved = new Map<string, ResolvedEntry>();
  for (const entry of previous?.resolved ?? []) {
    if (!current.has(entry.key) && !resolved.has(entry.key)) resolved.set(entry.key, entry);
  }
  for (const key of previous?.keys ?? []) {
    if (!current.has(key) && !resolved.has(key)) {
      resolved.set(key, { key, resolved_at: created, ...previous?.index?.[key] });
    }
  }
  const sortedIndex = Object.fromEntries(
    Object.entries(index).sort(([a], [b]) => compareText(a, b)),
  );
  return {
    ...next,
    ...(Object.keys(sortedIndex).length > 0 ? { index: sortedIndex } : {}),
    ...(resolved.size > 0
      ? { resolved: [...resolved.values()].sort((a, b) => compareText(a.key, b.key)) }
      : {}),
  };
}

/** Parse the whole baseline document; null when malformed. Tolerant of a
 *  malformed `resolved` list, which degrades to empty rather than rejecting
 *  the keys the gate depends on. */
export function parseBaselineFile(raw: string): BaselineFile | null {
  const keys = parseBaseline(raw);
  if (!keys) return null;
  const doc = JSON.parse(raw) as { created?: unknown; resolved?: unknown; index?: unknown };
  const resolved = Array.isArray(doc.resolved)
    ? doc.resolved.flatMap((e: unknown): ResolvedEntry[] => {
        if (!e || typeof e !== "object") return [];
        const { key, resolved_at, rule_id, file } = e as Record<string, unknown>;
        if (typeof key !== "string" || typeof resolved_at !== "string") return [];
        return [
          {
            key,
            resolved_at,
            ...(typeof rule_id === "string" ? { rule_id } : {}),
            ...(typeof file === "string" ? { file } : {}),
          },
        ];
      })
    : [];
  const index: Record<string, FindingRef> = {};
  if (doc.index && typeof doc.index === "object" && !Array.isArray(doc.index)) {
    for (const [key, ref] of Object.entries(doc.index)) {
      const { rule_id, file } = (ref ?? {}) as Record<string, unknown>;
      if (typeof rule_id === "string" && typeof file === "string") index[key] = { rule_id, file };
    }
  }
  return {
    version: 1,
    ...(typeof doc.created === "string" ? { created: doc.created } : {}),
    keys: [...keys],
    ...(resolved.length > 0 ? { resolved } : {}),
    ...(Object.keys(index).length > 0 ? { index } : {}),
  };
}

/** The whole baseline document under `cwd`; null when absent or malformed. */
export function loadBaselineFile(cwd: string | undefined): BaselineFile | null {
  try {
    return parseBaselineFile(readFileSync(join(cwd ?? process.cwd(), BASELINE_FILENAME), "utf-8"));
  } catch {
    return null;
  }
}

/**
 * Write the baseline for `concerns` under `cwd`, carrying the resolved ledger
 * forward from the file already there (see `nextBaseline`). An unreadable or
 * malformed existing file is treated as absent: its ledger cannot be recovered,
 * and refusing to write would leave the repo with no baseline at all.
 */
export function writeBaseline(cwd: string, concerns: Concern[], created: string): BaselineFile {
  const next = nextBaseline(concerns, loadBaselineFile(cwd), created);
  writeFileSync(join(cwd, BASELINE_FILENAME), `${JSON.stringify(next, null, 2)}\n`, "utf-8");
  return next;
}

/**
 * The resolved ledger as `key → resolved_at`, read from this checkout's
 * baseline. Empty when there is no baseline or no ledger. Head copy on purpose:
 * unlike the gate, nothing is decided on it — a PR that edits the ledger can
 * only change what is LABELLED reintroduced, never what fails the build.
 */
export function loadResolvedLedger(cwd: string | undefined): Map<string, string> {
  return new Map((loadBaselineFile(cwd)?.resolved ?? []).map((e) => [e.key, e.resolved_at]));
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

/** Load `.arkwarden.baseline.json` under `cwd`; null when absent/unreadable/malformed. */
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
 * same fail-closed rule, as the suppression policy — see `baseRefConfig.ts`.
 */
export function loadBaselineForRun(
  cwd: string,
  gated: GateBase | string | undefined = gateBase(),
): { keys: Set<string> | null; note?: string } {
  const resolved: GateBase =
    typeof gated === "object" ? gated : gated ? { kind: "base", ref: gated } : gateBase();
  if (resolved.kind === "none-trusted") {
    return {
      keys: null,
      note:
        `this run checks out a pull request's own code but names no base to read ${BASELINE_FILENAME} ` +
        "from, so no baseline applies — a change cannot accept its own findings.",
    };
  }
  const head = loadBaseline(cwd);
  if (resolved.kind === "not-a-pr") return { keys: head };
  const baseRef = resolved.ref;
  const source = readFileAtBaseRef(cwd, baseRef, BASELINE_FILENAME);
  if (source.kind === "unavailable") {
    // the head's file is the PR's own: with no base to vouch for it, no baseline applies
    return {
      keys: null,
      note:
        `could not read the base ref (${baseRef}) to resolve ${BASELINE_FILENAME}, so no baseline ` +
        "applies — a change cannot accept its own findings. A shallow clone causes this; " +
        "`fetch-depth: 0` restores the check.",
    };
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
  return parseBaselineWithMeta(raw);
}

function parseBaselineWithMeta(raw: string): LoadedBaseline | null {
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

/**
 * The baseline `assess` diffs its report against. Like {@link loadBaselineForRun} it comes from the
 * BASE ref on a pull-request run, so a PR cannot rewrite the file to shrink the delta it is judged
 * by; a base that cannot be read means no baseline (never the PR's copy), with a `note` saying why.
 */
export function loadBaselineWithMetaForRun(
  cwd: string,
  gated: GateBase = gateBase(),
): { baseline: LoadedBaseline | null; note?: string } {
  if (gated.kind === "not-a-pr") return { baseline: loadBaselineWithMeta(cwd) };
  if (gated.kind === "none-trusted") {
    return {
      baseline: null,
      note:
        `this run checks out a pull request's own code but names no base to read ${BASELINE_FILENAME} ` +
        "from, so the report has no baseline to compare against.",
    };
  }
  let source: ReturnType<typeof readFileAtBaseRef>;
  try {
    source = readFileAtBaseRef(cwd, gated.ref, BASELINE_FILENAME);
  } catch (err) {
    if (!(err instanceof BaseRefUnavailableError)) throw err;
    source = { kind: "unavailable" };
  }
  if (source.kind === "unavailable") {
    return {
      baseline: null,
      note:
        `could not read the base ref (${gated.ref}) to resolve ${BASELINE_FILENAME}, so the report ` +
        "has no baseline to compare against rather than use the pull request's own copy.",
    };
  }
  return { baseline: source.kind === "file" ? parseBaselineWithMeta(source.raw) : null };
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
