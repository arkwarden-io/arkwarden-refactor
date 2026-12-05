import {
  buildSuppressionSummary,
  type EvidenceEnvelope,
  type EvidenceProvenance,
  type EvidenceSubject,
  type EvidenceSuppressionSummary,
} from "@arkwarden/attest/envelope";
import { EVIDENCE_FILE, TOOL_NAME } from "#app/brand";
import type { AssessmentLanguages, AssessmentScorecard } from "#app/mcp/assess";
import { CROSSWALK_DIGEST, type CrosswalkReport } from "#app/mcp/crosswalk";
import { type EidasSeal, eidasSealFor } from "#app/mcp/terraform/eidas";
import {
  IDLE_FLOOR_DOES_NOT_ASSERT,
  type IdleFloorReport,
  idleFloorAsserts,
} from "#app/mcp/terraform/idleFloor";
import type { DriftEvidenceStatement } from "#app/mcp/terraform/planDrift";
import type { ModuleProvenance } from "#app/mcp/terraform/refactor/provenance";
import { SCANNER_EGRESS_ALLOWLIST } from "#app/mcp/terraform/scannerEgress";
import { type EgressIsolation, egressIsolationOf } from "#app/mcp/terraform/scannerNetns";
import type { SignatureMetadata } from "#app/mcp/terraform/signing";
import type { UpgradeEvidenceStatement } from "#app/mcp/terraform/transformPacks";
import {
  type Concern,
  concernKeyOf,
  type ScannerOutcome,
  type Severity,
} from "#app/mcp/terraform/types";
import {
  VERIFICATION_STATUS_LABEL,
  type VerificationStatus,
  type VerificationSummary,
} from "#app/mcp/terraform/verification";
import packageJson from "#package.json" with { type: "json" };

/**
 * Backend-free compliance evidence bundle (an auditor-facing
 * artifact the OSS action can emit with **zero cloud and no backend**, committed
 * to a `compliance/` path). It packages the read-only assessment — posture,
 * per-control statements with their five-status verdict ([[verification]]), the
 * crosswalk index, and the scanner coverage — into one deterministic JSON file.
 *
 * SCHEMA / HONESTY: this is ArkWarden's OWN structured schema, NOT OSCAL. A
 * strict OSCAL (or compliance-trestle / C2P) emitter is a deliberate follow-up,
 * gated on a buyer who actually needs OSCAL — emitting OSCAL nobody consumes is
 * cost without value. The bundle is INDICATIVE alignment guidance, never an audit
 * verdict, and it never claims `pass` for an unfired control (absence of a
 * finding is not proof). Pure builder + a thin file-writing tool.
 */

