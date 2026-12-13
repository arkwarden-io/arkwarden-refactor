import { posix } from "node:path";
import { type CrosswalkCheck, crosswalkFor } from "#app/mcp/terraform/prowlerCrosswalk";
import { compareText } from "#app/mcp/terraform/text";
import { neutralizeCapped, neutralizeCappedOptional } from "#app/mcp/untrustedContent";

/**
 * The fix target of a mapped cloud finding (finding-to-fix phase 2).
 *
 * Phase 1 says WHERE a finding's resource is: a file, an address, the module
 * calls above it. This says WHAT to do about it, from the "Outcomes for each
 * finding" table of the design:
 *
 * - a resource in a root file: edit that block;
 * - a resource in a LOCAL module: edit the module call's input when the finding
 *   is on some of the module's instances but not all (the value differs per
 *   instance), otherwise the module's own source, naming every instance that
 *   takes the change;
 * - a resource in a module whose code is not in the repo (registry, git): edit
 *   the call's inputs when the module exposes the setting, otherwise report that
 *   the module needs a change, naming the module and its version;
 * - a check no Terraform fixes: reported, never a fix (decided before this runs).
 *
 * and what proves it: the plan changes the attribute the check needs, and the
 * equivalent static rule no longer fires. The proof is only ever as strong as
 * the crosswalk makes it, and the plan says which it is.
 *
 * Everything that reaches a PR body is neutralised here, once, where it enters
 * the model: the finding's text, ids and the resource's address are untrusted
 * third-party and repo content, and each field is capped (see MAX_FIELD_CHARS).
 * File paths stay as the repo spells them while the fix is planned, because the
 * concern and the verifier match on them; `presentFix` neutralises them on the
 * way out. Pure.
 */

type FixOutcome =
  | "fix_in_root"
  | "fix_module_call_input"
  | "fix_module_source"
  | "module_input_or_report";

/** A `module` call, as the fix needs it. */
export interface FixModuleCall {
  name: string;
  file: string;
  line: number;
  /** the `source` as written, or "" when the block has none. */
  source: string;
  /** the `version` as written, when the call has one. */
  version?: string | undefined;
}

/** The most live findings one fix lists; a feed with thousands against one
 *  resource would otherwise fill the PR body. The rest are counted. */
export const MAX_LIVE_PER_FIX = 20;

/** The most effective instances of one module that are worked out; past this the
 *  module is treated as having instances the finding is not on. */
const MAX_EFFECTIVE_INSTANCES = 500;

interface LiveFinding {
  /** the scanner's check id. */
  check: string;
  title: string;
  /** the live resource's canonical id (an ARN), as the scanner reported it. */
  resource_uid: string | null;
  region: string | null;
  /** the full Terraform address the inventory gave it, when it did. */
  address: string | null;
}

interface FixInstance {
  /** `module.<name>` of the call, or for a module reached through others the
   *  whole chain from the root: `module.outer.module.inner`. */
  address: string;
  /** the call that creates the instance from the root. */
  file: string;
  line: number;
  /** the finding is on this instance. */
  flagged: boolean;
}

export interface FindingFix {
  /** the concern this fix is for. */
  concern_id: string;
  outcome: FixOutcome;
  /** where the edit goes: the resource block, or the module call. */
  edit: { kind: "resource" | "module_call"; file: string; line: number; address: string };
  /** For a local module: every call to it, and which the finding is on. A
   *  `fix_module_source` PR changes them all, so it names them all. */
  instances: FixInstance[];
  /** For a module outside the repo: what to name if its inputs do not expose it. */
  module: { address: string; source: string; version: string | null } | null;
  /** The finding(s) this fix answers — what the PR body shows, at most
   *  MAX_LIVE_PER_FIX of them. */
  live: LiveFinding[];
  /** How many further findings this fix answers that `live` does not list. */
  live_omitted: number;
  /** What the plan must change for the check to pass. Empty: the check is not in
   *  the crosswalk, so the fixer works it out from the finding's remediation. */
  change: { resource: string; attribute: string }[];
  proof: {
    kind: "plan_and_static_rule" | "plan_only";
    /** `checkov:CKV_AWS_19`, in the scanner's own spelling. */
    static_rules: string[];
    /** The file the static rules are read in after the fix. */
    static_file: string | null;
    /** The attribute change forces the resource to be replaced. */
    replaces: boolean;
    /** why the proof is what it is, when it is the weaker kind. */
    note: string | null;
  };
}

