/**
 * Trust boundary for the repo-committed `.arkwarden.yml` on a PULL-REQUEST run.
 *
 * THE PROBLEM. `.arkwarden.yml` is read from the checked-out ref, which on a PR
 * run is the PR's own head. Most of the run's shape is already out of reach —
 * `push`, `shell`, `allow_replace` and the `*_instructions` are deliberately not
 * file-readable, because "the run's shape belongs to the workflow that
 * dispatches it" ([[arkwardenConfig]]). But several keys that ARE file-readable
 * decide how strictly the run judges the code, and a PR that edits them is
 * editing the gates that judge that same PR:
 *
 *   allowed_paths / protected_paths  → what the fix loop may write
 *   required_controls                → which controls must be clean to pass
 *   block_on_inconclusive            → whether an inconclusive gate fails the step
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
 * FAIL CLOSED. The engine fetches the base itself (`ensureBaseRef` in
 * `baseRefRead.ts`: one commit into a shallow clone), so a workflow needs only
 * `fetch-depth: 2`, not the whole history. When that fetch fails and the base is
 * not there, the run stops with an error: falling back to the head's values would
 * let the PR choose the policy that judges it. A non-PR run has no base to read
 * and uses the head value, with one exception: `shell_network_allow` and
 * `shell_network` decide where the shell may send data, so on a run with no base
 * ref that is not a push or a schedule on the default branch (and, should a base
 * ever resolve to nothing, on any run) the head's values for them are ignored and
 * the default policy applies.
 *
 * The run does not stop in the two cases where the base names nothing to fetch (a
 * PR-checkout event with no base in its payload, a ref that resolves to no commit
 * after the fetch). There every head gate key is dropped and the defaults apply,
 * and the defaults are looser than a repo's own settings for most of these keys,
 * so {@link unreadableGateConfigReason} marks the run: the findings gate then
 * reports `inconclusive`, never `pass`, and `block_on_inconclusive` is on unless
 * the workflow set it. The baseline and waiver fallbacks go the same way (everything
 * counts as new, no waiver applies).
 *
 * DIRECTION IS NOT INSPECTED. A PR that *tightens* a gate also defers to the
 * base value — not because tightening is dangerous, but because "which value
 * applies" must not depend on a per-key notion of stricter/looser that we would
 * have to get right for every key forever. The new value takes effect on merge,
 * which is when the reviewed state actually changes.
 */

import { readFileSync } from "node:fs";
import { CONFIG_FILE } from "#app/brand";
import { log } from "#app/utils/cli";
import {
  ARKWARDEN_CONFIG_FILENAMES,
  type ArkwardenConfigKey,
  type ArkwardenFileValues,
  invalidConfigError,
  parseArkwardenConfig,
} from "#app/utils/config/arkwardenConfig";
import { resolveBaseCommitRef, showAtRef } from "#app/utils/config/baseRefRead";
import type { GateBase } from "#app/utils/config/gateBaseRef";
import { liveEnv } from "#app/utils/processEnv";

/**
 * The file-readable keys that can weaken a verdict. Deliberately enumerated
 * rather than derived by exclusion, and paired with
 * {@link PRESENTATIONAL_CONFIG_KEYS} so that every key in
 * `ARKWARDEN_CONFIG_KEYS` is classified exactly once — `baseRefConfig.test.ts`
 * asserts that partition, so a key added later cannot silently default to
 * "PR-controllable".
 */
export const GATE_RELEVANT_CONFIG_KEYS = [
  "allowed_paths",
  "protected_paths",
  "required_controls",
  // turning it off from the PR that is being gated would let that PR wave through
  // the very verdict it would otherwise fail on.
  "block_on_inconclusive",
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
  // turning the opt-in naming rule off from the PR would hide its own findings.
  "identifier_style",
  // and removing the `naming:` block would switch off the cloud-name rules
  "naming",
  // which variable files the scanners load: a PR that unmaps its own var file
  // would hide what that file sets.
  "var_files",
  // how many review comments post inline: lowering it moves findings out of
  // the diff view and into the body, which a PR should not do for itself.
  "review_comment_limit",
  // where the agent's shell may connect: a PR that allow-listed the host it wants
  // to send the tree to, or set `shell_network: open`, would widen its own
  // egress in the run that reviews it.
  "shell_network_allow",
  "shell_network",
  // an `org:<name>` entry makes the run list that org's repositories and read their Terraform
  // with the run's token into the model's context: a PR must not pick whose modules those are.
  "module_catalogue",
] as const satisfies readonly ArkwardenConfigKey[];

/**
 * Keys a PR may set from its own head: none can hide a finding, relax a
 * guardrail, shrink what is scanned, or widen what the run reads. `language` is
 * prose only; `grouping` is presentation.
 */
export const PRESENTATIONAL_CONFIG_KEYS = [
  "language",
  "grouping",
] as const satisfies readonly ArkwardenConfigKey[];

