/**
 * G8 — the major-version guard, in code rather than in a prompt.
 *
 * `terraform_version_currency` already computes `majors_behind`, and the tool
 * description already says a major bump "may change the interface — apply it
 * only with a `needs-human` label". That instruction is prose handed to a model,
 * which means it holds until the model has an off day. This module decides the
 * same question deterministically, from the diff.
 *
 * TWO DIFFERENT FAILURES, WITH TWO DIFFERENT CORRECT ANSWERS. Collapsing them
 * into one verdict is what makes a guard like this either useless or
 * obstructive:
 *
 *  - **Crossing a major** — `~> 5.0` becomes `~> 6.0`. This is legitimate,
 *    valuable work; Remediate opens `chore(deps)` PRs for exactly it. What it is
 *    not is autonomous: provider majors rename arguments and remove blocks, so
 *    a human has to look. The answer is a `needs-human` label, NOT a refusal.
 *  - **Floating across majors** — `>= 4.0` with no upper bound, or
 *    `>= 4.0, < 6.0`. Here the constraint ITSELF admits more than one major, so
 *    a future `terraform init` can install a new major with no commit in the
 *    consuming repo. The product scope says in as many words that it "will not
 *    float a constraint across a major version". That is a promise, so this one
 *    is refused.
 *
 * A REMOVED CONSTRAINT is treated as floating, because that is what it is: an
 * unpinned provider resolves to whatever is newest. It arrives here rather than
 * in the pin logic ([[classifyRef]], [[isExactVersion]]) because the defect is
 * only visible as a CHANGE — the before tree had a constraint and the after
 * tree does not.
 *
 * A NEW requirement is judged by the same promise. A provider or registry
 * module the run ADDS with `>= 4.0` — or with no constraint at all — floats
 * across majors just as surely as a widened one; that it had no "before" does
 * not make the float any less the run's doing. A new PINNED constraint is the
 * behaviour the product encourages and is reported as `added`, never escalated.
 *
 * Direction is not considered. A downgrade from 6 to 5 crosses exactly as much
 * interface as the upgrade did, and "it went down" is not evidence anyone
 * checked.
 *
 * Pure over two file trees. No network: this asks what the constraint ADMITS,
 * never what the registry currently publishes, so it works offline and its
 * answer does not change when someone publishes a release.
 */

import { findMinimumForRange, type SemVer, satisfies } from "verkit";
import { parseModuleBlocks, splitModuleSource } from "#app/mcp/modules";
import { terraformConstraintToRange } from "#app/mcp/terraform/currency";
import { parseRequiredProviders } from "#app/mcp/terraform/scanners";
import { compareText } from "#app/mcp/terraform/text";
import type { SourceFile } from "#app/mcp/terraform/tree";

/**
 * Highest major probed when asking which majors a constraint admits.
 *
 * A bound is needed because an unbounded constraint admits infinitely many. 40
 * is far above any real provider (hashicorp/aws is in the 5–6 range; the
 * highest published major across the common providers is single digits), and
 * the only thing a too-low bound could do is under-report a span — which the
 * `>= 4.0`-style cases already trip at major 5.
 */
const MAX_PROBE_MAJOR = 40;

/**
 * Which majors a Terraform constraint admits, or null when it cannot be parsed.
 *
 * The floor comes from `findMinimumForRange`, not from probing. Probing each
 * major at `N.0.0` alone silently reports NOTHING for a narrow constraint —
 * `~> 5.1.2` is `>=5.1.2 <5.2.0`, which contains neither `5.0.0` nor `5.9999.x`
 * — and a constraint that appears to admit no majors would read as "does not
 * float", i.e. the guard failing open on exactly the pins it most needs to
 * classify.
 *
 * Above the floor, probing `N.0.0` IS sufficient, and that rests on a property
 * of Terraform constraints rather than an assumption: comparators combine with
 * AND, so the admitted set is one contiguous interval. An interval that starts
 * below `N.0.0` and reaches any version in major N must therefore contain
 * `N.0.0` itself.
 */
export function majorsAdmitted(constraint: string | null | undefined): number[] | null {
  // No count limit: this caller wants the WHOLE set, and the loop is already
  // bounded by `MAX_PROBE_MAJOR`. Passing that constant here instead would
  // conflate a count with a version ceiling and drop the top major whenever the
  // floor is 0 — `>= 0.12` admits 41 majors (0 through 40), one more than the
  // constant, so it alone would come back truncated.
  return probeMajors(constraint, Number.POSITIVE_INFINITY);
}

