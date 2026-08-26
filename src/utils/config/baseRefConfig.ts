/**
 * Trust boundary for the repo-committed `.infraweaver.yml` on a PULL-REQUEST run.
 *
 * THE PROBLEM. `.infraweaver.yml` is read from the checked-out ref, which on a PR
 * run is the PR's own head. Most of the run's shape is already out of reach —
 * `push`, `shell`, `allow_replace` and the `*_instructions` are deliberately not
 * file-readable, because "the run's shape belongs to the workflow that
 * dispatches it" ([[infraweaverConfig]]). But several keys that ARE file-readable
 * decide how strictly the run judges the code, and a PR that edits them is
 * editing the gates that judge that same PR:
 *
 *   allowed_paths / protected_paths  → what the fix loop may write
 *   required_controls                → which controls must be clean to pass
 *   severity_threshold               → what counts as reportable at all
 *   autonomy_threshold               → what escalates to a human
 *   tools_enabled                    → which scanners run
 *   scan_scope / iac_languages       → how much of the tree is looked at
 *   suppressions                     → which findings are silenced outright
 *
 * None of these is an arbitrary-code-execution hole, and GitHub already defangs
 * the fork case (read-only token, no secrets on `pull_request`). A workflow
 * input also always wins over the file. But "the workflow author remembered to
 * pin it" is not a control, and a same-repo PR silencing the finding that would
 * have blocked it is a plausible, quiet failure.
 *
 * THE RULE. On a PR-triggered run these come from the BASE ref — the reviewed
 * state of the branch being merged into. Everything else (prose language,
 * grouping, the advisory module catalogue) still comes from the head, because
 * none of it can weaken a verdict.
 *
 * This is the same principle as the shipped two-person SoD on waivers: a
 * suppression takes effect once someone other than its author has accepted it —
 * here, by merging it. A PR that adds a waiver still SEES the finding it waives;
 * the waiver applies from the next run on the merged base.
 *
 * HONEST DEGRADE. When the base ref can't be read (a shallow clone with no
 * `origin/<base>`, a non-PR run, no git at all), the head value is used and the
 * fact is stated for the run summary. Failing the run would turn a hardening
 * measure into an outage on every shallow-checkout workflow; silently preferring
 * the head with no record would be the dishonesty this codebase avoids
 * everywhere else. So: use it, and say so.
 *
 * DIRECTION IS NOT INSPECTED. A PR that *tightens* a gate also defers to the
 * base value — not because tightening is dangerous, but because "which value
 * applies" must not depend on a per-key notion of stricter/looser that we would
 * have to get right for every key forever. The new value takes effect on merge,
 * which is when the reviewed state actually changes.
 */

import { CONFIG_FILE } from "#app/brand";
// the sync, restricted-env, timeout-bounded runner every other git shell-out
// uses (`resolveBaseRef` in mcp/terraform/paths.ts does the same) — a config
// read must not inherit the ambient env any more than a scanner does.
import { run } from "#app/mcp/terraform/subprocess";
import { log } from "#app/utils/cli";
import {
  INFRAWEAVER_CONFIG_FILENAMES,
  type InfraweaverConfigKey,
  type InfraweaverFileValues,
  parseInfraweaverConfig,
} from "#app/utils/config/infraweaverConfig";

/**
 * The file-readable keys that can weaken a verdict. Deliberately enumerated
 * rather than derived by exclusion, and paired with
 * {@link PRESENTATIONAL_CONFIG_KEYS} so that every key in
 * `INFRAWEAVER_CONFIG_KEYS` is classified exactly once — `baseRefConfig.test.ts`
 * asserts that partition, so a key added later cannot silently default to
 * "PR-controllable".
 */
export const GATE_RELEVANT_CONFIG_KEYS = [
  "allowed_paths",
  "protected_paths",
  "required_controls",
  "severity_threshold",
  "autonomy_threshold",
  "tools_enabled",
  "scan_scope",
  "iac_languages",
  // Raising this hides `repeated-literal` findings, and "can hide a finding" is
  // the test the presentational list has to pass — not "can hide a GATING
  // finding". The rule is advisory today and a threshold of 50 would still
  // silence it from the PR that set it, which is the shape this module exists
  // to refuse. Read from the base ref; a PR cannot retune it for its own run.
  "repeated_literal_threshold",
] as const satisfies readonly InfraweaverConfigKey[];

/**
 * Keys a PR may set from its own head: none can hide a finding, relax a
 * guardrail, or shrink what is scanned. `language` is prose only; `grouping` is
 * presentation; `module_catalogue` is an advisory list the fixer may prefer
 * from, never a gate.
 */
export const PRESENTATIONAL_CONFIG_KEYS = [
  "language",
  "grouping",
  "module_catalogue",
] as const satisfies readonly InfraweaverConfigKey[];

const GATE_KEY_SET: ReadonlySet<string> = new Set<string>(GATE_RELEVANT_CONFIG_KEYS);

/** What the base ref had to say about `.infraweaver.*`. */
export type BaseConfigSource =
  /** the base ref itself could not be resolved (shallow clone, no git, non-PR). */
  | { kind: "unavailable" }
  /** the base ref resolved and carries NO config file — so no file-level policy. */
  | { kind: "absent"; ref: string }
  | { kind: "file"; ref: string; raw: string; format: "yaml" | "json" };