// v0.2 was ADDITIVE over v0.1 (the `signature` field — Ed25519 signing metadata,
// or an explicit null when no signing key is configured — see [[signing]]).
// v0.3 is ADDITIVE over v0.2: each control statement gains `concern_key`, the
// line-independent anchor (sha1(source|rule|file)) that stays stable across a fix
// that shifts lines — the deep-link key a dashboard finding uses to locate its
// entry in this bundle. Every prior field is unchanged, so older consumers parse.
// v0.4 is ADDITIVE over v0.3: an optional `cost` block carrying the
// credential-free IDLE FLOOR (what the configuration bills at zero traffic) with
// its explicit asserts / does_not_assert pair. Present only when the cost tool
// ran; every prior field is unchanged.
// v0.6 is ADDITIVE over v0.5: an always-present `suppressions` block recording
// what the posture EXCLUDES because a human accepted it (count, per-source
// tally, never-expiring count, and every entry with its reason/expiry). The
// human-readable report always listed waivers; the signed artifact did not, so
// a repo with thirty active waivers signed identically to a clean one. Always
// present — including `count: 0` — because an omitted section is ambiguous.
// v0.7 is ADDITIVE over v0.6: an always-present `seal` block declaring the
// eIDAS electronic-seal tier the `signature` reaches — today `simple` (or
// `none` when unsigned), never `advanced`/`qualified`. Machine-readable rather
// than prose, because "signed ed25519" is easy to over-read as a legal seal in
// a procurement context and the difference is an Art. 35(2) presumption. The
// qualified seal itself (ASiC-E/CAdES-LTA + an Art. 41 timestamp from a
// QTSP) is NOT built — it is blocked on trust-service onboarding, and this
// block is the schema slot it lands in without a breaking change.
// v0.5 was ADDITIVE over v0.4, two blocks:
//   - `provenance` (always present) — WHO produced this evidence: the resolved
//     model, the runtime, and the exact scanner versions the integrity gate
//     observed before executing them (the layer the Trivy compromise
//     exploited; "evidence over trust" now covers the actor, not just the
//     result).
//   - `drift` (present only when detect_plan_drift ran) — the drift statement:
//     drift state, the `forgotten` blind-spot list, provider-noise filtering
//     (auditable, field-by-field), and every coverage gap, each bound stated in
//     the signed artifact itself.
// v0.8 is ADDITIVE over v0.7, one block:
//   - `upgrade` (present only when terraform_provider_upgrade matched a pack) —
//     the upgrade statement: which provider major boundary was crossed, which
//     codified transforms the configuration contained, and the plan that backs
//     it. Carries the pack's own non-exhaustiveness into the signed bytes so a
//     reader cannot mistake the transform list for a complete migration.
// v0.9 is ADDITIVE over v0.8, inside the `cost` block only:
//   - `cost.providers[]` — a per-cloud subtotal, each in its OWN currency. AWS
//     joins Azure in the idle-floor catalog, and the two vendors quote in
//     different currencies (the AWS bulk API is USD for every region; the Azure
//     snapshot is EUR). `EUR 120 + USD 90` is not a number, so no cross-provider
//     total exists anywhere in the bundle — the schema makes the mistake
//     unrepresentable instead of warning against it.
//   - `cost.resources[].provider` / `.currency` — a resources list spanning two
//     clouds would otherwise carry two currencies with nothing distinguishing them.
//   - `cost.currency` / `.region` / `.priced_at` / `.monthly_floor` become
//     OPTIONAL: present exactly when one cloud priced everything (which is every
//     bundle produced before this version, so v0.4-era consumers are unaffected),
//     absent in a multi-cloud estate rather than describing one cloud and
//     silently omitting the other.
// v0.10 is ADDITIVE over v0.9, one always-present block:
//   - `languages` — which IaC languages the tree contains, which of them the run
//     reported on, and which no installed scanner can read. `coverage` above
//     answers which TOOLS ran; this answers over WHAT, and a reader cannot infer
//     the second from the first. Without it a repo of Terraform plus Pulumi —
//     whose Pulumi half is structurally unscannable — produced a signed `clean`
//     posture with nothing in the bytes saying a language had gone unread.
//     Always present, like `suppressions`, so a Terraform-only tree is
//     distinguishable from one whose scope was narrowed.
// v0.11 is ADDITIVE over v0.10, one always-present block:
//   - `egress` — the network-egress bound each third-party scanner's subprocess
//     actually ran under: `kernel` (a fresh network namespace), `partial` (the
//     env-level proxy denial only) or `open`, with its asserts / does_not_assert
//     pair. The run summary already carried this; the signed bytes did not, so
//     a bundle produced by scanners that could have called home signed
//     identically to one produced by scanners that could not. Always present,
//     with `open` spelled out rather than implied by absence.
//
// v0.12 is ADDITIVE over v0.11, one always-present block:
//   - `scope` — what the posture above was computed OVER: the severity threshold
//     the run applied, how many in-scope findings it dropped before the posture,
//     summary and control statements were built, and a hash of the scanned
//     files. Without it a `clean` posture produced under a `critical` threshold
//     signed identically to one that had seen every finding, and the subject's
//     commit (the CI checkout) did not say what tree the agent had edited it into.
//
// The id is bumped rather than reused because the block is REQUIRED: two
// structurally different bundles carrying the same schema id is the failure a
// version exists to prevent, and a consumer keying off `schema` to decide which
// fields it may rely on would otherwise be wrong about half the bundles it sees.
export const EVIDENCE_SCHEMA = "arkwarden-evidence/v0.12" as const;
export const DEFAULT_EVIDENCE_PATH = `compliance/${EVIDENCE_FILE}`;