/**
 * The shared probe. `stopAfter` bounds how many majors are collected before
 * returning, which is what lets the two yes/no callers below stop at the first
 * answer instead of probing to 40.
 *
 * The set is a contiguous interval (see `majorsAdmitted`), so a caller that only
 * needs to know whether it holds more than one member learns that from the
 * second element — every later probe is arithmetic whose result cannot change
 * the answer. That matters because `spansMajors` runs once per provider
 * requirement in the tree, twice over (the rule and the report).
 */
function probeMajors(constraint: string | null | undefined, stopAfter: number): number[] | null {
  const text = constraint?.trim();
  if (!text) return null;
  const range = terraformConstraintToRange(text);
  if (!range) return null;
  let floor: SemVer | null;
  try {
    floor = findMinimumForRange(range);
  } catch {
    return null;
  }
  if (!floor) return null;
  const out = [floor.major];
  for (let major = floor.major + 1; major <= MAX_PROBE_MAJOR; major++) {
    if (out.length >= stopAfter) break;
    if (satisfies(`${major}.0.0`, range)) out.push(major);
  }
  return out;
}

/**
 * True when one constraint admits more than one major — the thing the scope
 * document promises never ships.
 *
 * An UNPARSEABLE constraint is not treated as floating. It is unknown, and this
 * guard refuses on what it establishes rather than on what it failed to read;
 * blocking every push whose constraint syntax we do not model would make the
 * guard something people switch off.
 */
export function spansMajors(constraint: string | null | undefined): boolean {
  // a second admitted major settles it; the third onwards cannot change it.
  const majors = probeMajors(constraint, 2);
  return majors !== null && majors.length > 1;
}

/** the single major a constraint is confined to, or null when it floats,
 *  is absent, or cannot be parsed. */
export function pinnedMajor(constraint: string | null | undefined): number | null {
  const majors = probeMajors(constraint, 2);
  return majors !== null && majors.length === 1 ? (majors[0] ?? null) : null;
}

/** what a proposed constraint change does. */
export type ConstraintVerdict =
  /** unchanged, or changed within one major — the autonomous case. */
  | "same-major"
  /** a pinned major became a different pinned major — needs a human. */
  | "crosses-major"
  /** the constraint admits more than one major, or was removed entirely. */
  | "floats-major"
  /** newly added where there was none — a tightening, never escalated. */
  | "added"
  /** at least one side could not be parsed; nothing is claimed. */
  | "unknown";

export interface ConstraintChange {
  kind: "provider" | "module";
  /** provider name (`aws`) or module call name. */
  name: string;
  /** provider source (`hashicorp/aws`) or module source, when known. */
  source: string | null;
  before: string | null;
  after: string | null;
  verdict: ConstraintVerdict;
}

/** classify one before→after constraint pair. */
export function classifyConstraintChange(
  before: string | null,
  after: string | null,
): ConstraintVerdict {
  // Removal is the floating case, not a separate one: a provider with no
  // constraint resolves to whatever is newest, which is precisely what
  // "floats across a major" means.
  if (before && !after) return "floats-major";
  if (!before && !after) return "unknown";
  if (!before && after) return spansMajors(after) ? "floats-major" : "added";

  if (spansMajors(after)) return "floats-major";
  const beforeMajor = pinnedMajor(before);
  const afterMajor = pinnedMajor(after);
  // `before` unparseable but `after` pinned to one major: the result is safe
  // whatever the input was, so there is nothing to escalate.
  if (afterMajor === null) return "unknown";
  if (beforeMajor === null) return "unknown";
  return beforeMajor === afterMajor ? "same-major" : "crosses-major";
}

/**
 * Classify a requirement that is NEW in the after tree.
 *
 * No constraint at all is the floating case for the same reason removal is:
 * the requirement resolves to whatever is newest, and the run is what put it
 * there. `classifyConstraintChange(null, null)` deliberately answers `unknown`
 * — for a CHANGED pair that means "both sides unreadable, claim nothing" — so
 * the new-entry case needs its own answer rather than borrowing that one.
 */
function classifyNewConstraint(after: string | null): ConstraintVerdict {
  if (!after) return "floats-major";
  return classifyConstraintChange(null, after);
}