/** `git show <ref>:<path>`, or null when the ref/path pair doesn't resolve. */
function showAtRef(cwd: string, ref: string, path: string): string | null {
  const r = run("git", ["show", `${ref}:${path}`], cwd);
  return r.status === 0 ? r.stdout : null;
}

/** Candidate git refs for the PR's base, most-specific first. */
function baseRefCandidates(baseRef: string): string[] {
  return [`origin/${baseRef}`, `refs/remotes/origin/${baseRef}`, baseRef];
}

// One `git show` per (cwd, baseRef) per process. Both the scalar-key resolver
// and the suppression-policy loader ask the same question, and the answer
// cannot change mid-run.
const cache = new Map<string, BaseConfigSource>();

/** Drop the base-ref read cache — tests only. */
export function resetBaseConfigCache(): void {
  cache.clear();
}

/**
 * Read `.infraweaver.*` as it exists on the PR's base ref.
 *
 * The `absent` / `unavailable` distinction is load-bearing: "the base has no
 * config" legitimately means *no file-level policy applies*, so a PR that ADDS
 * one is correctly ignored. "We could not look" must never be read that way, or
 * a shallow clone would silently drop a real policy.
 */
export function readConfigAtBaseRef(
  cwdOrUndefined: string | undefined,
  baseRef: string | undefined,
): BaseConfigSource {
  if (!baseRef) return { kind: "unavailable" };
  const cwd = cwdOrUndefined ?? process.cwd();
  const key = `${cwd}::${baseRef}`;
  const hit = cache.get(key);
  if (hit) return hit;

  let result: BaseConfigSource = { kind: "unavailable" };
  for (const ref of baseRefCandidates(baseRef)) {
    // Prove the ref resolves before concluding anything from a missing file.
    if (run("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd).status !== 0) {
      continue;
    }
    result = { kind: "absent", ref };
    for (const name of INFRAWEAVER_CONFIG_FILENAMES) {
      const raw = showAtRef(cwd, ref, name);
      if (raw === null) continue;
      result = {
        kind: "file",
        ref,
        raw,
        format: name.endsWith(".json") ? "json" : "yaml",
      };
      break;
    }
    break;
  }
  cache.set(key, result);
  return result;
}

export interface BaseRefConfigResult {
  /** the config to use, gate keys taken from the base ref where available. */
  values: InfraweaverFileValues;
  /** human-readable notes for the run log: what was overridden, or why not. */
  notes: string[];
}

/**
 * Layer the base ref's gate-relevant keys over the head's config. `headValues`
 * is what `loadInfraweaverConfig` already read from the checked-out tree; on a
 * non-PR run (or when the base can't be resolved) it comes back unchanged.
 */
export function resolveConfigAcrossRefs(args: {
  cwd: string | undefined;
  headValues: InfraweaverFileValues;
  /** the PR's base branch — `GITHUB_BASE_REF`; empty/undefined on a non-PR run. */
  baseRef: string | undefined;
  /** injectable for tests; defaults to the real git read. */
  readBase?: (cwd: string | undefined, baseRef: string | undefined) => BaseConfigSource;
}): BaseRefConfigResult {
  const { cwd, headValues, baseRef } = args;
  const notes: string[] = [];
  if (!baseRef) return { values: headValues, notes };

  const source = (args.readBase ?? readConfigAtBaseRef)(cwd, baseRef);
  const headGateKeys = Object.keys(headValues).filter((k) => GATE_KEY_SET.has(k));

  if (source.kind === "unavailable") {
    // Only worth a note when the head actually sets a gate key — otherwise
    // there was nothing the base could have overridden.
    if (headGateKeys.length > 0) {
      notes.push(
        `could not read the base ref (${baseRef}) to resolve gate-relevant config — using this ` +
          `ref's values for [${headGateKeys.join(", ")}]. A shallow clone causes this; ` +
          "`fetch-depth: 0` (or fetching the base branch) restores the check.",
      );
    }
    return { values: headValues, notes };
  }

  const baseValues =
    source.kind === "file" ? parseInfraweaverConfig(source.raw, source.format).values : {};
  const values: InfraweaverFileValues = { ...headValues };
  const changed: string[] = [];
  for (const key of GATE_RELEVANT_CONFIG_KEYS) {
    if (headValues[key] === baseValues[key]) continue;
    changed.push(key);
    const base = baseValues[key];
    if (base === undefined) delete values[key];
    else values[key] = base;
  }

  if (changed.length > 0) {
    notes.push(
      `gate-relevant config differs from the base ref (${source.ref}); using the BASE value for ` +
        `[${changed.join(", ")}] so this change cannot relax the gates reviewing it. ` +
        "It takes effect once merged.",
    );
  }
  return { values, notes };
}

/**
 * `resolveConfigAcrossRefs` + logging, for the one call site in `resolvePayload`.
 * Notes are warnings, not info: a divergence belongs in the run summary rather
 * than buried in debug output.
 */
export function applyBaseRefConfigPolicy(args: {
  cwd: string | undefined;
  headValues: InfraweaverFileValues;
  baseRef: string | undefined;
}): InfraweaverFileValues {
  const { values, notes } = resolveConfigAcrossRefs(args);
  for (const n of notes) log.warning(`» ${CONFIG_FILE}: ${n}`);
  return values;
}
