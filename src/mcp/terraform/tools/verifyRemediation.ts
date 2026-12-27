import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { remediationBaseOf } from "#app/mcp/terraform/concernResult";
import { externalProofs } from "#app/mcp/terraform/externalProof";
import { captureProvenFix } from "#app/mcp/terraform/fixMemory";
import { restoreSilencedFindings } from "#app/mcp/terraform/fixSuppressions";
import { initUpgradeFor } from "#app/mcp/terraform/initUpgrade";
import { hasBaseline, scanSessionOf } from "#app/mcp/terraform/scanSession";
import { suppliedPlanFor } from "#app/mcp/terraform/suppliedPlanSession";
import {
  proofTreeFingerprint,
  settledFingerprint,
  unfingerprintable,
} from "#app/mcp/terraform/treeFingerprint";
import { fileReader, resolvedAtSite, siteOf, skipFileReader } from "#app/mcp/terraform/verifySites";
import {
  type Concern,
  computeConfidence,
  computeRegressions,
  computeRemediationVerdict,
  concernKeyOf,
  declaredAddresses,
  dedupe,
  type ExternalFixProof,
  initArtefacts,
  initFailures,
  partitionByKey,
  type RunScannersOptions,
  regressionIdsByKey,
  removeNewInitArtefacts,
  resolveModuleCredentialEnv,
  resolveToolSelection,
  runScanners,
  untrustedTreeReason,
  unverifiableSources,
} from "#app/scan/index";
import { log } from "#app/utils/cli";

const TerraformVerifyRemediationParams = type({
  concern_ids: type.string
    .array()
    .describe(
      "the `concern_ids` of the group being remediated (from the original terraform_scan). the tool re-runs the scanners and reports which are now resolved vs still present.",
    ),
  "download_external_modules?": type("boolean").describe(
    "default false. Set true when verifying a refactor that ADOPTED a third-party module, so the re-scan looks INSIDE the adopted module — otherwise findings hidden in the module would vanish and falsely read as resolved (finding-laundering). Must match the resolution used for the baseline scan.",
  ),
});

/** The Checkov rule ids (`CKV_AWS_19`) the proofs of these ingested findings read, once each. */
function checkovRulesOf(
  concernIds: readonly string[],
  proofs: ReadonlyMap<string, ExternalFixProof> | undefined,
): string[] {
  const rules = new Set<string>();
  for (const id of concernIds) {
    const proof = proofs?.get(id);
    if (proof?.kind !== "plan_and_static_rule") continue;
    for (const rule of proof.rules) {
      if (rule.startsWith("checkov:")) rules.add(rule.slice("checkov:".length));
    }
  }
  return [...rules];
}

/** the tree's fingerprint, or a value that equals nothing when it cannot be taken */
function treeFingerprintOrUnreadable(cwd: string): string {
  try {
    return proofTreeFingerprint(cwd);
  } catch {
    return unfingerprintable("unreadable-tree");
  }
}

/**
 * The concerns of the run's scans the re-scan saw STILL firing, each PROVEN present where it was
 * reported. The line-independent key (scanner, rule, file) is never enough: two concerns of one rule
 * in one file share it, so with one fixed and one not the key is present and would read both as
 * firing, hiding the fix. A concern counts only if the rule still fires on the resource it was
 * reported on. With no resource recorded for it, a line says nothing safe once two concerns share its
 * key (a fix moves lines, so one lands on the other's old one): then none of them is proven present.
 * A concern alone in its key is proven only on the very line it was reported on. Two concerns that
 * share one (key, resource) cannot be told apart: one remaining hit would read both as firing, hiding
 * a fix of the other, so neither is proven present. Anything else is not proven present, which only
 * ever makes the push gate stricter.
 */
function stillFiringIds(params: {
  reported: ReadonlyMap<string, Concern>;
  current: readonly { key: string; site: string | null; line: number | null | undefined }[];
  siteById: ReadonlyMap<string, string | null> | undefined;
}): string[] {
  const perKey = new Map<string, number>();
  const perKeySite = new Map<string, number>();
  for (const c of params.reported.values()) {
    const key = concernKeyOf(c);
    perKey.set(key, (perKey.get(key) ?? 0) + 1);
    const site = params.siteById?.get(c.id) ?? null;
    if (site !== null)
      perKeySite.set(`${key}\u0000${site}`, (perKeySite.get(`${key}\u0000${site}`) ?? 0) + 1);
  }
  const out: string[] = [];
  for (const c of params.reported.values()) {
    const key = concernKeyOf(c);
    const site = params.siteById?.get(c.id) ?? null;
    const sameKey = params.current.filter((cur) => cur.key === key);
    const firing =
      site !== null
        ? perKeySite.get(`${key}\u0000${site}`) === 1 && sameKey.some((cur) => cur.site === site)
        : perKey.get(key) === 1 &&
          sameKey.some((cur) => cur.line != null && cur.line === c.location.line);
    if (firing) out.push(c.id);
  }
  return out;
}