interface EvidenceControlStatement {
  concern_id: string;
  /** line-independent anchor (sha1(source|rule|file), see `concernKeyOf`) — the
   * stable deep-link key into this bundle: a dashboard finding carries the same
   * key, so its entry here is locatable even after a fix shifts line numbers.
   * Absent when the backing concern wasn't supplied to the builder. */
  concern_key?: string | undefined;
  rule_id: string;
  /** the five-status verdict for this statement (fail / not-code-verifiable). */
  status: VerificationStatus;
  severity?: string | undefined;
  file?: string | undefined;
  line?: number | null | undefined;
  controls: { framework: string; control: string; title: string }[];
}

/**
 * A refactor's evidence statement — emitted only for a refactor run. Carries the
 * verdict, the equivalence sub-results that BACK it (when a keys-free proof ran),
 * the adopted-module provenance, and BOTH what it asserts and what it
 * explicitly does NOT. A `proposed-unproven` verdict (a b.4 third-party adoption
 * shipped without a plan) asserts nothing about runtime behaviour.
 */
export interface EvidenceRefactorStatement {
  verdict:
    | "equivalence-proven"
    | "equivalence-failed"
    | "equivalence-unverifiable"
    | "proposed-unproven";
  equivalence?:
    | {
        resource_set_preserved: boolean;
        arguments_preserved: boolean;
        moves_exhaustive: boolean;
        moves_detected: number;
        uncovered_moves: number;
        validate_passed: boolean;
        fmt_clean: boolean;
      }
    | undefined;
  /** every external module the config adopts, with its pinned version (provenance
   * discipline — the analog to a SHA-pinned action). */
  module_provenance: ModuleProvenance[];
  /** true when the change is proposed but unproven — the unmissable b.4 marker. */
  proposed_unproven: boolean;
  asserts: string;
  does_not_assert: string;
}

/**
 * The cost statement: the credential-free IDLE FLOOR — what this
 * configuration bills at zero traffic — with the same asserts/does_not_assert
 * honesty pair the refactor statement carries. Deliberately NOT a monthly total:
 * usage-dependent lines are not derivable from Terraform, so the floor is the
 * only cost figure this bundle is willing to sign.
 */
export interface EvidenceCostStatement {
  /**
   * Per-cloud subtotals, each in its OWN currency. Vendors quote in
   * different currencies — the Azure snapshot is EUR, the AWS bulk API is USD —
   * and `EUR 120 + USD 90` is not a number, so no cross-provider total exists
   * anywhere in this bundle.
   */
  providers: {
    provider: string;
    currency: string;
    region: string;
    /** ISO date the bundled price snapshot was captured — makes staleness visible. */
    priced_at: string;
    monthly_floor: number;
  }[];
  /**
   * Currency / region / priced_at / monthly_floor for the SINGLE-cloud case.
   *
   * Present only when exactly one provider priced anything — which is every
   * bundle produced before v0.9, so a v0.4-era consumer keeps reading the same
   * fields. In a multi-cloud estate they are ABSENT rather than filled with one
   * cloud's figures: an omitted field is honest, a field describing the wrong
   * cloud is not.
   */
  currency?: string | undefined;
  region?: string | undefined;
  priced_at?: string | undefined;
  monthly_floor?: number | undefined;
  /** One entry per resource contributing to the floor. */
  resources: {
    address: string;
    resource_type: string;
    /** Which cloud priced it — a `resources` list spanning two clouds would
     *  otherwise carry two currencies with no way to tell them apart. */
    provider: string;
    currency: string;
    file: string;
    line: number;
    monthly_cost: number;
  }[];
  /** Catalogued resources left unpriced because their tier was not identifiable
   *  — the signed floor is a lower bound by exactly these. */
  unpriced: {
    address: string;
    resource_type: string;
    provider: string;
    file: string;
    line: number;
    reason: string;
  }[];
  asserts: string;
  does_not_assert: string;
}