/** What the base ref had to say about `.arkwarden.*`. */
export type BaseConfigSource =
  /** the base ref itself could not be resolved (shallow clone, no git, non-PR). */
  | { kind: "unavailable" }
  /** the base ref resolved and carries NO config file — so no file-level policy. */
  | { kind: "absent"; ref: string }
  | { kind: "file"; ref: string; raw: string; format: "yaml" | "json" };

// One `git show` per (cwd, baseRef) per process. Both the scalar-key resolver
// and the suppression-policy loader ask the same question, and the answer
// cannot change mid-run.
const cache = new Map<string, BaseConfigSource>();

/**
 * Read `.arkwarden.*` as it exists on the PR's base ref.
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
  // Prove the ref resolves before concluding anything from a missing file.
  const ref = resolveBaseCommitRef(cwd, baseRef);
  if (ref) {
    result = { kind: "absent", ref };
    for (const name of ARKWARDEN_CONFIG_FILENAMES) {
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
  }
  cache.set(key, result);
  return result;
}

/**
 * Why this run's gate-relevant config could not be read from a reviewed state, or
 * undefined when it could (or the run is not a PR's). While this is set the gate
 * settings in force are the defaults, not the repo's: a pass would vouch for
 * settings nobody chose, so the findings gate is inconclusive and, unless the
 * workflow set `block_on_inconclusive`, blocks.
 */
export function unreadableGateConfigReason(
  cwd: string | undefined,
  base: GateBase,
  readBase: typeof readConfigAtBaseRef = readConfigAtBaseRef,
): string | undefined {
  if (base.kind === "none-trusted") {
    return `this run checks out a pull request's own code but names no base branch, so the gate settings in ${CONFIG_FILE} could not be read from a reviewed state and the defaults applied`;
  }
  if (base.kind === "base" && readBase(cwd, base.ref).kind === "unavailable") {
    return `the base ref (${base.ref}) could not be read, so the gate settings in ${CONFIG_FILE} could not be read from a reviewed state and the defaults applied; fetch-depth: 0 (or fetching the base branch) fixes this`;
  }
  return undefined;
}

/**
 * The keys that decide where the agent's shell may connect. Unlike the other gate
 * keys they FAIL CLOSED: when the base ref cannot vouch for them, the head's
 * values are ignored and the default policy applies. Falling back to the head
 * here would let a PR allow-list the host it wants to send the tree to (or set
 * `shell_network: open`) simply because the checkout was shallow, and the shallow
 * checkout is the `actions/checkout` default. The cost of failing closed is a
 * repo that needs an extra host (Go modules, say) sets `fetch-depth: 0` or fetches
 * the base branch, which the warning says.
 */
const SHELL_NETWORK_KEYS = ["shell_network_allow", "shell_network"] as const;

/**
 * The only events on which a run with no `GITHUB_BASE_REF` may read the shell
 * network keys from the checked-out file, and only when that ref is the default
 * branch ({@link checkedOutRefIsDefaultBranch}): a push to it or a scheduled run
 * is the reviewed state of the repository itself. This is an allowlist. Every
 * other event (a comment, a review, a chained workflow, a manual dispatch that
 * may name any ref, or an event this code has never heard of) can check out a ref
 * nobody reviewed, with no base to compare it against, so it fails closed.
 * (`pull_request` and `pull_request_target` set `GITHUB_BASE_REF`, so they take
 * the base-ref path.)
 */
const TRUSTED_NON_PR_EVENTS: ReadonlySet<string> = new Set(["push", "schedule"]);

/**
 * Whether the run's checked-out ref is the repository's default branch, from
 * `GITHUB_REF` and the `repository.default_branch` the event payload carries.
 * False whenever either is missing or unreadable: not knowing is not a yes.
 */
export function checkedOutRefIsDefaultBranch(env: NodeJS.ProcessEnv = liveEnv()): boolean {
  const ref = env.GITHUB_REF?.trim();
  const eventPath = env.GITHUB_EVENT_PATH?.trim();
  if (!ref || !eventPath) return false;
  try {
    const event: unknown = JSON.parse(readFileSync(eventPath, "utf-8"));
    const repository = (event as { repository?: { default_branch?: unknown } } | null)?.repository;
    const defaultBranch = repository?.default_branch;
    return (
      typeof defaultBranch === "string" &&
      defaultBranch !== "" &&
      ref === `refs/heads/${defaultBranch}`
    );
  } catch {
    return false;
  }
}

/** Remove the shell network keys the head set; say so when there was one to remove. */
function failClosedShellNetwork(
  headValues: ArkwardenFileValues,
  why: string,
): { values: ArkwardenFileValues; notes: string[] } {
  const set = SHELL_NETWORK_KEYS.filter((k) => headValues[k] !== undefined);
  if (set.length === 0) return { values: headValues, notes: [] };
  const values: ArkwardenFileValues = { ...headValues };
  for (const key of set) delete values[key];
  return {
    values,
    notes: [
      `${why} — ignoring this ref's [${set.join(", ")}] and using the default shell network ` +
        "policy, so a change under review cannot widen what the shell reaches. " +
        "`fetch-depth: 0` (or fetching the base branch) restores the repo's own settings.",
    ],
  };
}

