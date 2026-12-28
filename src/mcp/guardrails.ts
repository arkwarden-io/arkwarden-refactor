/**
 * Terraform-write guardrails — hard, code-level limits that back the prompt rules
 * of the modes that write Terraform and open PRs. The gates live in sibling
 * modules, one per group; this file re-exports their public names so every
 * caller keeps importing from `#app/mcp/guardrails`.
 *
 *  - `guardrails/paths`: the guarded-mode list, the write allow-list, the
 *    protected-path and vendored-module gates, and the run-start baseline;
 *  - `guardrails/secretScan`: the inlined-secret scan of the pushed diff;
 *  - `guardrails/terraformGates`: the Terraform-semantic gates (dialect, major
 *    bump, stateful destroy, rename, refactor proof);
 *  - `guardrails/prCaps`: the per-run and cross-run PR caps and the duplicate-PR
 *    check.
 */

export type { GuardrailContext } from "#app/mcp/guardrails/paths";
export {
  assertNoVendoredModuleEdits,
  COST_OPTIMIZATION_MODE,
  changedFilesSinceRunStart,
  DEFAULT_ALLOWED_PATHS,
  DOCS_ALLOWED_PATHS,
  enforceCiPathBaseline,
  enforceProtectedPaths,
  enforceRemediationPaths,
  GUARDED_MODE_NAMES,
  isGuardedModeName,
  REFACTOR_MODE,
  REFRESH_REMEDIATION_MODE,
  REMEDIATE_AND_REFACTOR_MODE,
  REMEDIATE_MODE,
  resolveAllowedPaths,
  resolveProtectedPaths,
  runMode,
  runStartSha,
  TERRATEST_ALLOWED_PATHS,
  UPDATE_DEPENDENCIES_MODE,
  VENDORED_MODULE_PATHS,
  withChangedFilesMemo,
} from "#app/mcp/guardrails/paths";
export {
  assertHeadPushedThisRun,
  assertNotAlreadyProposed,
  assertUnderOpenPrCaps,
  assertUnderPrCap,
  isBranchPerChangeMode,
  isEngineBranch,
  recordRemediationPrOpened,
} from "#app/mcp/guardrails/prCaps";
export {
  draftUnplannedPullRequests,
  enforceRequiredPrLabels,
  reapplyRequiredPrLabels,
} from "#app/mcp/guardrails/requiredLabels";
export {
  assertNoSecretsInDiff,
  parseGitleaksReport,
  scanDiffForSecrets,
} from "#app/mcp/guardrails/secretScan";
export {
  assertChangeValidatedAndProven,
  assertNoBlockedDestroy,
  assertNoForeignDialectIntroduced,
  assertNoFormattingChurn,
  assertNoUncoveredRename,
  assertNoUnreviewedMajorBump,
  assertRefactorEquivalence,
  assertRefactorProofExists,
  assertRemediationVerified,
  assertThirdPartyAdoptionOptIn,
  isFormattingOnlyChange,
  noteWeakenedLifecycleGuards,
  planDeferred,
  readMovedRegistryModules,
} from "#app/mcp/guardrails/terraformGates";
export { assertNoLoosenedUpperBound } from "#app/mcp/guardrails/versionCapGate";