// buildSuppressionSummary moved to `@arkwarden/attest/envelope` — the
// always-present-including-count-0 discipline is envelope mechanism, not
// product content. `AssessWaiver` is structurally assignable to its
// `SuppressionWaiver` input, so call sites pass waivers unchanged.

/**
 * Build the cost evidence statement (pure). Returns undefined when no cost
 * analysis ran or nothing priced, so the bundle omits the section entirely
 * rather than signing a zero that could be read as "this costs nothing".
 */
export function buildCostStatement(
  report: IdleFloorReport | undefined,
): EvidenceCostStatement | undefined {
  if (!report || report.items.length === 0) return undefined;
  // The scalar fields describe ONE cloud, so they are emitted only when there is
  // exactly one to describe. Filling them from the first provider in a
  // multi-cloud estate would sign a figure that silently excludes the others.
  const only = report.providers.length === 1 ? report.providers[0] : undefined;
  return {
    providers: report.providers.map((p) => ({
      provider: p.provider,
      currency: p.currency,
      region: p.region,
      priced_at: p.priced_at,
      monthly_floor: p.monthly_floor,
    })),
    ...(only
      ? {
          currency: only.currency,
          region: only.region,
          priced_at: only.priced_at,
          monthly_floor: only.monthly_floor,
        }
      : {}),
    resources: report.items.map((i) => ({
      address: i.address,
      resource_type: i.resourceType,
      provider: i.provider,
      currency: i.currency,
      file: i.file,
      line: i.line,
      monthly_cost: i.monthly_cost,
    })),
    /** Catalogued resources left unpriced because their tier was not
     *  identifiable — the signed floor is a lower bound by exactly these. */
    unpriced: report.unpriced.map((u) => ({
      address: u.address,
      resource_type: u.resourceType,
      provider: u.provider,
      file: u.file,
      line: u.line,
      reason: u.reason,
    })),
    asserts: idleFloorAsserts(report),
    does_not_assert: IDLE_FLOOR_DOES_NOT_ASSERT,
  };
}

/** the equivalence sub-results buildRefactorStatement reads (the shape recorded
 * in `scanSession.refactorEquivalence`). */
export interface RefactorEquivalenceInput {
  equivalent: boolean;
  /** `declined` (a violation was established) vs `unverifiable` (the evidence
   * does not settle it). Optional so a recording made before the verdict existed
   * still builds a statement — it then reads as the plain failed case. */
  verdict?: "proven" | "declined" | "unverifiable";
  resource_set_equivalent: boolean;
  arg_names_equivalent: boolean;
  moves_exhaustive: boolean;
  moves_detected: number;
  validate_passed: boolean;
  fmt_clean: boolean;
  uncovered_moves: { from: string; to: string }[];
  /** relocated argument values resolved back to their call site and proven
   * unchanged. Optional and additive: the assertion below names it only when it
   * actually happened, so a bundle never claims a value check that did not run. */
  values_verified?: number;
}

/**
 * What a proposed-unproven change IS, named from the mode that made it. The
 * agent's flag says only that the change is unproven; a signed statement that
 * called a version bump a module adoption would misdescribe the artefact it
 * signs.
 */
export function proposedChangeOf(mode: string | undefined): string {
  switch (mode) {
    case "UpdateDependencies":
      return "dependency version change";
    case "ModernizeDeprecated":
      return "deprecated-pattern migration";
    default:
      return "third-party-module adoption";
  }
}

/**
 * Build the refactor evidence statement (pure). Returns undefined when nothing
 * refactor-related happened (no equivalence proof, not a proposed-unproven b.4,
 * no external module) so the bundle omits the section entirely. ArkWarden asserts
 * only what the inputs prove — a failed or absent proof asserts nothing.
 */
