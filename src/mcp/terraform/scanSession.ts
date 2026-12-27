import type { ProvenFixPattern } from "#app/mcp/terraform/fixMemory";
import type { IdleFloorReport } from "#app/mcp/terraform/idleFloor";
import type { NoiseProfile } from "#app/mcp/terraform/noiseProfile";
import type { DriftEvidenceStatement } from "#app/mcp/terraform/planDrift";
import type { PairAnalysis } from "#app/mcp/terraform/planPairs";
import type { PolicyGateResult } from "#app/mcp/terraform/policyGate";
import type { ProwlerPass } from "#app/mcp/terraform/prowlerOcsf";
import type { StandardsReport } from "#app/mcp/terraform/standardsReport";
import {
  buildUpgradeStatement,
  type ProvenTransform,
  type TransformMatch,
  type UpgradeEvidenceStatement,
  type UpgradeIntent,
} from "#app/mcp/terraform/transformPacks";
import type {
  CloudRef,
  Concern,
  ExternalFixProof,
  GateDelta,
  NativeSkip,
  PlanFile,
  UnmanagedFinding,
} from "#app/scan/index";

/**
 * The terraform tool-to-tool session: the explicit, typed channel the terraform
 * MCP tools use to hand results to one another (and to end-of-run reporting)
 * across separate, agent-mediated invocations.
 *
 * This used to be ~11 loose fields on the 69-field `ToolState` god-bag, where
 * the coupling was invisible in every signature and the ordering was silently
 * load-bearing. Naming the channel makes the contract greppable and testable:
 *
 *   - `terraform_scan` / `terraform_assess` / `read_findings` POPULATE the
 *     baseline (`baselineConcernIds` / `baselineConcernKeys` /
 *     `baselineFmtDriftFiles`) and the acted-on set (`lastScanConcerns`).
 *   - `terraform_plan` POPULATES `plannedDestroy` + the confidence signals
 *     (`lastBlastTier`, `lastIdempotent`); `infracost_diff` populates
 *     `lastCostDirection`; `terraform_emit_sarif` sets `emittedSarifPath`;
 *     the refactor equivalence check sets `refactorEquivalence` and
 *     `terraform_emit_evidence` sets `refactorProposedUnproven`.
 *   - `terraform_verify_remediation` CONSUMES the baseline + confidence signals;
 *     `terraform_validate` consumes `baselineFmtDriftFiles`; the push guardrails
 *     consume `plannedDestroy` / `refactorEquivalence`; end-of-run reporting
 *     (`runLifecycle`, `cloudReport`) consumes `lastScanConcerns` /
 *     `emittedSarifPath` / the refactor markers.
 *
 * Every field is still LITERAL (records a thing that happened) and every
 * consumer degrades gracefully when its producer didn't run this session
 * (`undefined`), so the ordering is documented here rather than assumed.
 * Reach it through {@link scanSessionOf} so a partially-constructed `ToolState`
 * (chiefly in tests) lazily gets a session rather than throwing.
 */
/** The live-cloud findings of one feed, or of every feed of the run merged. */
export interface CloudFeed {
  refs: Map<string, CloudRef>;
  unmanaged: UnmanagedFinding[];
  passes: ProwlerPass[];
  /**
   * The Cloud may read a live-cloud finding this feed lacks as fixed: the operator supplied the feed, and every
   * alert in it is in `unmanaged`. False for a feed from the checkout, one the agent named, one of a pull-request
   * run, one with muted, manual or unreadable records, and one with an alert that was cut or tied to code,
   * which the report does not carry.
   */
  complete: boolean;
}

