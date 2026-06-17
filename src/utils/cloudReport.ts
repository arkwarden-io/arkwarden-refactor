import * as core from "@actions/core";
import { mapConcernToControls } from "#app/mcp/crosswalk";
import { ruleDocUrl } from "#app/mcp/terraform/decisions";
import { riskScore } from "#app/mcp/terraform/risk";
import { type Concern, concernKeyOf, type Severity } from "#app/mcp/terraform/types";
import type { ToolState } from "#app/toolState";
import { apiFetch } from "#app/utils/apiFetch";
import { isBackendConfigured } from "#app/utils/apiUrl";
import { log } from "#app/utils/cli";

// The OIDC audience the tokenless path requests; must match the Cloud's
// `expectedOidcAudience()` (terramend-ui src/features/github/app-auth.ts) and the
// engine's existing managed-mode OIDC audience.
export const CLOUD_OIDC_AUDIENCE = "terramend-api";

/**
 * Resolve the credential to authenticate the Cloud report with, in order of
 * preference:
 *   1. An explicit `tmnd_` org token (the `api_token` input).
 *   2. A GitHub Actions OIDC token — the tokenless GitHub App path. Requires
 *      `permissions: id-token: write`; the App installation is the consent gate
 *      Cloud checks. Returns undefined when neither is available (pure OSS run).
 */
export async function resolveCloudCredential(
  apiToken: string | undefined,
): Promise<string | undefined> {
  if (apiToken) return apiToken;
  try {
    const oidc = await core.getIDToken(CLOUD_OIDC_AUDIENCE);
    return oidc || undefined;
  } catch {
    // No `id-token: write` permission, or not running in GitHub Actions — the
    // run stays pure OSS and reports nothing.
    return undefined;
  }
}

/**
 * §3.3 ingest seam — POST a finished run's findings/posture to Terramend Cloud
 * so the dashboard reflects this repo. This is the explicit ORG-TOKEN path: the
 * caller passes the `tmnd_` token (the `api_token` input); the tokenless GitHub
 * App path reports differently and standalone OSS runs don't report at all.
 *
 * The wire shape matches terramend-ui `reportSchema`
 * (src/features/api/schemas.ts) — kept in sync by hand across the action ⇄ cloud
 * JSON boundary (the two codebases can't share types).
 */

export type CloudPosture = "clean" | "advisory" | "action-required";

// The Cloud `run_mode` enum. The engine's mode NAME is title-cased ("Remediate"),
// so it must be lowered to the enum value or the server's run insert rejects it.
const RUN_MODES = new Set(["remediate", "assess", "generate", "review"]);

/** Posture from the open concern set — any critical/high ⇒ action-required. */
export function derivePosture(concerns: Concern[]): CloudPosture {
  const open = concerns.filter((c) => !c.suppression);
  if (open.length === 0) return "clean";
  return open.some((c) => c.severity === "critical" || c.severity === "high")
    ? "action-required"
    : "advisory";
}

/** Map the engine mode name to the Cloud run_mode enum; undefined for an
 *  unknown/custom mode so the server applies its own default. */
function normalizeMode(mode: string | undefined): string | undefined {
  if (!mode) return undefined;
  const m = mode.toLowerCase();
  return RUN_MODES.has(m) ? m : undefined;
}

const CE_FRAMEWORK = "Cyber Essentials";

// Points deducted from a perfect 100 per OPEN Cyber-Essentials concern, by
// severity. Tuned so a handful of mediums stays in the 80s while a single
// critical reads unambiguously as "action required" (the dashboard's red band).
const CE_SEVERITY_PENALTY: Record<Severity, number> = {
  critical: 25,
  high: 12,
  medium: 5,
  low: 2,
  info: 0,
};

/** The Cyber Essentials control labels a concern touches (via the indicative
 *  crosswalk), or `[]` when it maps to none — what the finding-detail "Maps to
 *  Cyber Essentials" panel renders. */
function cyberEssentialsControls(concern: Concern): string[] {
  return mapConcernToControls(concern)
    .controls.filter((c) => c.framework === CE_FRAMEWORK)
    .map((c) => c.control);
}

/**
 * The repo's Cyber Essentials posture as a deterministic 0–100 score — what the
 * dashboard's "CE SCORE" shows. Honest by construction: only OPEN (non-suppressed)
 * concerns that map to a Cyber Essentials control deduct from a perfect 100, so a
 * suppressed/accepted finding or one that doesn't touch a CE control never moves
 * the score, and a clean repo scores 100. Pure.
 */