/** One mapped finding, before its outcome is decided. */
export interface FixCandidate {
  check: string;
  title: string;
  resourceUid: string | null;
  region: string | null;
  fullAddress: string | null;
  /** the matched resource block (or, outside the repo, the module call). */
  file: string;
  line: number;
  address: string;
  /** the calls from the root to the resource's file; the last holds the resource. */
  chain: readonly FixModuleCall[];
  /** `chain` ends at a module whose code is not in the repo. */
  external: boolean;
}

const dirOf = (file: string): string => {
  const d = posix.dirname(file.replace(/\\/g, "/"));
  return d === "." ? "" : d;
};

/** A local module source (`./x`, `../x`) — the only kind whose code is in the repo. */
const isLocal = (source: string): boolean => /^\.{1,2}(\/|$)/.test(source);

/** The directory a local call's source names. */
function callDir(call: FixModuleCall): string {
  return posix.normalize(posix.join(dirOf(call.file), call.source)).replace(/^\.$/, "");
}

const callKey = (c: FixModuleCall): string => `${c.file}\0${c.line}`;

const SAFE_MODULE = (call: FixModuleCall): string => `module.${neutralizeCapped(call.name, 128)}`;

/** the crosswalk's proof for an outcome: what can be said, and what cannot. */
function proofFor(
  cw: CrosswalkCheck | null,
  outcome: FixOutcome,
  file: string,
): FindingFix["proof"] {
  const replaces = cw?.replaces === true;
  const note = cw?.note ?? null;
  const planOnly = (why: string | null): FindingFix["proof"] => ({
    kind: "plan_only",
    static_rules: [],
    static_file: null,
    replaces,
    note: why,
  });
  if (cw === null) {
    return planOnly(
      "this check is not in the Prowler crosswalk, so no static rule is claimed for it",
    );
  }
  if (cw.status !== "static" || !cw.rules || cw.rules.length === 0) {
    return planOnly(note ?? "no Checkov or Trivy rule reads this setting");
  }
  if (outcome === "fix_module_call_input") {
    return planOnly(
      "the scanners read the module's source, not the inputs each call passes it, so a static rule cannot confirm a per-call input",
    );
  }
  if (outcome === "module_input_or_report") {
    return planOnly(
      "the module's code is not in the repo, so the static scanners do not read the resource",
    );
  }
  return {
    kind: "plan_and_static_rule",
    static_rules: [...cw.rules],
    static_file: file,
    replaces,
    note,
  };
}

/**
 * What `terraform_verify_remediation` reads to prove a fix, kept in the scan
 * session: the engine's own record, in the repo's own spelling, never the
 * agent's. `rules` are empty and `file` / `address` null for a plan-only proof.
 */
export interface ExternalFixProof {
  kind: FindingFix["proof"]["kind"];
  rules: string[];
  file: string | null;
  /** the resource (`type.name`) in `file` the rules are read on. */
  address: string | null;
}

/** A fix before it is attached to a concern: the concern is built AT `edit`. */
export type FixDecision = Omit<FindingFix, "concern_id">;

/**
 * The fix as the agent sees it: the repo's own file paths, which the planning
 * above leaves as written, are neutralised and capped like every other string.
 */
export function presentFix(fix: FindingFix): FindingFix {
  return {
    ...fix,
    edit: { ...fix.edit, file: neutralizeCapped(fix.edit.file) },
    instances: fix.instances.map((i) => ({ ...i, file: neutralizeCapped(i.file) })),
    proof: {
      ...fix.proof,
      static_file: fix.proof.static_file === null ? null : neutralizeCapped(fix.proof.static_file),
    },
  };
}