export interface BaseRefConfigResult {
  /** the config to use, gate keys taken from the base ref where available. */
  values: ArkwardenFileValues;
  /** human-readable notes for the run log: what was overridden, or why not. */
  notes: string[];
}

/**
 * Layer the base ref's gate-relevant keys over the head's config. `headValues`
 * is what `loadArkwardenConfig` already read from the checked-out tree; on a
 * non-PR run (or when the base can't be resolved) it comes back unchanged.
 */
export function resolveConfigAcrossRefs(args: {
  cwd: string | undefined;
  headValues: ArkwardenFileValues;
  /** the PR's base branch — `GITHUB_BASE_REF`; empty/undefined on a non-PR run. */
  baseRef: string | undefined;
  /** injectable for tests; defaults to the real git read. */
  readBase?: (cwd: string | undefined, baseRef: string | undefined) => BaseConfigSource;
  /** `GITHUB_EVENT_NAME`: only a push or a schedule may trust the head with no base ref. */
  eventName?: string | undefined;
  /** the checked-out ref is the default branch ({@link checkedOutRefIsDefaultBranch}). */
  refIsDefaultBranch?: boolean | undefined;
  /** the run checked out a PR's own code but no base could be named ({@link gateBase}). */
  prCodeWithoutBase?: boolean | undefined;
}): BaseRefConfigResult {
  const { cwd, headValues, baseRef } = args;
  const notes: string[] = [];
  if (!baseRef && args.prCodeWithoutBase === true) {
    // Every gate key, not just the shell network ones: this tree is the PR's and
    // there is no reviewed state to take them from, so the defaults apply.
    const values: ArkwardenFileValues = { ...headValues };
    const dropped = GATE_RELEVANT_CONFIG_KEYS.filter((k) => values[k] !== undefined);
    for (const key of dropped) delete values[key];
    if (dropped.length > 0) {
      notes.push(
        `the ${args.eventName ?? "triggering"} event checks out a pull request's own code but names no ` +
          `base branch to resolve gate-relevant config against — ignoring this ref's [${dropped.join(", ")}] ` +
          "and using the defaults, so the change under review cannot choose the gates that judge it.",
      );
    }
    return { values, notes };
  }
  if (!baseRef) {
    const { eventName } = args;
    if (!eventName) {
      return failClosedShellNetwork(
        headValues,
        "no event name is set, so this run cannot be told from one acting on a pull request's head",
      );
    }
    if (!TRUSTED_NON_PR_EVENTS.has(eventName)) {
      return failClosedShellNetwork(
        headValues,
        `the ${eventName} event has no base ref to resolve gate-relevant config against`,
      );
    }
    if (args.refIsDefaultBranch !== true) {
      return failClosedShellNetwork(
        headValues,
        `the ${eventName} run is not on the default branch, so its config is not the reviewed state`,
      );
    }
    return { values: headValues, notes };
  }

  const source = (args.readBase ?? readConfigAtBaseRef)(cwd, baseRef);

  if (source.kind === "unavailable") {
    // Every gate key fails closed, as with no base to name: the head's values are the
    // change's own, so the defaults apply and the change cannot choose the gates that judge it.
    const values: ArkwardenFileValues = { ...headValues };
    const dropped = GATE_RELEVANT_CONFIG_KEYS.filter((k) => values[k] !== undefined);
    for (const key of dropped) delete values[key];
    // Only worth a note when the head actually sets a gate key — otherwise
    // there was nothing the base could have overridden.
    if (dropped.length > 0) {
      notes.push(
        `could not read the base ref (${baseRef}) to resolve gate-relevant config — ignoring this ` +
          `ref's [${dropped.join(", ")}] and using the defaults, so the change under review cannot ` +
          "choose the gates that judge it. A shallow clone causes this; " +
          "`fetch-depth: 0` (or fetching the base branch) restores the check.",
      );
    }
    return { values, notes };
  }

  // the base ref's file is authoritative for the gate keys: one that does not parse cleanly
  // (a misspelt key, an unknown preset) would silently default them, so it stops the run
  let baseValues: ArkwardenFileValues = {};
  if (source.kind === "file") {
    const parsed = parseArkwardenConfig(source.raw, source.format);
    if (parsed.warnings.length > 0) {
      throw invalidConfigError(`${CONFIG_FILE} at ${source.ref}`, parsed.warnings);
    }
    baseValues = parsed.values;
  }
  const values: ArkwardenFileValues = { ...headValues };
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
  headValues: ArkwardenFileValues;
  baseRef: string | undefined;
  eventName?: string | undefined;
  refIsDefaultBranch?: boolean | undefined;
  prCodeWithoutBase?: boolean | undefined;
}): ArkwardenFileValues {
  const { values, notes } = resolveConfigAcrossRefs(args);
  for (const n of notes) log.warning(`» ${CONFIG_FILE}: ${n}`);
  return values;
}
