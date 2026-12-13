/**
 * The public API of the scanner code: what the rest of the Action may use from it.
 *
 * The scanner code is the set `pnpm check:scan-boundary --list` prints (the gate
 * scan, the scanners and their sandbox, the native rules, the baseline and delta,
 * the suppression review, tree trust, the findings and SARIF, `arkwarden assess`).
 * It imports nothing from agent code. The files listed under `consumers` in
 * `scripts/scan-boundary.json` reach it only through this module (the domain-free
 * helpers under `shared` excepted), and the check fails on an import that goes
 * around it.
 *
 * Re-exports only: nothing is defined here. A symbol joins the list when a consumer
 * needs it.
 */

export { runAssessmentPipeline } from "#app/mcp/assess";
export {
  ENGINE_CROSSWALK_VERSION,
  packControlsForConcern,
  requiredControlViolations,
} from "#app/mcp/crosswalk";
export { cyberEssentialsScore } from "#app/mcp/cyberEssentials";
export { writeHarnessFile } from "#app/mcp/sandboxSeal";
export { shellNetworkSummary } from "#app/mcp/shellNetwork";
export { evaluateGate, loadResolvedLedger } from "#app/mcp/terraform/baseline";
export { computeConfidence, docUrlsForGroup, ruleDocUrl } from "#app/mcp/terraform/decisions";
export type { ExternalFixProof } from "#app/mcp/terraform/findingFix";
export { buildSarifReport, parseFindingsFile } from "#app/mcp/terraform/findings";
export {
  type GateScanContext,
  type GateScanResult,
  type ScanScanners,
  scanGate,
} from "#app/mcp/terraform/gateScan";
export { checkOutDetached } from "#app/mcp/terraform/gitScope";
export { initArtefacts, removeNewInitArtefacts } from "#app/mcp/terraform/initArtefacts";
export { lineageKeyOf, lineageResolver, repoFileReader } from "#app/mcp/terraform/lineage";
export { unverifiableSources } from "#app/mcp/terraform/scanCoverage";
export { declaredAddresses } from "#app/mcp/terraform/scanDelta";
export {
  computeRegressions,
  computeRemediationVerdict,
  initFailedRoots,
  initFailures,
  partitionByKey,
  regressionIdsByKey,
  runScanners,
  scanFmt,
  scanValidate,
} from "#app/mcp/terraform/scanners";
export { untrustedTreeReason } from "#app/mcp/terraform/treeTrust";
export {
  type Concern,
  concernKeyOf,
  dedupe,
  type EquivalenceVerdict,
  SEVERITY_RANK,
  SEVERITY_SCHEMA,
  type Severity,
} from "#app/mcp/terraform/types";
export { concernVerificationStatus } from "#app/mcp/terraform/verification";
export { UNTRUSTED_DATA_NOTICE } from "#app/mcp/untrustedContent";
export { resolveToolSelection } from "#app/utils/config/toolSelection";
export type { PullRequestRunContext } from "#app/utils/github/pullRequestEvent";
export { resolveModuleCredentialEnv } from "#app/utils/setup/registryAuth";
