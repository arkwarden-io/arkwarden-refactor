import { type } from "arktype";
import { buildConcern, type Concern, type Severity } from "#app/mcp/terraform/types";

/**
 * Detect infrastructure DRIFT from a `terraform show -json` plan artifact WITHOUT the
 * engine ever holding a cloud credential. The customer's CI already runs
 * `terraform plan` (that is where the creds live) and writes the plan out as JSON;
 * Terramend reads that artifact and reports which resources have drifted from code.
 * This is the sovereign, zero-credential companion to running `terraform_plan`
 * against live state ourselves.
 *
 * Scope: a plan produced on a run whose CODE is unchanged (a scheduled / drift
 * workflow) shows changes only because the live state diverged — that is drift.
 * Each `resource_changes[]` entry with a mutating action is a drift item. Drift is
 * DETECTION ONLY here: reconciling it is an `apply` or a code change a human owns.
 *
 * NB the parser: this reads the `terraform show -json` DOCUMENT form
 * (`resource_changes[].change.actions[]`), NOT the `terraform plan -json` log stream
 * (`plan.ts`). They are different shapes; a CI plan artifact is the document form.
 * Pure: no filesystem, no network (the tool supplies the JSON + the resource index).
 */

// --- plan document schema ----------------------------------------------------

const PlanResourceChange = type({
  address: "string",
  "type?": "string",
  "name?": "string",
  change: type({
    actions: "string[]",
  }),
});

export const PlanDocument = type({
  "resource_changes?": PlanResourceChange.array(),
});

// --- drift classification ----------------------------------------------------

/** Actions that do not mutate live infrastructure (mirrors `plan.ts`, plus the
 *  document-form `no-op` spelling). A change made up only of these is not drift. */
const NON_MUTATING: ReadonlySet<string> = new Set(["no-op", "noop", "read"]);

export type DriftKind = "modified" | "deleted" | "recreated" | "replaced";

export interface DriftItem {
  address: string;
  type: string | null;
  name: string | null;
  /** the raw plan actions, e.g. ["update"] or ["delete","create"]. */
  actions: string[];
  kind: DriftKind;
}

/** Classify a resource change's actions into a drift kind, or null when the change
 *  is non-mutating (no drift). */
function classify(actions: string[]): DriftKind | null {
  const acts = actions.filter((a) => !NON_MUTATING.has(a));
  if (acts.length === 0) return null;
  const set = new Set(acts);
  if (set.has("create") && set.has("delete")) return "replaced";
  if (set.has("delete")) return "deleted";
  if (set.has("create")) return "recreated"; // live is missing the resource
  if (set.has("update")) return "modified";
  return null;
}

/** Every drifted resource in a plan document. A clean plan yields `[]`. */
export function detectDrift(doc: typeof PlanDocument.infer): DriftItem[] {
  const items: DriftItem[] = [];
  for (const rc of doc.resource_changes ?? []) {
    const kind = classify(rc.change.actions);
    if (!kind) continue;
    items.push({
      address: rc.address,
      type: rc.type ?? null,
      name: rc.name ?? null,
      actions: rc.change.actions,
      kind,
    });
  }
  return items;
}

// --- drift → concerns --------------------------------------------------------

const DRIFT_SEVERITY: Record<DriftKind, Severity> = {
  // Losing/replacing a live resource to reconcile risks data loss — the loud cases.
  deleted: "high",
  replaced: "high",
  recreated: "medium",
  modified: "medium",
};

const DRIFT_EVIDENCE: Record<DriftKind, string> = {
  modified: "configuration has drifted from code (a plan would update it to reconcile)",
  deleted: "the resource no longer exists in live infrastructure (a plan would recreate it)",
  recreated: "the resource is missing from live infrastructure and would be created",
  replaced: "live state has drifted such that a plan would destroy and recreate it",
};

/** Resolve a Terraform address to its source location, or null when the address
 *  isn't found in the repo's code (e.g. a resource removed from code but still in
 *  state). Supplied by the tool from a `.tf` resource index. */
export type LocationResolver = (address: string) => { file: string; line: number } | null;

/** A drift item that couldn't be tied to a resource block in code (reported, not dropped). */
export interface UnlocatedDrift {
  address: string;
  kind: DriftKind;
  reason: string;
}

export interface DriftConcerns {
  concerns: Concern[];
  unlocated: UnlocatedDrift[];
}

/**
 * Turn drift items into `reviewer`-source concerns at each resource's file:line.
 * Drift is honestly `not-code-verifiable` by the ✗→✓ re-scan (proving it fixed needs
 * live cloud access, which Terramend refuses) — the `reviewer` source carries exactly
 * that meaning. Items whose address isn't in code are returned under `unlocated`.
 */
export function driftToConcerns(items: ReadonlyArray<DriftItem>, resolve: LocationResolver): DriftConcerns {
  const concerns: Concern[] = [];
  const unlocated: UnlocatedDrift[] = [];
  for (const item of items) {
    const loc = resolve(item.address);
    if (!loc) {
      unlocated.push({
        address: item.address,
        kind: item.kind,
        reason: "no resource block in the repo matched this drifted address",
      });
      continue;
    }
    concerns.push(
      buildConcern({
        source: "reviewer",
        // A stable, address-scoped rule token so the same drifted resource keeps its id.
        rule: `drift-${item.kind}-${item.address}`,
        file: loc.file,
        line: loc.line,
        severity: DRIFT_SEVERITY[item.kind],
        category: "correctness",
        evidence: `${item.address}: ${DRIFT_EVIDENCE[item.kind]}`,
        remediation_hint:
          "Reconcile the drift (an apply, or reverse the out-of-band change) or update the code to " +
          "match intent — a human decision; Terramend never applies.",
      }),
    );
  }
  return { concerns, unlocated };
}