export function buildRefactorStatement(args: {
  equivalence?: RefactorEquivalenceInput | undefined;
  provenance: ModuleProvenance[];
  proposedUnproven: boolean;
  /** the recorded plan's aggregate totals, when one ran this session. Prose
   * only: with a reviewed plan the statement must not claim "no terraform plan
   * was run", but the VERDICT stays `proposed-unproven` — the claim rests on a
   * human reviewing that plan, which is not something this bundle can assert. */
  planTotals?:
    | { to_add: number; to_change: number; to_destroy: number; destructive: number }
    | undefined;
  /** the agent recorded the reviewed-plan outcome (b.4 with credentials). */
  reviewedPlan?: boolean;
  /** what the unproven change is (`proposedChangeOf`); a module adoption when
   * absent. */
  change?: string;
}): EvidenceRefactorStatement | undefined {
  const { equivalence, provenance, proposedUnproven, planTotals, reviewedPlan } = args;
  const change = args.change ?? proposedChangeOf(undefined);
  if (!equivalence && !proposedUnproven && !reviewedPlan && provenance.length === 0)
    return undefined;

  let verdict: EvidenceRefactorStatement["verdict"];
  let asserts: string;
  let doesNotAssert: string;
  if (equivalence?.equivalent) {
    verdict = "equivalence-proven";
    asserts =
      "structure changed, behaviour preserved — same resource set, identical arguments, every relocation covered by a `moved {}` block, terraform validate + fmt clean." +
      // Named only when it ran. A refactor that relocated nothing behind a
      // module boundary has no parameterisation to verify, and a statement
      // implying otherwise would overclaim on a signed artefact.
      ((equivalence.values_verified ?? 0) > 0
        ? ` ${equivalence.values_verified} relocated argument value(s) were resolved back to their call site and are unchanged.`
        : "");
    doesNotAssert =
      "that unrelated resources are correct or the configuration is otherwise optimal; completeness is never claimed.";
  } else if (equivalence?.verdict === "unverifiable") {
    // The distinction G3 exists for. The gate blocked this exactly as it blocks
    // a `declined` refactor — fail-closed is not in question. What differs is the
    // CLAIM: "equivalence failed" asserts we established non-equivalence, which we
    // did not. This verdict says only that the evidence did not settle it.
    verdict = "equivalence-unverifiable";
    asserts =
      "nothing — equivalence could NOT BE ESTABLISHED either way from the available evidence, so this change must not be treated as behaviour-preserving.";
    doesNotAssert =
      "that the change alters behaviour — that was not established either. The proof was inconclusive, not negative; see the run reasons for what could not be attributed.";
  } else if (equivalence) {
    verdict = "equivalence-failed";
    asserts =
      "nothing — the equivalence proof did NOT pass, so this change must not be treated as behaviour-preserving.";
    doesNotAssert = "behaviour-equivalence (the proof failed; see the run reasons).";
  } else {
    // proposed-unproven b.4 (or provenance recorded with no proof context).
    verdict = "proposed-unproven";
    if (planTotals) {
      asserts =
        "nothing about runtime behaviour beyond what the recorded terraform plan shows — this " +
        `${change} is behaviour-ALTERING and ships for human review of that plan.`;
      doesNotAssert =
        "behaviour-equivalence (it alters behaviour and is not claimed equivalent). A terraform " +
        `plan WAS recorded (+${planTotals.to_add} ~${planTotals.to_change} -${planTotals.to_destroy}); ` +
        "the claim rests on a human reviewing that delta, which this bundle cannot assert.";
    } else {
      asserts = `nothing about runtime behaviour — this ${change} is PROPOSED only and was not verified against a plan.`;
      doesNotAssert =
        "behaviour-equivalence (it alters behaviour and is not claimed equivalent); no terraform plan was run.";
    }
  }

  return {
    verdict,
    equivalence: equivalence
      ? {
          resource_set_preserved: equivalence.resource_set_equivalent,
          arguments_preserved: equivalence.arg_names_equivalent,
          moves_exhaustive: equivalence.moves_exhaustive,
          moves_detected: equivalence.moves_detected,
          uncovered_moves: equivalence.uncovered_moves.length,
          validate_passed: equivalence.validate_passed,
          fmt_clean: equivalence.fmt_clean,
        }
      : undefined,
    module_provenance: provenance,
    proposed_unproven: verdict === "proposed-unproven",
    asserts,
    does_not_assert: doesNotAssert,
  };
}