export interface ScanSession {
  // full pre-fix scan id set (the deduped union of every scanner's concern ids,
  // unfiltered by severity), captured by terraform_scan. read by
  // terraform_verify_remediation to compute regressions = current −
  // baseline (concern ids the fix INTRODUCED). undefined until the first scan.
  baselineConcernIds?: string[];
  // enterprise-integrity — the LINE-INDEPENDENT keys (concernKeyOf) of the
  // same full pre-fix baseline. terraform_verify_remediation diffs on these, not
  // raw ids, so a fix that SHIFTS lines (almost every fix) can't make an unfixed
  // concern look resolved nor a pre-existing one look like a regression. Set
  // alongside baselineConcernIds by terraform_scan / read_findings.
  baselineConcernKeys?: string[];
  // files that already failed `terraform fmt -check` at the pre-fix baseline
  // scan (before any edit). read by terraform_validate so PRE-EXISTING style
  // drift the run didn't introduce never gates `passed` — a scoped remediation
  // must not reformat unrelated lines just to clear drift the file already had.
  // Set alongside baselineConcernIds by terraform_scan / read_findings;
  // undefined until the first scan (validate then falls back to gating on all
  // drift, preserving pre-change behaviour outside the remediation flow).
  baselineFmtDriftFiles?: string[];
  // the most recent terraform_scan's reported concern set (post scope/severity
  // filtering — what the run acted on). read at end-of-run by
  // finalizeSuccessRun to emit the SARIF artifact + findings-count output, and
  // by cloudReport to build the dashboard report. undefined until a scan ran;
  // [] means the scan came back clean.
  lastScanConcerns?: Concern[];
  // the sources the scan behind `lastScanConcerns` did not read in full (see incompleteSources.ts).
  // Empty = all read in full; undefined = not known, and the Cloud report says nothing.
  lastScanIncomplete?: string[] | undefined;
  // every concern ANY concern source this run reported, by id. An id is
  // line-pinned, so a re-scan after an edit reports the same finding under a
  // new id and replaces lastScanConcerns; verify must still key the ids the
  // agent took from the FIRST scan (`concernKeyOf`), or it falls back to
  // matching ids exactly and calls every line-shifted finding resolved.
  concernsById?: Map<string, Concern>;
  // the resource each reported concern sat in when it was reported (by id), and
  // per (scanner, rule, file) key the resources the rule fired on the first time
  // the run saw that key. terraform_verify_remediation reads both to count a fix
  // on one resource while the rule still fires on another (see verifySites).
  siteById?: Map<string, string | null>;
  firstSitesByKey?: Map<string, Set<string | null>>;
  // the Terraform and scanner config as they stood when the run first read findings, as a commit
  // no ref names; null outside a repository or when git could not build it. terraform_verify_remediation tells a skip comment
  // added since from one that was there (see fixSuppressions).
  treeBeforeFix?: string | null;
  // what proves each ingested cloud finding's fix, by its concern id: the Checkov
  // / Trivy rules (`checkov:CKV_AWS_19`) the Prowler crosswalk names for its
  // check, the file and the resource they are read on after the fix — or, for a
  // check no static rule reads, that the plan is the only proof. Recorded by
  // ingest_external_findings; terraform_verify_remediation reads it to say whether
  // each rule fired on that resource before the fix and no longer does. The
  // repo's own spelling of file and address, never agent-supplied.
  externalFixProofs?: Map<string, ExternalFixProof>;
  // what the Cloud report carries of the live-cloud findings the last ingest_external_findings
  // read, beyond the concerns themselves: each concern's scanner uid, resource and Import outcome
  // (by concern id), the findings on resources no Terraform manages (no concern, so no file),
  // and the checks the scanner reported as passing (ids only). The merge of every feed ingested
  // this run (`cloudFeeds`): ingesting a feed again replaces that feed's own rows only.
  cloudFindings?: CloudFeed;
  // each feed this run ingested, by its path, with the concern ids whose fix proofs it recorded:
  // what lets a second ingest add to the first and a repeat replace only its own rows, with the
  // proofs in `externalFixProofs` kept for exactly the concerns the session still holds
  cloudFeeds?: Map<string, CloudFeed & { proofIds: Set<string> }>;
  // the findings gate's concern set: scanned by the engine itself before the
  // agent starts, on the tree the run was invoked on, at the CONFIGURED
  // threshold and scope. read at end-of-run by finalizeSuccessRun for the
  // findings-* outputs, annotations and safety-net SARIF. Deliberately separate
  // from lastScanConcerns, whose threshold/scope the agent chooses per call and
  // whose tree the agent may have edited — a gate must not move with either.
  // undefined when the checkout has no Terraform or the scan failed.
  gateConcerns?: Concern[];
  // the org's approved Cloud policy rules as delivered by run-context (raw,
  // validated by the policy gate), and the gate's verdict over them plus the
  // repo's own Rego — computed by the engine before the agent starts, read at
  // end-of-run for the policy-* outputs. policyGate is undefined when neither
  // source is configured. policyRules is null when the Cloud is configured but
  // did not answer — the rules are unknown, not absent.
  policyRules?: unknown[] | null;
  policyGate?: PolicyGateResult;
  // the findings baseline, resolved with the gate scan (before the agent can
  // touch the tree or git state) and read at end-of-run by emitFindingsOutputs.
  gateBaseline?: { keys: Set<string> | null; note?: string };
  // a reviewed pull request's scan delta against its base, computed with the
  // gate scan. When set, the gate judges only the findings the PR introduced.
  // undefined on every other run, and when the base could not be scanned.
  gateDelta?: GateDelta;
  /** the commit the gate scan's tree was (see judgedCommit.ts); undefined when it was none. The
   *  delta's `headSha` is the event's head, whatever was checked out. */
  gateHeadSha?: string | undefined;
  // the findings-gate verdict as emitted at end of run, for the Cloud report.
  // undefined until the outputs are emitted, and when no gate scan ran.
  gateVerdict?: "pass" | "fail";
  // the active concerns the gate counted as new (against the committed baseline, or
  // all of them without one), as emitted at end of run. Read by the Cloud report of
  // a run on a branch; undefined until the outputs are emitted.
  gateNewConcerns?: Concern[];
  // what the gate scan could not look at (scanCoverage.ts): an enabled scanner
  // that did not run, validate roots it could not parse, roots whose init failed.
  // Empty/undefined = every enabled scanner ran. A gate that would pass with
  // gaps is emitted as "inconclusive", never "pass". `counted` holds the same gaps as a
  // surface that counts findings says them (a public repository's checks and log).
  gateCoverage?: { gaps: string[]; counted?: string[] };
  // the gaps behind a findings-gate emitted as "inconclusive" (never set for a pass or
  // a fail), read by `inconclusiveGateFailure` when `block_on_inconclusive` is on.
  gateInconclusive?: string[];
  // each gate concern's lineage key (see lineage.ts), resolved from the SAME
  // tree as `gateConcerns`: the key names the enclosing resource, and by
  // end-of-run the agent may have moved the lines it would be read at. Plus the
  // baseline's resolved ledger, read alongside, for the reintroduced marker.
  gateLineage?: Map<string, string>;
  gateResolved?: Map<string, string>;
  // SKIP-1 — native scanner-skip directives (#checkov:skip / #tfsec:ignore /
  // #trivy:ignore) that NO concern corresponds to. Set by terraform_scan from
  // auditNativeSkips; read at end-of-run by cloudReport so the org can see them
  // in the dashboard rather than only the agent seeing them in a tool result.
  //
  // These are the suppressions ArkWarden cannot see: the owning scanner drops
  // the finding before it ever reaches our gate, posture or evidence bundle, so
  // an orphan skip is a hole in the audit trail that is invisible everywhere
  // else. undefined until a scan ran; [] means every skip had a live concern.
  orphanNativeSkips?: NativeSkip[];
  // the standards report terraform_standards_report built this run, sent to the
  // Cloud's repository standards page. undefined when the tool did not run.
  standardsReport?: StandardsReport;
  // the plan JSON the workflow supplied, read ONCE per run (see suppliedPlan.ts):
  // the scan, the standards report and the ✗→✓ re-scan all judge this one plan,
  // so a plan-derived finding cannot vanish from the re-scan because the file
  // changed or went missing in between. `plan` is undefined when none was usable.
  suppliedPlan?: { plan: PlanFile | undefined };
  // destructive resources the most recent terraform_plan reported, partitioned
  // into stateful (data-bearing, high-risk) and ephemeral. set by
  // terraform_plan; read by the destroy-block guardrail (mcp/guardrails.ts) at
  // push time so a fix that would delete/replace a datastore is blocked on the
  // plan's evidence rather than the agent's self-report.
  plannedDestroy?: {
    stateful: { address: string; action: string; type: string }[];
    ephemeral: { address: string; action: string; type: string }[];
  };
  // verification signals the confidence label aggregates, each recorded
  // by the tool that produced it: terraform_plan sets blastTier + idempotent
  // (undefined when no plan ran), infracost_diff sets costDirection. read by
  // terraform_verify_remediation's computeConfidence so the PR's confidence is
  // computed from real evidence, not the agent's word.
  lastBlastTier?: "low" | "medium" | "high";
  lastIdempotent?: boolean;
  lastCostDirection?: "increase" | "decrease" | "no-change" | "unknown";
  // the credential-free idle-floor report from terraform_emit_cost. set
  // by that tool; read by the evidence builder so the signed bundle carries the
  // SAME numbers the cost.md artifact shows, computed once.
  lastIdleFloor?: IdleFloorReport | undefined;
  // the drift statement from the most recent detect_plan_drift. set by
  // that tool; read by terraform_emit_evidence so drift — including the
  // `forgotten` blind-spot list and every coverage gap — enters the SIGNED
  // bundle instead of dying as a run verdict. undefined until drift ran.
  lastDrift?: DriftEvidenceStatement | undefined;
  // the compliance artefacts an emit tool wrote this run: absolute path → the
  // git blob id of every version written. Read by the Terraform-only push
  // guardrail, which lets exactly those bytes through (see emittedArtefacts.ts).
  emittedArtefacts?: Record<string, string[]>;
  // absolute path of a SARIF file the agent wrote via terraform_emit_sarif.
  // set by that tool on a successful write. read by finalizeSuccessRun's
  // findings-output step so the end-of-run safety-net emit does NOT clobber an
  // agent-emitted report (which may use a lower threshold / custom path) — it
  // points findings-sarif-path at this file instead of rewriting.
  emittedSarifPath?: string;
  // the most recent terraform_equivalence_check verdict (the keys-free refactor
  // EQUIVALENCE proof). set by that tool; read by the assertRefactorEquivalence
  // push guardrail (mcp/guardrails.ts) so a refactor whose equivalence couldn't
  // be proven — most dangerously, an UNCOVERED `moved {}` block, which would
  // silently destroy/recreate live resources — is hard-blocked at push time on
  // the proof's evidence, never the agent's self-report. undefined until the
  // equivalence check runs, so it only ever gates an actual refactor flow.
  refactorEquivalence?: {
    equivalent: boolean;
    /** why the gate said what it said — `declined` (a violation was established)
     * vs `unverifiable` (the evidence did not settle it). Optional: a session
     * recorded before this existed still reads, and degrades to the plain
     * failed case. */
    verdict?: "proven" | "declined" | "unverifiable";
    // the keys-free sub-results, recorded so terraform_emit_evidence can render
    // the equivalence statement with the proof that backs each claim.
    resource_set_equivalent: boolean;
    arg_names_equivalent: boolean;
    moves_exhaustive: boolean;
    moves_detected: number;
    validate_passed: boolean;
    fmt_clean: boolean;
    uncovered_moves: { from: string; to: string }[];
    reasons: string[];
    /** a real plan of the same tree agreed with the static reading. Optional:
     *  a verdict recorded before the pairing was wired carries none. */
    plan_corroborated?: boolean;
    /** how many relocated argument VALUES were resolved back to their call site
     *  and proven unchanged — the check the name-only comparison structurally
     *  cannot make (see [[verifyParameterSubstitution]]). Optional: a session
     *  recorded before the value check existed carries none, and 0 means no
     *  relocation put a resource behind a module boundary. */
    values_verified?: number;
    /** an `unverifiable` whose SOLE open question is a repetition that moved
     *  between levels over a collection this proof will not evaluate. Read by the
     *  push gate, which lets a pure-move plan of the same tree discharge that one
     *  doubt and nothing else. Session-only, never sent to the Cloud: the wire
     *  verdict stays `equivalence-unverifiable`, because that is what it is. */
    unsettled_only_keyed_relevel?: boolean;
    /** the fingerprint (`proofTreeFingerprint`) of the Terraform tree and lock files
     *  this proof compared. Read through `refactorProofForTree`, which downgrades the
     *  proof to `unverifiable` once the tree on disk no longer hashes to it; a proof
     *  without one is treated as stale. */
    tree_fingerprint?: string | undefined;
  };
  // set by terraform_emit_evidence when it records a b.4 third-party-module
  // adoption shipped WITHOUT a plan (the `proposed — unproven` marker). read by
  // the Cloud report (cloudReport.ts) so the dashboard shows that unmissable
  // marker rather than implying a proof. An actual equivalence proof
  // (refactorEquivalence) always takes precedence over this flag.
  refactorProposedUnproven?: boolean;
  // what the run's own tools found that a person must look at before merge. STICKY for the
  // run: a later clean plan or verify never clears what an earlier one found (the agent edits
  // between calls, and a clean result of a tree it then changed again is no discharge).
  // `plan` is the union of every reason any `terraform_plan` gave; `regressions` the largest
  // count any `terraform_verify_remediation` found; `regressionsUnknown` is set while the
  // latest verify had no baseline to compare against (unknown is not "none"). Read by
  // `requiredPrLabels`, which turns them into the `needs-human` label no matter what the
  // model did.
  // `guards` is every resource whose `prevent_destroy` the run took away or whose
  // `ignore_changes` it changed, recorded by the push gates.
  escalation?: {
    plan?: string[];
    regressions?: number;
    regressionsUnknown?: boolean;
    guards?: string[];
  };
  // true once any scan or findings read recorded a non-empty concern set. Lets the combined
  // Remediate+Refactor gate tell a clean-scan pure refactor (nothing to prove ✗→✓) from a
  // run that had a fix to make; a later re-scan that comes back clean must not reset it.
  scanReportedConcerns?: boolean;
  // true once terraform_scan ITSELF ran over the full workspace (not diff scope) with at least one
  // scanner running. The only thing that lets a combined run skip the ✗→✓ re-scan as a pure
  // refactor: a baseline (`hasBaseline`) can come from a diff-scoped or agent-supplied findings
  // source, which says nothing about the tree as a whole.
  fullScanRan?: boolean;
  // the remediation groups every scan of the run reported, with the concern ids each must
  // clear: the first sighting of a group (by its branch) wins, so a re-scan after the fix
  // cannot shrink what the push gate demands. A batch branch carries the ids of its groups.
  remediationGroups?: { id: string; branch: string; concern_ids: string[] }[];
  // the latest terraform_verify_remediation result, bound to the tree it re-scanned.
  // Read by the push and PR gates (assertRemediationVerified), which refuse a fix whose
  // ✗→✓ re-scan has not passed on the tree being shipped — enforced in code, not by the
  // prompt. Latest wins: each push and PR is judged against the verification of ITS tree.
  remediationVerification?: {
    /** proofTreeFingerprint of the tree the re-scan read; undefined = unreadable (stale) */
    tree_fingerprint?: string | undefined;
    /** requested ids that an earlier scan or findings source of this run actually reported */
    known_ids: string[];
    /** every concern of this run's scans the re-scan saw STILL firing (by its line-independent
     *  key), requested or not: a concern that is still there was not fixed by the change, so a file
     *  that holds it and also changed carries no unverified fix of it. Absent = none known. */
    firing_ids?: string[] | undefined;
    resolved: string[];
    remaining: string[];
    unverifiable: string[];
    /** ingested cloud findings nothing static proves (the plan is their only proof) */
    unproven: string[];
    regressions: string[];
    /** true when a skip the change added may hide a new defect, because the check for it could not run */
    suppressions_unchecked?: boolean | undefined;
  };
  // the latest terraform_validate result, bound to the tree it validated. Read by the push and PR
  // gates (assertChangeValidatedAndProven) for the modes that ship a change no ✗→✓ re-scan covers
  // (UpdateDependencies, ModernizeDeprecated, CostOptimization): "never push a change whose validate
  // didn't pass" is enforced in code, not left to the prompt. Latest wins.
  validation?: {
    /** terraform_validate's own `passed`: fmt, validate per root and tflint clean, every root validated */
    passed: boolean;
    /** proofTreeFingerprint of the tree it ran on; undefined = unreadable (stale) */
    tree_fingerprint?: string | undefined;
  };
  // the agent recorded the REVIEWED-PLAN outcome (b.4 with credentials) via
  // terraform_emit_evidence `reviewed_plan: true` — refused there unless a plan
  // actually ran this session. Read by the refactor proof gate as one of the
  // three legitimate proofs; session-only, never sent to the Cloud (the wire
  // verdict enum is unchanged).
  refactorReviewedPlan?: boolean;
  // the fingerprint (`lastPlanFingerprint`) of the plan that reviewed-plan outcome was recorded for,
  // set by terraform_emit_evidence and cleared when terraform_plan records a newer plan. The push
  // gates honour `refactorReviewedPlan` only while this still equals the last plan's fingerprint and
  // that plan describes the tree being pushed, so one reviewed plan never discharges a later tree.
  refactorReviewedPlanFingerprint?: string | undefined;
  // why the extraction detector ranked each candidate as it did, keyed by module
  // source. captured by module_extraction_candidates; consumed by
  // create_pull_request / update_pull_request_body, which append the adopted
  // candidate's reason to a refactor PR body the agent left without one — the
  // scope's "reason stated in the PR" enforced in code rather than by prompt.
  extractionSelectionReasons?: Record<string, string>;
  // proven-fix memory — the library of proven-fix patterns loaded at run
  // start (local `.arkwarden.fix-library.json` ∪ the org's Cloud library), read by
  // the terraform_fix_memory tool to offer the fixer a proven prior for the
  // finding-types in the current scan. undefined until loaded; [] = none known.
  fixMemoryLibrary?: ProvenFixPattern[];
  // G7 the org's fleet-wide dismissal record, coerced at run start from the Cloud
  // run-context. Read by `terraform_scan` to DOWN-RANK finding types this org has
  // repeatedly waived. Surfacing only — it can never suppress a finding, change a
  // severity or verdict, or touch the signed evidence (see `noiseProfile`).
  // undefined until loaded; an empty map = nothing learned.
  noiseProfile?: NoiseProfile;
  // patterns CAPTURED this run: each is a finding-type that went ✗→✓ via
  // terraform_verify_remediation (only on a clean proof — verified, a real
  // regression baseline, no regressions). read at end-of-run by cloudReport, which
  // reports them to the org library (the fleet store). Accumulated across verify
  // calls; deduped on use. (The committed local `.arkwarden.fix-library.json` is
  // produced out-of-band — it's a READ source here, not written during a run.)
  provenFixCaptures?: ProvenFixPattern[];
  // the org's fleet-wide record of which provider-upgrade transforms
  // have already planned cleanly elsewhere, coerced at run start from the Cloud
  // run-context. Read by terraform_provider_upgrade to annotate a transform with
  // its fleet reuse. Counters only: no repo names, no configuration.
  provenTransformLibrary?: ProvenTransform[];
  // what terraform_provider_upgrade matched this run. Kept so the
  // end-of-run capture can report the transforms the plan actually proved,
  // rather than every transform the pack knows about.
  transformMatches?: TransformMatch[];
  // the detected upgrade, bound at evidence time to the plan that
  // followed it. undefined unless terraform_provider_upgrade ran and a pack
  // applied, so a run that never touched a provider major emits no upgrade block.
  upgradeIntent?: UpgradeIntent;
  // the aggregate plan counts, recorded by terraform_plan. The session
  // already carries blast tier, idempotency and the destroy classification; only
  // the raw add/change/destroy totals were missing, and the upgrade evidence
  // statement needs them to state what the plan actually showed.
  lastPlanTotals?: { to_add: number; to_change: number; to_destroy: number; destructive: number };
  // was the last plan PURELY `moved` state operations (every address preserved,
  // zero add/change/destroy)? Set by terraform_plan beside the totals. Read by
  // the refactor proof gate: a plan may stand in for the equivalence check ONLY
  // when it is a pure move — a plan that changes anything proves the opposite.
  lastPlanPureMove?: boolean;
  // a fingerprint of the tree the last plan SAW, recorded by terraform_plan
  // whether or not the plan could be read back for pairing. Read by the refactor
  // proof gate, which honours a plan-derived discharge (`lastPlanPureMove`, or
  // the `reviewed_plan` marker) only while it still describes the tree being
  // pushed — the agent goes on editing after a plan, and a pure-move plan of an
  // earlier tree says nothing about the one in the PR.
  lastPlanFingerprint?: string;
  // the roots the last plan covered (`planned`) out of every root it tried
  // (`all`), as directories relative to the working directory (`.` for the
  // top). Read by the push-time destroy gate, which derives the
  // removed-resource answer from git for every directory the plan did not cover.
  lastPlanRoots?: { planned: string[]; all: string[] };
  // the last plan was read from a bundle a credentials job handed over, not run here. Such a
  // plan cannot be re-run in this job, so once the tree moves on from the one it described the
  // push-time destroy gate stops treating it as evidence and reads the git diff instead (a plan
  // run here is re-run on the final tree, which is what that gate asks for).
  lastPlanFromBundle?: boolean;
  // the git commit the last plan covered: the bundle's commit for a bundle plan, HEAD for a plan
  // run here on a clean tree, absent for a plan run over uncommitted edits (no commit holds it).
  // The end-of-run draft rule keeps a pull request ready only when its head IS this commit.
  lastPlanCommit?: string;
  // the create/delete pairing the last plan implied, with a fingerprint of the
  // tree that plan SAW. Set by terraform_plan (per root, then concatenated);
  // read by terraform_equivalence_check, which folds it into the verdict only
  // when the fingerprint still matches the tree it is proving — the agent edits
  // between the two tools, and a stale pairing corroborates nothing. Addresses
  // and attribute NAMES only; the plan's values are never stored.
  lastPlanPairs?: { fingerprint: string; pairs: PairAnalysis };
  // the `terraform validate` errors the run-start commit already has, as
  // `file: message` keys. Computed once per base by terraform_equivalence_check,
  // and only when the working tree fails validate — so it can tell an error the
  // change introduced from one it inherited.
  baselineValidateErrors?: { base: string; errors: string[] };
  // was the upgrade ALREADY detected when this plan ran? Set by
  // terraform_plan from whether `upgradeIntent` existed at that moment.
  //
  // Without it, a run that planned for some other reason and only later called
  // terraform_provider_upgrade would emit a `plan-proven` verdict off a plan
  // produced BEFORE the upgrade was even considered — a signed claim that a
  // migration planned cleanly, backed by a plan of the pre-migration config.
  // The ordering is the whole proof, so it is recorded rather than assumed.
  planFollowedUpgradeDetection?: boolean;
}