export interface VerifyScanners {
  runScanners: typeof runScanners;
}

const realScanners: VerifyScanners = { runScanners };

export async function runVerifyRemediation(
  ctx: LocalToolContext,
  { concern_ids, download_external_modules }: typeof TerraformVerifyRemediationParams.infer,
  scanners: VerifyScanners = realScanners,
) {
  const cwd = ctx.payload.cwd ?? process.cwd();
  const session = scanSessionOf(ctx.toolState);
  // re-scan with the SAME selection + module-fetch credential the
  // scan used, so a licence-gated tool is consistently off across baseline +
  // verification and the ✗→✓ partition stays apples-to-apples. Carry the
  // external-module resolution through too so the re-scan can't launder
  // findings hidden inside an adopted module.
  // the tree as it stands before the re-scan reads it: the result is recorded only if the tree
  // still hashes to this once the re-scan is done, so an edit made while it ran cannot ride in
  const treeBefore = treeFingerprintOrUnreadable(cwd);
  const artefactsBefore = initArtefacts(cwd);
  const scanOptions: RunScannersOptions = {
    selection: resolveToolSelection(ctx.payload),
    terraformEnv: resolveModuleCredentialEnv(ctx.payload, {
      sshKeyDir: ctx.tmpdir,
    }),
    downloadExternalModules: download_external_modules,
    upgradeInit: initUpgradeFor(ctx),
    toolsNetwork: ctx.payload.toolsNetwork,
    // the SAME threshold everywhere a scan happens. A verifier running on a
    // different one would report a finding resolved because the knob moved.
    repeatedLiteralThreshold: ctx.payload.repeatedLiteralThreshold,
    identifierStyle: ctx.payload.identifierStyle,
    naming: ctx.payload.naming,
    // the SAME plan the scan judged (read once per run): a plan-derived finding can neither
    // vanish from the re-scan for want of the plan nor be judged against another
    plan: suppliedPlanFor(ctx),
    // and the same variable files, which decide what trivy and checkov see
    varFiles: ctx.payload.varFiles,
    // an ingested cloud finding is cleared only if no skip silenced its rules: checkov says so
    // in a run of its own, for the rules those findings' proofs read
    checkovSkipRules: checkovRulesOf(concern_ids, session.externalFixProofs),
  };
  const rescan = await scanners.runScanners(cwd, scanOptions);
  const read = fileReader(cwd);
  // a skip comment or scanner config the fix added leaves the finding out of the re-scan without
  // fixing it: put every finding silenced since the first scan back before anything is judged
  const { outcomes, silenced, unchecked, compared } = await restoreSilencedFindings({
    cwd,
    outcomes: rescan,
    options: scanOptions,
    tmpdir: ctx.tmpdir,
    scan: scanners.runScanners,
    session,
    requested: concern_ids,
    targetBranch: remediationBaseOf(ctx),
    read,
  });
  const currentConcerns = dedupe(outcomes.flatMap((o) => o.concerns));
  const currentIds = currentConcerns.map((c) => c.id);
  // line-INDEPENDENT keys: verify on (source|rule|file), not the line-pinned
  // id, so a fix that shifts lines (almost every fix) can't make an unfixed
  // concern look resolved nor a pre-existing one look like a regression.
  const currentKeys = new Set(currentConcerns.map((c) => concernKeyOf(c)));

  // Map each requested id → its key via EVERY scan this run, not only the
  // latest: an agent that re-scans after its edit still verifies the ids it
  // took from the first scan, and those are line-pinned. Ids no scan this run
  // reported (verify called without one — e.g. a bare findings.json) fall back
  // to exact-id matching.
  const reported = new Map([
    ...(session.concernsById ?? []),
    ...(session.lastScanConcerns ?? []).map((c) => [c.id, c] as const),
  ]);
  const keyById = new Map([...reported].map(([id, c]) => [id, concernKeyOf(c)] as const));
  const keyed: { id: string; key: string }[] = [];
  const unkeyed: string[] = [];
  for (const id of concern_ids) {
    const key = keyById.get(id);
    if (key !== undefined) keyed.push({ id, key });
    else unkeyed.push(id);
  }
  const byKey = partitionByKey(keyed, currentKeys);
  // a rule still firing in the file may have been fixed on THIS finding's
  // resource; count it only under the conditions verifySites spells out
  const remainingKeyed = keyed.filter((k) => byKey.remaining.includes(k.id));
  const atSite = new Set(
    resolvedAtSite({
      requested: remainingKeyed.map((k) => ({
        ...k,
        site: session.siteById?.get(k.id) ?? null,
        file: reported.get(k.id)?.location.file,
      })),
      current: currentConcerns.map((c) => ({
        key: concernKeyOf(c),
        site: siteOf(c, read),
        line: c.location.line,
      })),
      firstSites: session.firstSitesByKey ?? new Map(),
      declared: (file) => new Set(declaredAddresses(read(file) ?? "")),
    }),
  );
  const keyedVerdict = {
    resolved: [...byKey.resolved, ...byKey.remaining.filter((id) => atSite.has(id))],
    remaining: byKey.remaining.filter((id) => !atSite.has(id)),
  };
  const fallbackVerdict = computeRemediationVerdict(unkeyed, new Set(currentIds));
  // "Gone from the re-scan" only means fixed when the scanner that reported it
  // actually looked. A scanner that timed out, failed its output check or is not
  // installed, a validate that could not parse a root, or a root whose init
  // failed all leave the finding absent for want of looking. Those are
  // unverifiable: neither resolved nor verified, and never a proven fix.
  const blind = unverifiableSources(outcomes, initFailures(cwd));
  // the re-scan's init output is read; left in the checkout it blocks the push, and the
  // fingerprint recorded below must be of the tree as it will be pushed
  removeNewInitArtefacts(cwd, artefactsBefore, "terraform_verify_remediation");
  const unverifiable: { concern_id: string; source: string; reason: string }[] = [];
  const resolved: string[] = [];
  for (const id of [...keyedVerdict.resolved, ...fallbackVerdict.resolved]) {
    const source = reported.get(id)?.source;
    const reason = source === undefined ? undefined : blind.get(source);
    if (source !== undefined && reason !== undefined) {
      unverifiable.push({ concern_id: id, source, reason });
    } else {
      resolved.push(id);
    }
  }
  const remaining = [...keyedVerdict.remaining, ...fallbackVerdict.remaining];
  // An ingested cloud finding is never in a re-scan, so on its own it would read as
  // resolved the moment it was asked about. Its proof is the static rules the
  // crosswalk names: they must have fired on ITS resource before the fix and not
  // fire there now, with no skip comment standing in for the fix. A fix with no
  // such rule, or whose rules never fired there, is not proven: it leaves
  // `resolved`, and the plan is all that is said for it.
  const proof = externalProofs({
    concernIds: concern_ids,
    proofs: session.externalFixProofs,
    current: currentConcerns,
    blind,
    baselineKeys: session.baselineConcernKeys ? new Set(session.baselineConcernKeys) : null,
    firstSites: session.firstSitesByKey ?? new Map(),
    skips: new Map(outcomes.flatMap((o) => (o.skips ? [[o.source, o.skips] as const] : []))),
    read,
    readSkipFile: skipFileReader(cwd),
  });
  const unproven: { concern_id: string; reason: string }[] = [];
  const leaveResolved = (id: string): boolean => {
    const at = resolved.indexOf(id);
    if (at === -1) return false;
    resolved.splice(at, 1);
    return true;
  };
  for (const p of proof.planOnly) {
    if (leaveResolved(p.concern_id)) unproven.push(p);
  }
  for (const p of proof.static) {
    if (p.verdict === "cleared") continue;
    if (!leaveResolved(p.concern_id)) continue;
    if (p.verdict === "still_firing" || p.verdict === "suppressed") {
      // a rule still firing on the resource, or silenced by a skip comment, is
      // the finding still open
      remaining.push(p.concern_id);
    } else if (p.verdict === "unverifiable") {
      unverifiable.push({
        concern_id: p.concern_id,
        source: p.rules.find((r) => r.status === "unverifiable")?.rule.split(":")[0] ?? "checkov",
        reason: "the scanner that reads its static rule did not run",
      });
    } else {
      unproven.push({
        concern_id: p.concern_id,
        reason: p.rules.some((r) => r.status === "not_placed")
          ? "its static rule is quiet, but the resource is no longer declared in the file or the rule now fires on a resource it did not before, so that shows nothing about this one; the plan is the only proof"
          : p.rules.some((r) => r.status === "skip_unreadable")
            ? "its static rule is quiet, but a scanner skip file or report that could say a skip silenced it could not be read; the plan is the only proof"
            : "no static rule fired on this resource before the fix (or no scan came first), so none can show it cleared; the plan is the only proof",
      });
    }
  }
  const verified = remaining.length === 0 && unverifiable.length === 0 && unproven.length === 0;

  // concerns the fix INTRODUCED, on the SAME line-independent key basis
  // (a pre-existing concern that merely shifted lines is NOT a regression).
  // Prefer baseline keys; fall back to the legacy raw-id diff only when keys
  // weren't captured (no scan this run) — then report as unknown if neither is.
  const baselineKeys = session.baselineConcernKeys;
  const baselineIds = session.baselineConcernIds;
  const regressions = baselineKeys
    ? regressionIdsByKey(
        currentConcerns.map((c) => ({ id: c.id, key: concernKeyOf(c) })),
        new Set(baselineKeys),
      )
    : baselineIds
      ? computeRegressions(baselineIds, currentIds)
      : [];
  const hasPreFixScan = hasBaseline(session);
  // a scanner whose suppressions could not be checked may hide a new defect
  const regressionsKnown = hasPreFixScan && unchecked.length === 0 && compared;
  // sticky (largest count wins); no baseline means unknown, which needs a person as much as a regression
  session.escalation = {
    ...session.escalation,
    regressions: Math.max(session.escalation?.regressions ?? 0, regressions.length),
    regressionsUnknown: !regressionsKnown,
  };

  // proven-fix memory: on a CLEAN proof (every requested id resolved AND no
  // regressions introduced), capture the finding-TYPE of each resolved concern as
  // a reusable pattern. Only a clean ✗→✓ earns a pattern — a partial or
  // regressing fix is not a proven transformation. `regressionsKnown` is required
  // too: without a captured baseline the regression check is vacuous (regressions
  // is [] because nothing was compared, not because none exist), so an off-script
  // tool order (e.g. assess→verify) can't cache a fix whose regressions were never
  // checked. Gated on the opt-in flag; the captured patterns are reported to the
  // org library at end-of-run. This never changes verify's own result — it's a
  // side-effect of a proof, not part of it.
  //
  // Never from a run on an untrusted tree (a fork's pull request, a comment from
  // a non-collaborator): its snippet and remediation text would enter the org-wide
  // library and be served to every repository's later runs.
  if (
    ctx.payload.fixMemory &&
    !untrustedTreeReason() &&
    verified &&
    regressionsKnown &&
    regressions.length === 0 &&
    resolved.length > 0
  ) {
    const resolvedSet = new Set(resolved);
    // from every scan: after a re-scan the resolved ids are the FIRST scan's
    const captures = [...reported.values()]
      .filter((c) => resolvedSet.has(c.id))
      .map(captureProvenFix);
    if (captures.length > 0) {
      session.provenFixCaptures = [...(session.provenFixCaptures ?? []), ...captures];
    }
  }

  // the push and PR gates read this: a fix ships only on a ✗→✓ re-scan of the tree it ships
  const treeFingerprint = settledFingerprint(treeBefore, treeFingerprintOrUnreadable(cwd));
  session.remediationVerification = {
    tree_fingerprint: treeFingerprint,
    known_ids: concern_ids.filter((id) => reported.has(id)),
    firing_ids: stillFiringIds({
      reported,
      // the re-scan's own findings only: one the change silenced is not "untouched by it"
      current: dedupe(rescan.flatMap((o) => o.concerns)).map((c) => ({
        key: concernKeyOf(c),
        site: siteOf(c, read),
        line: c.location.line,
      })),
      siteById: session.siteById,
    }),
    resolved: [...resolved],
    remaining: [...remaining],
    unverifiable: unverifiable.map((u) => u.concern_id),
    unproven: unproven.map((u) => u.concern_id),
    regressions: [...regressions],
    suppressions_unchecked: hasPreFixScan && !regressionsKnown,
  };

  // deterministic confidence from the evidence on hand.
  const confidence = computeConfidence({
    verified,
    regressionCount: regressions.length,
    idempotent: session.lastIdempotent,
    blastTier: session.lastBlastTier,
    costDirection: session.lastCostDirection,
  });

  const ran = outcomes.filter((o) => o.ran).map((o) => o.source);
  log.info(
    `» terraform_verify_remediation: ${resolved.length}/${concern_ids.length} resolved` +
      ` (${remaining.length} still present` +
      (unverifiable.length ? `, ${unverifiable.length} unverifiable (scanner did not look)` : "") +
      (unproven.length ? `, ${unproven.length} unproven (plan only)` : "") +
      (regressionsKnown ? `, ${regressions.length} regression(s)` : "") +
      (silenced.length ? `, ${silenced.length} silenced, not fixed` : "") +
      `) — confidence: ${confidence.level} — from [${ran.join(", ")}]`,
  );
  return toolOk({
    verified,
    resolved_count: resolved.length,
    remaining_count: remaining.length,
    resolved,
    remaining,
    // absent from the re-scan, but the scanner behind it did not run (or could
    // not validate a root): not proven fixed, and `verified` is false
    unverifiable_count: unverifiable.length,
    unverifiable,
    // an ingested cloud finding nothing static proves fixed: not in `resolved`,
    // and `verified` is false. The plan is the proof, and the PR says so
    unproven_count: unproven.length,
    unproven,
    // findings a skip comment or scanner config added since the first scan hides: still open
    ...(silenced.length
      ? {
          silenced: silenced.map((c) => ({
            concern_id: c.id,
            rule_id: c.rule_id,
            file: c.location.file,
            line: c.location.line,
          })),
          silenced_note:
            "a skip comment or scanner config this change added hides these findings; that is not a fix. Remove it and fix the resource, or report the finding as not fixed.",
        }
      : {}),
    // regression guard
    has_regressions: regressions.length > 0,
    regressions,
    ...(regressionsKnown
      ? {}
      : {
          regressions_note: hasPreFixScan
            ? `whether the change silenced a new finding could not be checked${unchecked.length ? ` for ${unchecked.join(", ")}` : ""}: regressions may be missing`
            : "no pre-fix baseline captured (run terraform_scan first) — regressions not checked",
        }),
    // confidence label
    confidence: confidence.level,
    confidence_reasons: confidence.reasons,
    scanners_ran: ran,
    // the static half of an ingested cloud finding's proof, when it has one
    ...(proof.static.length ? { static_proof: proof.static } : {}),
  });
}

export function TerraformVerifyRemediationTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_verify_remediation",
    description:
      "Deterministic ✗→✓ proof for a remediation. Re-runs the scanners and partitions the given " +
      "`concern_ids` into `resolved` (gone from the re-scan) and `remaining` (still present), with a " +
      "`verified` flag that is true ONLY when every id is gone. An id whose scanner did not run on the " +
      "re-scan (or whose terraform root could not be validated) is listed in `unverifiable`, never " +
      "`resolved`, and `verified` is false. A finding the change silenced (a scanner skip comment or a " +
      "scanner config edit) is not fixed: it stays `remaining` and is listed in `silenced`, so never " +
      "add one to clear a finding. A cloud finding from `ingest_external_findings` is " +
      "`resolved` only when a static rule fired on ITS resource before the fix and does not now " +
      "(`static_proof`); one a skip comment silences is `remaining`, and one nothing static proves " +
      "(or whose check no static rule reads) is in `unproven`, never `resolved`, with `verified` " +
      "false. Also reports `regressions` — NEW concern " +
      "ids the fix introduced that were not in the pre-fix scan: when `has_regressions` is true the " +
      "fix traded one defect for another — rework it (the push is refused while it stands). Finally returns a deterministic " +
      "`confidence` (high/medium/low) computed from the verification evidence (verified + no " +
      "regressions + plan idempotency + blast radius + cost direction) — render it as a PR label/badge. " +
      "Call this after committing the fix and BEFORE pushing: push_branch and create_pull_request refuse " +
      "a fix whose re-scan has not come back clean (no `remaining`, no `unverifiable`, no `regressions`) on " +
      "the exact tree being shipped, so edit again and you must re-run it. Build the PR's Validation section " +
      "from its result — do NOT eyeball a scan or self-report resolution. A concern may be listed as ✓ resolved only if it " +
      "appears in `resolved`.",
    parameters: TerraformVerifyRemediationParams,
    execute: execute(async (input) => runVerifyRemediation(ctx, input)),
  });
}