/** The egress bound each third-party scanner that ran was held to. */
export interface EvidenceEgressStatement {
  /** scanner → `kernel` | `partial` | `open`, keys sorted; a scanner that did
   * not run is absent. */
  scanners: Record<string, "open" | EgressIsolation>;
  asserts: string;
  does_not_assert: string;
}

const EGRESS_ASSERTS =
  "Each listed third-party scanner ran with the network-egress bound shown, as applied to its " +
  "own subprocesses: `kernel` — every execution of its binary in this run was inside a fresh " +
  "network namespace with no route out; `partial` — an environment-level proxy denial only, " +
  "which a binary can ignore; `open` — no restriction.";
const EGRESS_DOES_NOT_ASSERT =
  "Covers only the listed scanners — not the Action, `terraform`, or any other process in the " +
  "run. `kernel` bounds the scanner's own connections; it does not stop a scanner leaving a file " +
  "or message for a process outside its namespace to act on later. A scanner that did not run " +
  "is not listed.";

/**
 * The egress statement for the scanners governed by `tools_network`, read from
 * what each outcome recorded (never from the input), so the signed claim is
 * exactly the bound the subprocess got.
 *
 * `kernel` promises EVERY execution in the run, and an outcome records only the
 * executions before it was built — a cached one predates any later run of the
 * same binary outside the namespace (an external-module fetch needs the
 * network). So a recorded `kernel` is re-checked against the run's executions
 * so far and downgraded to `partial` when any escaped.
 */
export function buildEgressStatement(
  outcomes: readonly Pick<ScannerOutcome, "source" | "ran" | "egress_isolation">[],
): EvidenceEgressStatement {
  const scanners: EvidenceEgressStatement["scanners"] = {};
  for (const o of [...outcomes].sort((a, b) => (a.source < b.source ? -1 : 1))) {
    if (!o.ran || !Object.hasOwn(SCANNER_EGRESS_ALLOWLIST, o.source)) continue;
    const recorded = o.egress_isolation ?? "open";
    scanners[o.source] = recorded === "kernel" ? egressIsolationOf(o.source) : recorded;
  }
  return { scanners, asserts: EGRESS_ASSERTS, does_not_assert: EGRESS_DOES_NOT_ASSERT };
}

// EvidenceSuppressionRecord, EvidenceSuppressionSummary, EvidenceProvenance and
// EvidenceSubject moved to `@arkwarden/attest/envelope` (imported above).
// The WHY-IN-THE-SIGNED-BYTES rationale for suppressions — a repo with thirty
// active waivers must not sign identically to a clean one — travelled with them.

/** The view of the findings a bundle's posture was computed over. */
export interface EvidenceScope {
  /** the operator's severity threshold the run applied (never chosen by the model). */
  severity_threshold: Severity;
  /** in-scope findings below the threshold, left out of the posture, summary and statements. */
  omitted_below_threshold: number;
  /** sha256 of the scanned files (the working tree at scan time, which may differ from the CI checkout). */
  scanned_tree_sha256: string;
}

/**
 * The product bundle: the shared envelope (schema id, timestamp, tool,
 * provenance, subject, suppressions, signature, disclaimer — see
 * `@arkwarden/attest/envelope`) extended with ArkWarden's statement
 * sections. The serialised FIELD ORDER is part of the signed bytes and comes
 * from the object literal in `buildEvidenceBundle` below, not from this type.
 */