/**
 * The upgrade statement for this session, or undefined when no provider
 * pack applied.
 *
 * Deliberately computed in ONE place. Two consumers need it — the signed
 * evidence bundle and the fleet report — and if each assembled the plan facts
 * itself they could disagree, which would mean telling an org that a transform
 * planned cleanly while the signed artefact for that same run said otherwise.
 */
export function upgradeStatementOf(session: ScanSession): UpgradeEvidenceStatement | undefined {
  // Only a plan that ran AFTER the upgrade was detected can back it. A plan from
  // earlier in the run describes the pre-migration configuration, so it is
  // discarded here and the statement degrades to `no-plan` — visibly unproven,
  // which is the honest outcome, rather than silently proven by the wrong plan.
  const totals = session.planFollowedUpgradeDetection ? session.lastPlanTotals : undefined;
  return buildUpgradeStatement(
    session.upgradeIntent,
    totals
      ? {
          ...totals,
          stateful_destructive: session.plannedDestroy?.stateful.length ?? 0,
          // A plan whose idempotency was never recorded is treated as unstable
          // rather than stable — the conservative direction for a proof.
          idempotent: session.lastIdempotent ?? false,
        }
      : undefined,
  );
}

/** A fresh, empty terraform session. */
export function createScanSession(): ScanSession {
  return {};
}

