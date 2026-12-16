/**
 * Work ordering and seed admission for a concern set: which remediation group
 * comes first when two are equally severe, and how much of an external findings
 * feed is let into the fix loop at all.
 *
 * Both adapt ideas from the planner in Google's Mantis toolkit (Apache-2.0),
 * narrowed to what a deterministic scanner pipeline actually needs:
 *
 *   - Priority bands. Mantis orders research targets never-examined first and
 *     clean-unchanged last, but never drops the last band — "arranging for an
 *     area to look clean once is precisely what an attacker with commit access
 *     would do". Our scanners already cover every file every run, so the band
 *     here only breaks ties inside a severity tier, where it decides which
 *     groups a `max_prs` budget reaches. Severity always outranks the band: a
 *     reintroduced low never jumps a new critical.
 *
 *   - Seed caps. Mantis admits at most a few findings per rule and a fixed
 *     total from a SAST seed, so one noisy rule cannot spend the verification
 *     budget. The same holds for an ingested CSPM feed or a third-party SARIF,
 *     where a single misfiring check can emit hundreds of alerts. Overflow is
 *     reported by rule, never dropped silently, and the most severe instances
 *     are the ones kept.
 */
import { type } from "arktype";
import {
  type Concern,
  type ConcernGroup,
  concernKeyOf,
  occurrenceKeys,
  PRIORITY_BANDS,
  type PriorityBand,
  SEVERITY_RANK,
} from "#app/scan/index";

export interface PrioritySignals {
  /**
   * How the committed baseline names a finding: its lineage key, which includes the enclosing
   * resource (the baseline format is version 2). With it, the keys below are compared as the
   * baseline holds them, with an occurrence ordinal where one resource has several hits of a rule;
   * without it a finding is keyed on scanner, rule and file only.
   */
  lineageOf?: (c: Concern) => string;
  /** concern keys the baseline's resolved ledger records as fixed */
  reintroducedKeys: ReadonlySet<string>;
  /** the baseline's accepted keys; null when there is no baseline (all new) */
  baselineKeys: ReadonlySet<string> | null;
  /** files changed vs the base branch; null when unknown */
  changedFiles: ReadonlySet<string> | null;
}

function bandOf(
  group: ConcernGroup,
  concerns: Concern[],
  signals: PrioritySignals,
  keyOf: (c: Concern) => string,
): PriorityBand {
  const keys = concerns.map(keyOf);
  if (keys.some((k) => signals.reintroducedKeys.has(k))) return "reintroduced";
  const baseline = signals.baselineKeys;
  const isNew = baseline === null || keys.some((k) => !baseline.has(k));
  const changedFiles = signals.changedFiles;
  const changed =
    changedFiles !== null && (group.files ?? [group.file]).some((f) => changedFiles.has(f));
  if (changed && isNew) return "changed-new";
  if (isNew) return "new";
  if (changed) return "changed";
  return "known";
}

/**
 * Label every group with its band and order ties within a severity tier by it.
 * Groups arrive sorted by severity; the sort is stable, so groups sharing a
 * severity and a band keep their incoming order. With no signals at all every
 * group lands in the same band and the order is exactly the input's.
 */
export function prioritizeGroups(
  groups: ConcernGroup[],
  concerns: Concern[],
  signals: PrioritySignals,
): ConcernGroup[] {
  const byId = new Map(concerns.map((c) => [c.id, c]));
  // an occurrence key depends on the whole set, so the keys are made once, over all of it
  const { lineageOf } = signals;
  const occurrence = lineageOf ? occurrenceKeys(concerns, lineageOf) : null;
  const keyById = new Map(concerns.map((c, i) => [c.id, occurrence?.[i] ?? concernKeyOf(c)]));
  const keyOf = (c: Concern) => keyById.get(c.id) ?? concernKeyOf(c);
  return groups
    .map((g, index) => {
      const members = g.concern_ids.flatMap((id) => {
        const c = byId.get(id);
        return c ? [c] : [];
      });
      const band = bandOf(g, members, signals, keyOf);
      return { group: { ...g, priority: band }, band, index };
    })
    .sort(
      (a, b) =>
        SEVERITY_RANK[b.group.severity] - SEVERITY_RANK[a.group.severity] ||
        PRIORITY_BANDS.indexOf(a.band) - PRIORITY_BANDS.indexOf(b.band) ||
        a.index - b.index,
    )
    .map(({ group }) => group);
}