export interface EvidenceBundle extends EvidenceEnvelope<typeof EVIDENCE_SCHEMA> {
  /** ArkWarden's own schema id — explicitly NOT OSCAL (see module note). */
  schema: typeof EVIDENCE_SCHEMA;
  tool: { name: typeof TOOL_NAME; version: string };
  posture: AssessmentScorecard["posture"];
  summary: {
    total: number;
    by_severity: AssessmentScorecard["by_severity"];
    verification: VerificationSummary["counts"];
  };
  /** one statement per mapped concern, each carrying its status + controls. */
  control_statements: EvidenceControlStatement[];
  /** which scanners code-verified vs which were inconclusive (coverage gaps). */
  coverage: VerificationSummary["coverage"];
  /**
   * Which IaC languages the tree contains, which of them this run reported on,
   * and which no installed scanner can read.
   *
   * In the bundle because `coverage` above answers "which TOOLS ran" and this
   * answers "over WHAT", and a reader cannot infer the second from the first. A
   * repo of Terraform plus Pulumi whose Pulumi half is structurally unscannable
   * otherwise yields a signed `clean` posture with nothing in the bytes saying
   * a language went unread — the same silent-partial-coverage failure the
   * scanner gaps exist to prevent, one level up.
   */
  languages: AssessmentLanguages;
  /** what the posture, summary and statements were computed over. Always present. */
  scope: EvidenceScope;
  /** the network-egress bound each third-party scanner ran under. Always
   * present — `open` is stated, not implied by an omitted block. */
  egress: EvidenceEgressStatement;
  /** what the posture above EXCLUDES because a human accepted it. Always
   * present (0 when nothing was silenced) so a clean repo and a quiet one are
   * distinguishable from the signed bytes alone. */
  suppressions: EvidenceSuppressionSummary;
  crosswalk: {
    version: string;
    reviewed: string;
    /** sha256 of the reviewed crosswalk tables that produced these verdicts —
     *  binds the exact (integrity-gated) control mapping into the signed bundle. */
    digest: string;
    by_framework: CrosswalkReport["by_framework"];
  };
  /** the five-status legend, so the bundle is self-describing for an assessor. */
  legend: Record<VerificationStatus, string>;
  /** present only on a refactor run — the equivalence/proposed-unproven statement
   * with the proof that backs it (omitted entirely otherwise). */
  refactor?: EvidenceRefactorStatement | undefined;
  /** present only when the credential-free cost analysis ran — the idle
   * floor (what this bills at zero traffic), never a monthly total. */
  cost?: EvidenceCostStatement | undefined;
  /** present only when detect_plan_drift ran — the drift statement:
   * signed, bounded proof of whether live infrastructure matched the committed
   * configuration when the plan artifact was produced, with the `forgotten`
   * blind-spot list and every coverage gap carried in the claim itself. */
  drift?: DriftEvidenceStatement | undefined;
  /** present only when a provider-major upgrade was detected — which
   * boundary was crossed, the codified transforms found in this configuration,
   * and the plan that proves (or fails to prove) the result. A `no-plan` verdict
   * is recorded rather than omitted: an upgrade shipped without a plan is
   * exactly the thing a reader must be able to see. */
  upgrade?: UpgradeEvidenceStatement | undefined;
  /** Ed25519 signing metadata (public key + fingerprint + the sibling `.sig`
   * carrying the detached signature over this file's exact bytes), or an
   * explicit null when no ARKWARDEN_SIGNING_KEY is configured — never fake. */
  signature: SignatureMetadata | null;
  /** Always-present eIDAS assurance declaration: which electronic-seal
   * tier the `signature` above actually reaches, and — the load-bearing half —
   * which it does not. `signature` says HOW the bytes were signed; this says
   * WHAT THAT IS WORTH legally, so a reader cannot over-read an Ed25519
   * signature as a qualified seal. Present even when unsigned (`level: "none"`),
   * because an omitted section is ambiguous. See [[eidas]]. */
  seal: EidasSeal;
  disclaimer: string;
}

const DISCLAIMER =
  "Indicative alignment guidance from a deterministic starter rule-pack — NOT an " +
  "audit verdict. Statuses are code-verified only; an inconclusive check is a " +
  "coverage gap (not a pass) and absence of a finding is not proof of compliance.";

/**
 * A per-language count map with its keys in a fixed order. The language walk
 * fills `file_counts` in directory-read order, which is filesystem-dependent, so
 * the same tree on two runners would otherwise sign two different byte strings.
 */