/**
 * The single entry point to the terraform session on a `ToolState`. Lazily
 * initializes it, so a partially-constructed `ToolState` (chiefly test fixtures
 * that cast `{}`) still reads and writes safely rather than dereferencing
 * `undefined`. In production `initToolState` seeds it, so this only ever
 * lazy-creates for such fixtures.
 */
export function scanSessionOf(toolState: { scanSession?: ScanSession }): ScanSession {
  toolState.scanSession ??= {};
  return toolState.scanSession;
}

/** Publish a scan's reported concern set, and remember each concern for the
 *  rest of the run (see `concernsById`). */
export function recordScanConcerns(
  session: ScanSession,
  concerns: Concern[],
  incomplete?: string[],
): void {
  session.lastScanConcerns = concerns;
  session.lastScanIncomplete = incomplete;
  if (concerns.length > 0) session.scanReportedConcerns = true;
  recordConcernKeys(session, concerns);
}

/** Remember each concern for the rest of the run, so
 *  terraform_verify_remediation can key an id from ANY concern source — a
 *  findings file or an external report as much as a scan. */
export function recordConcernKeys(session: ScanSession, concerns: Concern[]): void {
  session.concernsById ??= new Map();
  for (const c of concerns) session.concernsById.set(c.id, c);
}

/**
 * true once terraform_scan / read_findings captured a pre-fix baseline this
 * session. terraform_verify_remediation key-maps requested ids against the
 * baseline when this holds, and reports regressions on that basis; otherwise it
 * falls back to raw-id matching and marks regressions as unchecked.
 */