/** One way a module is instantiated from a root: the calls, outermost first. */
type CallPath = readonly FixModuleCall[];

const pathKey = (path: CallPath): string => path.map(callKey).join("\n");

/** What a module-directory group decided, shared by every finding in it. */
interface GroupPlan {
  callInput: boolean;
  instances: FixInstance[];
  anchor: FixDecision["edit"] | null;
}

/**
 * Decide each candidate's outcome, in the candidates' order. Candidates that
 * land on the same `edit` become one concern in the caller, which merges their
 * `live` findings: the same resource flagged by several findings, or one module
 * source flagged through several instances, is ONE fix naming all of them.
 *
 * `modules` is every `module` call in the repo: a local module's instances are
 * the calls whose source names its directory — and, when the call itself sits
 * in a local module, once per instance of THAT module too, all the way up to the
 * root (`module.outer.module.inner` is one instance per call of `outer`). A
 * check that fired on some instances but not all means the value differs per
 * instance, so the fix is the input of the outermost call that tells them
 * apart; every flagged instance is one fix, anchored at the first of them, so
 * one PR edits and names them all.
 *
 * Linear in the candidates and the calls: the calls are indexed by directory
 * once, and the instances of a module are worked out once per group.
 */
export function planFixes(
  candidates: readonly FixCandidate[],
  modules: readonly FixModuleCall[],
): FixDecision[] {
  // every local call, by the directory it instantiates
  const callsTo = new Map<string, FixModuleCall[]>();
  const dirs = new Map<string, string>();
  const dirOfCall = (call: FixModuleCall): string => {
    const key = callKey(call);
    let dir = dirs.get(key);
    if (dir === undefined) {
      dir = callDir(call);
      dirs.set(key, dir);
    }
    return dir;
  };
  for (const m of modules) {
    if (!isLocal(m.source)) continue;
    const list = callsTo.get(dirOfCall(m)) ?? [];
    list.push(m);
    callsTo.set(dirOfCall(m), list);
  }

  // every way the module in `dir` is instantiated from a root
  const pathsCache = new Map<string, { paths: CallPath[]; truncated: boolean }>();
  const pathsTo = (
    dir: string,
    seen: ReadonlySet<string>,
  ): { paths: CallPath[]; truncated: boolean } => {
    const cached = pathsCache.get(dir);
    if (cached) return cached;
    const paths: CallPath[] = [];
    let truncated = false;
    if (!seen.has(dir)) {
      const below = new Set(seen).add(dir);
      for (const m of callsTo.get(dir) ?? []) {
        const home = dirOf(m.file);
        if (!callsTo.has(home)) {
          paths.push([m]);
          continue;
        }
        const parents = pathsTo(home, below);
        truncated ||= parents.truncated;
        for (const p of parents.paths) paths.push([...p, m]);
      }
      if (paths.length > MAX_EFFECTIVE_INSTANCES) {
        paths.length = MAX_EFFECTIVE_INSTANCES;
        truncated = true;
      }
    }
    const result = { paths, truncated };
    pathsCache.set(dir, result);
    return result;
  };

  // the paths each check fired through, per (check, resource, module directory)
  const groupKey = (c: FixCandidate): string | null => {
    const last = c.chain.at(-1);
    return last && !c.external ? `${c.check}\0${c.address}\0${dirOfCall(last)}` : null;
  };
  const flagged = new Map<string, Map<string, CallPath>>();
  for (const c of candidates) {
    const key = groupKey(c);
    if (key === null) continue;
    const paths = flagged.get(key) ?? new Map<string, CallPath>();
    paths.set(pathKey(c.chain), c.chain);
    flagged.set(key, paths);
  }

  const plans = new Map<string, GroupPlan>();
  const planFor = (key: string, dir: string, own: CallPath): GroupPlan => {
    const known = plans.get(key);
    if (known) return known;
    const hit = flagged.get(key) ?? new Map<string, CallPath>();
    const found = pathsTo(dir, new Set());
    // the finding's own path is always an instance, even if the index missed it
    const all = new Map<string, CallPath>();
    for (const p of found.paths) all.set(pathKey(p), p);
    for (const [k, p] of hit) all.set(k, p);
    all.set(pathKey(own), own);
    const instances = [...all.entries()]
      .map(([k, p]) => ({ k, p }))
      .sort(
        (a, b) =>
          compareText(a.p[0]?.file ?? "", b.p[0]?.file ?? "") ||
          (a.p[0]?.line ?? 0) - (b.p[0]?.line ?? 0) ||
          compareText(a.k, b.k),
      );
    const out: FixInstance[] = instances.map(({ k, p }) => ({
      address: p.map(SAFE_MODULE).join("."),
      file: p[0]?.file ?? "",
      line: p[0]?.line ?? 1,
      flagged: hit.has(k),
    }));
    // a module with instances the check is not on cannot take a source fix
    const callInput = all.size > 1 && (hit.size < all.size || found.truncated);
    let anchor: GroupPlan["anchor"] = null;
    if (callInput) {
      const first = instances.find((i) => hit.has(i.k))?.p ?? instances[0]?.p ?? own;
      const others = [...all.entries()].filter(([k]) => !hit.has(k)).map(([, p]) => p);
      // the outermost call that no unflagged instance shares
      let depth = 0;
      while (
        depth < first.length - 1 &&
        others.some((o) =>
          first.slice(0, depth + 1).every((c, i) => o[i] && callKey(o[i]) === callKey(c)),
        )
      ) {
        depth++;
      }
      const at = first[depth] ?? first.at(-1);
      if (at) {
        anchor = {
          kind: "module_call",
          file: at.file,
          line: at.line,
          address: first
            .slice(0, depth + 1)
            .map(SAFE_MODULE)
            .join("."),
        };
      }
    }
    const plan = { callInput, instances: out, anchor };
    plans.set(key, plan);
    return plan;
  };

  return candidates.map((c): FixDecision => {
    const last = c.chain.at(-1);
    const cw = crosswalkFor(c.check);
    const live: LiveFinding = {
      check: neutralizeCapped(c.check),
      title: neutralizeCapped(c.title),
      resource_uid: neutralizeCappedOptional(c.resourceUid),
      region: neutralizeCappedOptional(c.region),
      address: neutralizeCappedOptional(c.fullAddress),
    };
    const change = (cw?.change ?? []).map((x) => ({ ...x }));
    const resourceEdit: FixDecision["edit"] = {
      kind: "resource",
      file: c.file,
      line: c.line,
      address: neutralizeCapped(c.address),
    };
    const base = { live: [live], live_omitted: 0, change };

    if (!last) {
      return {
        ...base,
        outcome: "fix_in_root",
        edit: resourceEdit,
        instances: [],
        module: null,
        proof: proofFor(cw, "fix_in_root", c.file),
      };
    }
    if (c.external) {
      return {
        ...base,
        outcome: "module_input_or_report",
        edit: { kind: "module_call", file: c.file, line: c.line, address: SAFE_MODULE(last) },
        instances: [],
        module: {
          address: SAFE_MODULE(last),
          source: neutralizeCapped(last.source),
          version: neutralizeCappedOptional(last.version),
        },
        proof: proofFor(cw, "module_input_or_report", c.file),
      };
    }
    const plan = planFor(groupKey(c) ?? "", dirOfCall(last), c.chain);
    if (plan.callInput) {
      return {
        ...base,
        outcome: "fix_module_call_input",
        edit: plan.anchor ?? {
          kind: "module_call",
          file: last.file,
          line: last.line,
          address: SAFE_MODULE(last),
        },
        instances: plan.instances,
        module: null,
        proof: proofFor(cw, "fix_module_call_input", c.file),
      };
    }
    return {
      ...base,
      outcome: "fix_module_source",
      edit: resourceEdit,
      instances: plan.instances,
      module: null,
      proof: proofFor(cw, "fix_module_source", c.file),
    };
  });
}