function sortedCounts(
  counts: AssessmentLanguages["file_counts"],
): AssessmentLanguages["file_counts"] {
  return Object.fromEntries(
    Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

/**
 * Build the evidence bundle from an assessment's scorecard + crosswalk. Pure —
 * `generatedAt` and the subject identifiers are passed in so the same inputs
 * always produce the same bytes (and tests don't need a clock). Control
 * statements come from the crosswalk entries (which already carry the
 * verification status), enriched with the concern's severity/location when the
 * scanned concerns are supplied (the crosswalk entry itself carries neither).
 */
export function buildEvidenceBundle(args: {
  scorecard: AssessmentScorecard;
  crosswalk: CrosswalkReport;
  subject: EvidenceSubject;
  generatedAt: string;
  version?: string;
  /** the scanned concerns backing the crosswalk entries — the source of each
   * statement's severity/file/line enrichment. */
  concerns?: Concern[];
  refactor?: EvidenceRefactorStatement | undefined;
  /** the idle-floor statement; omitted when no cost analysis ran. */
  cost?: EvidenceCostStatement | undefined;
  /** the drift statement; omitted when detect_plan_drift didn't run. */
  drift?: DriftEvidenceStatement | undefined;
  /** the upgrade statement; omitted when no provider-major pack applied. */
  upgrade?: UpgradeEvidenceStatement | undefined;
  /** who produced this evidence. REQUIRED — an evidence bundle that
   * doesn't name its actor is the gap this block exists to close. Callers pass
   * real values (the builder stays pure; no ambient reads here). */
  provenance: EvidenceProvenance;
  /** the severity view the posture was computed over. REQUIRED: a bundle that does not say
   * what it filtered would read as a posture over everything. */
  scope: EvidenceScope;
  /** the egress statement (see `buildEgressStatement`). REQUIRED for the same
   * reason as `provenance`: a caller that forgot it must not sign "open". */
  egress: EvidenceEgressStatement;
  /** signing metadata when a key is configured; omitted/null ⇒ explicit
   * `"signature": null` (the honest-unsigned marker). */
  signature?: SignatureMetadata | null;
}): EvidenceBundle {
  const { scorecard, crosswalk, subject, generatedAt, refactor, cost, drift, upgrade } = args;
  const concernById = new Map((args.concerns ?? []).map((c) => [c.id, c]));
  const control_statements: EvidenceControlStatement[] = crosswalk.entries.map((e) => {
    const concern = concernById.get(e.concern_id);
    return {
      concern_id: e.concern_id,
      rule_id: e.rule_id,
      status: e.status,
      ...(concern
        ? {
            concern_key: concernKeyOf(concern),
            severity: concern.severity,
            file: concern.location.file,
            line: concern.location.line,
          }
        : {}),
      controls: e.controls,
    };
  });
  return {
    schema: EVIDENCE_SCHEMA,
    generated_at: generatedAt,
    tool: { name: TOOL_NAME, version: args.version ?? packageJson.version },
    provenance: args.provenance,
    subject,
    posture: scorecard.posture,
    summary: {
      total: scorecard.total,
      by_severity: scorecard.by_severity,
      verification: scorecard.verification.counts,
    },
    control_statements,
    coverage: scorecard.verification.coverage,
    languages: {
      ...scorecard.languages,
      file_counts: sortedCounts(scorecard.languages.file_counts),
      by_language: sortedCounts(scorecard.languages.by_language),
    },
    scope: args.scope,
    egress: args.egress,
    // Derived from the scorecard the report already renders, so the signed
    // bundle and the human-readable report can never disagree about what was
    // silenced.
    suppressions: buildSuppressionSummary(scorecard.waivers),
    crosswalk: {
      version: crosswalk.version,
      reviewed: crosswalk.reviewed,
      digest: CROSSWALK_DIGEST,
      by_framework: crosswalk.by_framework,
    },
    legend: VERIFICATION_STATUS_LABEL,
    ...(refactor ? { refactor } : {}),
    ...(cost ? { cost } : {}),
    ...(drift ? { drift } : {}),
    ...(upgrade ? { upgrade } : {}),
    signature: args.signature ?? null,
    // Derived from the signature actually present, never from configuration, so
    // the declared level can't drift from what the bundle really carries.
    seal: eidasSealFor(args.signature ?? null),
    disclaimer: DISCLAIMER,
  };
}