export function cyberEssentialsScore(concerns: Concern[]): number {
  let penalty = 0;
  for (const c of concerns) {
    if (c.suppression) continue;
    if (cyberEssentialsControls(c).length === 0) continue;
    penalty += CE_SEVERITY_PENALTY[c.severity];
  }
  return Math.max(0, Math.round(100 - penalty));
}

/** Build the `/report` request body from the finished run's tool state. Exported
 *  for tests; pure (reads only `toolState` + GitHub env). */
export function buildReportBody(toolState: ToolState) {
  const concerns = toolState.lastScanConcerns ?? [];
  const findings = concerns.slice(0, 2000).map((c) => ({
    concern_id: c.id,
    concern_key: concernKeyOf(c),
    source: c.source,
    rule_id: c.rule_id,
    severity: c.severity,
    category: c.category,
    evidence: c.evidence,
    file: c.location.file,
    line: c.location.line ?? undefined,
    remediation_hint: c.remediation_hint ?? undefined,
    // The offending source line(s) the scanner flagged + the rule's canonical
    // docs page — so the finding detail shows the exact code and a working
    // "Open rule docs" link instead of placeholders.
    code_snippet: c.code_snippet ?? undefined,
    doc_url: ruleDocUrl(c) ?? undefined,
    // Indicative Cyber Essentials controls this concern touches — lights up the
    // finding-detail "Maps to Cyber Essentials" panel (empty array = no mapping).
    compliance: cyberEssentialsControls(c),
    // 2b-viii: the composite risk score (CVSS anchor + exposure + fix-with-proof
    // boost) so the Cloud dashboard can surface the "top N that matter".
    risk_score: riskScore(c),
    ...(c.suppression
      ? {
          suppressed: true as const,
          suppression_reason: c.suppression.reason,
          suppression_source: c.suppression.source,
          suppression_expires: c.suppression.expires ?? undefined,
        }
      : {}),
  }));

  const runNumber = Number(process.env.GITHUB_RUN_NUMBER);
  return {
    commit_sha: process.env.GITHUB_SHA || undefined,
    posture: derivePosture(concerns),
    // Cyber Essentials posture (0–100) — what the dashboard's "CE SCORE" shows.
    ce_score: cyberEssentialsScore(concerns),
    prs_open: toolState.remediationPrsOpened,
    findings,
    run: {
      run_number: Number.isInteger(runNumber) ? runNumber : undefined,
      // The CI run's native id — the same value patchWorkflowRunFields PATCHes
      // /workflow-run/{id} with, so Cloud can attach the late usage/cost telemetry
      // to the run row this report creates.
      external_run_id: process.env.GITHUB_RUN_ID || undefined,
      mode: normalizeMode(toolState.selectedMode),
      trigger: process.env.GITHUB_EVENT_NAME || undefined,
      status: "success" as const,
    },
  };
}

/**
 * Best-effort report of this run to Terramend Cloud. No-ops (silently) when:
 *   - `API_URL` unset — standalone BYOK; don't POST into the marketing host.
 *   - no scan ran (`lastScanConcerns` undefined) — nothing to report.
 *   - no credential — neither an `api_token` nor a mintable GitHub Actions OIDC
 *     token (no `id-token: write`); the run stays pure OSS.
 * A network/Cloud failure is logged at debug and swallowed — reporting must
 * never flip an already-successful run outcome.
 */
export async function reportToCloud(input: {
  toolState: ToolState;
  repo: { owner: string; name: string };
  apiToken: string | undefined;
}): Promise<void> {
  if (!isBackendConfigured()) return;
  if (!input.toolState.lastScanConcerns) {
    log.debug("cloud report skipped: no scan concerns recorded this run");
    return;
  }

  // Prefer the explicit org token; otherwise fall back to a tokenless OIDC token.
  const credential = await resolveCloudCredential(input.apiToken);
  if (!credential) {
    log.debug("cloud report skipped: no credential (api_token absent + OIDC unavailable)");
    return;
  }

  try {
    // Inside the try: a throw here (e.g. malformed concern) must surface as a
    // visible warning, not unwind into finalizeSuccessRun's catch and vanish.
    const body = buildReportBody(input.toolState);
    const response = await apiFetch({
      path: `/api/repo/${input.repo.owner}/${input.repo.name}/report`,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${credential}`,
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      // Promoted debug → warning with the response body: a dropped report is the
      // dashboard silently going stale, which is worth a CI line to diagnose.
      const detail = await response.text().catch(() => "(no body)");
      log.warning(`cloud report rejected (${response.status}): ${detail}`);
      return;
    }
    log.info(`» reported ${body.findings.length} finding(s) to Terramend Cloud`);
  } catch (error) {
    log.warning(`cloud report failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