/** every provider requirement in a tree, keyed by provider name. */
function providerConstraints(
  files: SourceFile[],
): Map<string, { source: string | null; version: string | null }> {
  const out = new Map<string, { source: string | null; version: string | null }>();
  for (const f of files) {
    for (const req of parseRequiredProviders(f.hcl)) {
      if (!out.has(req.name)) out.set(req.name, { source: req.source, version: req.version });
    }
  }
  return out;
}

/**
 * Every REGISTRY module call in a tree, keyed by call name.
 *
 * Registry only. A git module pins through `?ref=`, which is [[classifyRef]]'s
 * job and has entirely different semantics — a ref has no major to cross.
 */
function moduleConstraints(
  files: SourceFile[],
): Map<string, { source: string; version: string | null }> {
  const out = new Map<string, { source: string; version: string | null }>();
  for (const f of files) {
    for (const block of parseModuleBlocks(f.hcl)) {
      if (block.kind !== "registry") continue;
      const key = `${block.name}|${splitModuleSource(block.source).base}`;
      if (!out.has(key)) out.set(key, { source: block.source, version: block.version });
    }
  }
  return out;
}

/** Every provider/module version constraint that differs between two trees. */
export function findConstraintChanges(
  before: SourceFile[],
  after: SourceFile[],
): ConstraintChange[] {
  const out: ConstraintChange[] = [];

  const beforeProviders = providerConstraints(before);
  const afterProviders = providerConstraints(after);
  for (const [name, a] of afterProviders) {
    const b = beforeProviders.get(name);
    if (b && b.version === a.version) continue;
    out.push({
      kind: "provider",
      name,
      source: a.source ?? b?.source ?? null,
      before: b?.version ?? null,
      after: a.version,
      verdict: b
        ? classifyConstraintChange(b.version, a.version)
        : classifyNewConstraint(a.version),
    });
  }

  const beforeModules = moduleConstraints(before);
  const afterModules = moduleConstraints(after);
  for (const [key, a] of afterModules) {
    const b = beforeModules.get(key);
    if (b && b.version === a.version) continue;
    out.push({
      kind: "module",
      name: key.split("|")[0] ?? key,
      source: a.source,
      before: b?.version ?? null,
      after: a.version,
      verdict: b
        ? classifyConstraintChange(b.version, a.version)
        : classifyNewConstraint(a.version),
    });
  }

  return out.sort((x, y) => compareText(x.kind, y.kind) || compareText(x.name, y.name));
}

/**
 * Render the after side of a change for a human. A null `after` means two
 * different things depending on the before side: the constraint was REMOVED,
 * or a new requirement never had one — and "(removed)" on an addition would
 * describe an edit nobody made.
 */
export function describeAfter(c: ConstraintChange): string {
  return c.after ?? (c.before !== null ? "(removed)" : "(none)");
}

export interface VersionGuardResult {
  /** every constraint that changed, whatever the verdict. */
  changes: ConstraintChange[];
  /** changes that must be refused — the constraint admits >1 major. */
  floating: ConstraintChange[];
  /** changes that may proceed only as `needs-human`. */
  crossing: ConstraintChange[];
  /** true when nothing may be pushed as-is. */
  blocked: boolean;
  /** true when the change may go out, but only for human review. */
  needsHuman: boolean;
  /** one line per finding, for the guardrail message and the PR body. */
  reasons: string[];
}

/** Apply the guard to a before/after tree pair. */
export function guardVersionConstraints(
  before: SourceFile[],
  after: SourceFile[],
): VersionGuardResult {
  const changes = findConstraintChanges(before, after);
  const floating = changes.filter((c) => c.verdict === "floats-major");
  const crossing = changes.filter((c) => c.verdict === "crosses-major");
  const reasons = [
    ...floating.map(
      (c) =>
        `${c.kind} ${c.name}: '${c.before ?? "(none)"}' → '${describeAfter(c)}' admits more than one major, so a later init can install a new major with no commit here`,
    ),
    ...crossing.map(
      (c) =>
        `${c.kind} ${c.name}: '${c.before}' → '${c.after}' crosses a major — the interface may have changed`,
    ),
  ];
  return {
    changes,
    floating,
    crossing,
    blocked: floating.length > 0,
    needsHuman: crossing.length > 0,
    reasons,
  };
}