export function hasBaseline(session: ScanSession): boolean {
  return session.baselineConcernKeys !== undefined || session.baselineConcernIds !== undefined;
}

/**
 * Would a passing gate be "Not verified": the scan crashed or left a gap, the org's Cloud policy
 * never arrived, or the policy gate could not judge. What a review says instead of a pass.
 */
export function gateNotVerified(
  session:
    | Pick<ScanSession, "gateInconclusive" | "gateCoverage" | "policyRules" | "policyGate">
    | undefined,
): boolean {
  return Boolean(
    session?.gateInconclusive?.length ||
      session?.gateCoverage?.gaps.length ||
      session?.policyRules === null ||
      session?.policyGate?.verdict === "inconclusive",
  );
}

/**
 * The review's scan delta, but only when the scan covered everything. A scanner
 * missing on BOTH the base and the head still yields a delta (the sides agree),
 * with no findings from that scanner: acting on "the PR no longer introduces
 * this" (closing a finding thread as fixed) would then be judging a scan that
 * never looked. Undefined when coverage has a gap, was not recorded, or the gate
 * is inconclusive.
 */
export function fullyScannedDelta(
  session: Pick<ScanSession, "gateDelta" | "gateCoverage" | "gateInconclusive">,
): GateDelta | undefined {
  if (!session.gateDelta || session.gateInconclusive) return undefined;
  if (!session.gateCoverage || session.gateCoverage.gaps.length > 0) return undefined;
  return session.gateDelta;
}