export interface SeedCaps {
  /** most instances of one rule admitted */
  maxPerRule: number;
  /** most concerns admitted overall */
  maxTotal: number;
}

const DEFAULT_SEED_CAPS: SeedCaps = { maxPerRule: 5, maxTotal: 50 };

/** The cap parameters, shared by every tool that ingests an external feed. */
export const SeedCapParams = {
  "max_per_rule?": type("number.integer >= 0").describe(
    `most findings of one rule admitted into the fix loop, most severe first (default ${DEFAULT_SEED_CAPS.maxPerRule}; 0 = no cap). One misfiring rule in an external feed can emit hundreds of alerts — the rest are reported under \`capped\`, never dropped silently.`,
  ),
  "max_total?": type("number.integer >= 0").describe(
    `most findings admitted overall, most severe first (default ${DEFAULT_SEED_CAPS.maxTotal}; 0 = no cap).`,
  ),
} as const;

export function seedCapsFrom(input: { max_per_rule?: number; max_total?: number }): SeedCaps {
  return {
    maxPerRule: input.max_per_rule ?? DEFAULT_SEED_CAPS.maxPerRule,
    maxTotal: input.max_total ?? DEFAULT_SEED_CAPS.maxTotal,
  };
}

/** The `capped` block of a tool result; undefined when nothing was held back. */
export function cappedSummary(
  capped: Omit<SeedCapResult, "admitted"> | undefined,
): { count: number; by_rule: Record<string, number>; note: string } | undefined {
  if (!capped || capped.capped.length === 0) return undefined;
  return {
    count: capped.capped.length,
    by_rule: capped.cappedByRule,
    note: "held back by the admission caps, not dropped: fix the admitted findings first, or re-run with a higher max_per_rule / max_total (0 lifts a cap)",
  };
}

export interface SeedCapResult {
  admitted: Concern[];
  /** the concerns held back, most severe first */
  capped: Concern[];
  /** held-back count per rule id, for the tool result */
  cappedByRule: Record<string, number>;
}

/**
 * Admit at most `maxPerRule` concerns of each rule and `maxTotal` overall,
 * most severe first. Caps below 1 are treated as no cap, so an operator can
 * lift one by passing 0.
 */
export function capSeededConcerns(concerns: Concern[], caps: SeedCaps): SeedCapResult {
  const perRule = caps.maxPerRule >= 1 ? caps.maxPerRule : Number.POSITIVE_INFINITY;
  const total = caps.maxTotal >= 1 ? caps.maxTotal : Number.POSITIVE_INFINITY;
  const ordered = concerns
    .map((c, index) => ({ c, index }))
    .sort((a, b) => SEVERITY_RANK[b.c.severity] - SEVERITY_RANK[a.c.severity] || a.index - b.index);
  const seen = new Map<string, number>();
  const admittedIds = new Set<string>();
  const capped: Concern[] = [];
  const cappedByRule: Record<string, number> = {};
  for (const { c } of ordered) {
    const count = seen.get(c.rule_id) ?? 0;
    if (count >= perRule || admittedIds.size >= total) {
      capped.push(c);
      cappedByRule[c.rule_id] = (cappedByRule[c.rule_id] ?? 0) + 1;
      continue;
    }
    seen.set(c.rule_id, count + 1);
    admittedIds.add(c.id);
  }
  // admitted keeps the INCOMING order, which callers have already sorted.
  return { admitted: concerns.filter((c) => admittedIds.has(c.id)), capped, cappedByRule };
}
