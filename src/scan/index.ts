// biome-ignore-all assist/source/organizeImports: the exports stay grouped by the subpath each is meant for
/**
 * The public API of the scanner code: what the rest of the Action may use from it.
 *
 * The scanner code is the set `pnpm check:scan-boundary --list` prints (the gate
 * scan, the scanners and their sandbox, the native rules, the baseline and delta,
 * the suppression review, tree trust, the findings and SARIF, `arkwarden assess`).
 * It imports nothing from agent code, and every other file under `src/`, tests
 * included, reaches it only through this module. The exceptions are listed in
 * `scripts/scan-boundary.json`: the domain-free helpers under `shared`, the
 * generic sandbox under `sandbox`, and the agent tests under `allowedAgentMocks`
 * that mock a scanner module itself. `pnpm check:scan-boundary` fails on an import
 * that goes around this module.
 *
 * Re-exports only: nothing is defined here. A symbol joins the list when agent code
 * needs it. The groups follow the subpaths the scanner is to publish them under
 * (types, gate, sarif, baseline, remediation); what fits none of them is in the
 * last group, by what it is.
 */

// types: the finding model both halves share (a concern, its severity, its key).
export type { IdentifierStyle } from "#app/mcp/terraform/identifierStyle";
export {
  bareRuleOf,
  buildConcern,
  type Concern,
  type ConcernGroup,
  canonicalTrivyRule,
  concernId,
  concernKeyOf,
  cvssScoreForSeverity,
  dedupe,
  type EquivalenceVerdict,
  isReviewedTerraformFile,
  isTerraformFile,
  PRIORITY_BANDS,
  type PriorityBand,
  type ScannerOutcome,
  type ScannerSkips,
  SEVERITIES,
  SEVERITY_RANK,
  SEVERITY_SCHEMA,
  type Severity,
  skipped,
  sortConcerns,
} from "#app/mcp/terraform/types";

// gate: running the scan.
// The scan and its scanners.
export {
  type GateScanContext,
  type GateScanResult,
  runGateScan,
  type ScanScanners,
  scanGate,
} from "#app/mcp/terraform/gateScan";
export { classifyByPath } from "#app/mcp/terraform/iacLanguages";
export {
  type LocalScanOptions,
  localScanPayload,
  type ScanContext,
  type ScanPayload,
} from "#app/mcp/terraform/scanContext";
export { PLAN_NAMES_UNPLACED_CHECK, unverifiableSources } from "#app/mcp/terraform/scanCoverage";
export { clearScannerCache, runScannersCached, treeHash } from "#app/mcp/terraform/scannerCache";
export { parseScannerJson } from "#app/mcp/terraform/scannerJson";
export {
  changedTerraformFiles,
  checkArgumentsAgainstSchema,
  collectProviderRequirements,
  collectResourceArguments,
  initFailedRoots,
  initFailures,
  type LocatedResource,
  type ProviderRequirement,
  parseRequiredProviders,
  resetTerraformInitCache,
  runScanners,
  scanFmt,
  scanTflint,
  scanValidate,
} from "#app/mcp/terraform/scanners";
export {
  auditNativeSkips,
  collectNativeSkips,
  loadSuppressionPolicy,
  loadSuppressionPolicyForRun,
  type NativeSkip,
  parseInlineSuppressions,
  parseNativeSuppressions,
  resourceAddressAt,
  type Suppression,
} from "#app/mcp/terraform/suppressions";
export { CANONICAL_CLASSES, dedupeCrossScanner } from "#app/mcp/terraform/taxonomy";
// The native rules.
export {
  _clearModuleDiscoveryCache,
  checkVersionCurrency,
  DEFAULT_REGISTRY_BASE_URL,
  discoverModulesV1Base,
  fetchRegistryJson,
  isRecord,
  type LookupStatus,
  type ModuleLookupStatus,
  type PrivateRegistryAuth,
  PUBLIC_REGISTRY_HOST,
  splitModuleAddress,
} from "#app/mcp/terraform/currency";
export { findActionTriggers } from "#app/mcp/terraform/governance";
export { scanInterfaceHygiene } from "#app/mcp/terraform/moduleInterfaceRules";
export {
  hasConvention,
  type NamingPolicy,
  parseNamingPolicy,
} from "#app/mcp/terraform/namingPolicy";
export { PROVIDER_SCHEMA_GAP } from "#app/mcp/terraform/nativeRuleScanners";
export {
  AUTO_MERGED_PROVIDER_UPDATES,
  CI_INIT_UPGRADE,
  COMMITTED_STATE_FILE,
  IDENTIFIER_STYLE,
  MISSING_PROVIDER_LOCK_FILE,
  NAME_INVALID,
  NAME_OFF_CONVENTION,
  NATIVE_RULES,
  NATIVE_SOURCE,
  type NativeBand,
  type NativeRule,
  nativeRuleOf,
  OPT_IN_RULES,
  PROVIDER_VERSION_RANGE,
  SCHEMA_BACKED_RULES,
} from "#app/mcp/terraform/nativeRules";
export { scanNative } from "#app/mcp/terraform/nativeScan";
export {
  findNormalizationCandidates,
  scanNormalizationRules,
} from "#app/mcp/terraform/normalization";
export {
  DEFAULT_MIN_RELEASE_AGE_DAYS,
  DEFAULT_RELEASE_POLICY,
  type ReleasePolicy,
} from "#app/mcp/terraform/releaseHold";
export { scanVersionRequirements } from "#app/mcp/terraform/versionRequirements";
// Findings and plans that come from outside the scan.
export {
  type CloudRef,
  type ExternalFinding,
  ExternalFindingsFile,
  indexTfModuleCalls,
  indexTfResources,
  MAX_EXTERNAL_FINDINGS,
  mapExternalFindings,
  ruleToken,
  type TfResourceEntry,
  type UnmanagedFinding,
} from "#app/mcp/terraform/cspm";
export {
  type IacInventory,
  type InventoryRejectCode,
  parseIacInventory,
} from "#app/mcp/terraform/iacInventory";
export {
  type AggregatedPlan,
  aggregatePlans,
  type BlastRadius,
  classifyDestructive,
  comparePlanStability,
  computeBlastRadius,
  type DestroyClassification,
  isNoOpPlan,
  isPureMovePlan,
  movedAddresses,
  type PlanFile,
  type PlanResourceChange,
  type PlanSummary,
  parseTerraformPlanFile,
  parseTerraformPlanJson,
  type RootPlan,
  STATEFUL_RESOURCE_TYPES,
  summaryFromPlanFile,
} from "#app/mcp/terraform/plan";
export {
  buildDriftStatement,
  classifyForgotten,
  type DriftEvidenceStatement,
  detectDrift,
  driftToConcerns,
  filterProviderNoise,
  isSupportedPlanFormat,
  PlanDocument,
  summarizeActionInvocations,
} from "#app/mcp/terraform/planDrift";
export { REDACTED, redactPlanJson } from "#app/mcp/terraform/planRedact";
export {
  isProwlerOcsf,
  isUnterminatedJsonArray,
  MAX_PASS_RECORDS,
  type ProwlerParseResult,
  type ProwlerPass,
  parseProwlerOcsf,
} from "#app/mcp/terraform/prowlerOcsf";
export {
  findWorkflowPlanJson,
  PLAN_JSON_NAMES,
  readSuppliedPlan,
} from "#app/mcp/terraform/suppliedPlan";
// Trust in the tree and the toolchain, and the base ref the gate compares with.
export {
  checkOutDetached,
  relativeToPrefix,
  scanPrefix,
  scanPrefixOrNull,
  toPosixRepoPath,
} from "#app/mcp/terraform/gitScope";
export { initArtefacts, removeNewInitArtefacts } from "#app/mcp/terraform/initArtefacts";
export { resolveBaseRef, resolveRoots } from "#app/mcp/terraform/paths";
export {
  assertToolchainIntegrity,
  probedToolVersions,
  resetToolVersionCache,
} from "#app/mcp/terraform/toolchainIntegrity";
export {
  applyLocalTreeTrust,
  markTreeUntrusted,
  notRunReason,
  resetTreeTrust,
  untrustedEventReason,
  untrustedTreeReason,
} from "#app/mcp/terraform/treeTrust";
export {
  applyBaseRefConfigPolicy,
  checkedOutRefIsDefaultBranch,
  unreadableGateConfigReason,
} from "#app/utils/config/baseRefConfig";
export {
  BaseRefUnavailableError,
  readFileAtBaseRef,
  readTreeAtBaseRef,
  resolveBaseCommitRef,
  showAtRef,
} from "#app/utils/config/baseRefRead";
export {
  type GateBase,
  gateBase,
  recordCheckedOutPrBase,
  resetCheckedOutPrBase,
} from "#app/utils/config/gateBaseRef";
export {
  isOutsiderSteerableEvent,
  markRunStartedByOutsider,
  needsPermissionLookup,
  type TriggerText,
  triggererBelowWriteReason,
} from "#app/utils/config/triggerTrust";
// The scan's configuration.
export {
  ARKWARDEN_CONFIG_FILENAMES,
  ARKWARDEN_CONFIG_KEYS,
  type ArkwardenConfigKey,
  type ArkwardenFileValues,
  loadArkwardenConfig,
  parseArkwardenConfig,
  readConfigFile,
} from "#app/utils/config/arkwardenConfig";
export { parseBooleanInput, parseEnumInput, parseGlobList } from "#app/utils/config/inputParsers";
export { normalizeExtends, resolvePresets } from "#app/utils/config/presets";
export { parseSeverityThreshold, resolveScanConfig } from "#app/utils/config/scanConfig";
export {
  parseToolSelection,
  resolveToolSelection,
  type ToolSelectionFlags,
} from "#app/utils/config/toolSelection";

// sarif: the findings file, the SARIF report and the rule documentation links.
export { computeConfidence, docUrlsForGroup, ruleDocUrl } from "#app/mcp/terraform/decisions";
export { buildSarifReport, parseFindingsFile } from "#app/mcp/terraform/findings";

// baseline: the baseline, the delta against the base and the lineage of a finding.
export {
  BASELINE_FILENAME,
  evaluateGate,
  loadBaseline,
  loadBaselineFile,
  loadBaselineForRun,
  loadResolvedLedger,
  nextBaseline,
  parseBaseline,
} from "#app/mcp/terraform/baseline";
export {
  findReintroduced,
  lineageKeyOf,
  lineageResolver,
  repoFileReader,
} from "#app/mcp/terraform/lineage";
export { annotateConcerns, inChangedFiles } from "#app/mcp/terraform/reportedConcerns";
export {
  computeScanDelta,
  type DeltaFinding,
  declaredAddresses,
  findingKey,
  type GateDelta,
  type UndeclaredRename,
  undeclaredRenames,
} from "#app/mcp/terraform/scanDelta";

// remediation: whether a change fixed what it set out to, and the fix plan's grouping.
export {
  annotateGroups,
  type CostDirection,
  classifyRefusal,
  clusterByLocation,
  groupConcerns,
  groupConcernsByRule,
  type PreventiveControl,
  planBatches,
  preventiveControlFor,
} from "#app/mcp/terraform/decisions";
export {
  type DialectMarker,
  findDialectMarkers,
  foreignDialectIntroductions,
} from "#app/mcp/terraform/dialect";
export type { ExternalFixProof } from "#app/mcp/terraform/findingFix";
export { scanForProof } from "#app/mcp/terraform/gateScan";
export {
  computeRegressions,
  computeRemediationVerdict,
  partitionByKey,
  regressionIdsByKey,
} from "#app/mcp/terraform/scanners";
export {
  buildVerificationSummary,
  type ConcernVerificationStatus,
  concernVerificationStatus,
  VERIFICATION_STATUS_LABEL,
  type VerificationStatus,
  type VerificationSummary,
} from "#app/mcp/terraform/verification";
export {
  type ConstraintChange,
  describeAfter,
  guardVersionConstraints,
  spansMajors,
} from "#app/mcp/terraform/versionGuard";

// Fits none of the subpaths above. Agent code uses these today; each needs a home
// before the scanner leaves (published from it, or kept on the agent side).
// The scanners' processes and their sandbox: subprocesses, the scanners' network
// namespace and egress, tool isolation, the data dir and module credentials.
export {
  egressEnvFor,
  parseToolsNetwork,
  SCANNER_EGRESS_ALLOWLIST,
  type ToolsNetworkDirective,
} from "#app/mcp/terraform/scannerEgress";
export {
  type EgressIsolation,
  egressIsolationOf,
  probeUnder,
  resetScannerNetns,
  scannerSpawn,
} from "#app/mcp/terraform/scannerNetns";
export {
  type RunResult,
  readGitBlobs,
  readGitFilesAtRef,
  resetTerraformCliCache,
  run,
  runAsync,
  runTfAsync,
  SUBPROCESS_TIMEOUT_MS,
} from "#app/mcp/terraform/subprocess";
export { configureTerraformSandbox } from "#app/mcp/terraform/tfSandbox";
export { prepareToolIsolation } from "#app/mcp/terraform/toolIsolation";
export {
  markAgentMayWriteTree,
  runTreeToolSandboxed,
  runTreeToolSandboxedSync,
  treeToolRefusal,
  treeToolRoute,
} from "#app/mcp/terraform/treeTools";
export { workspaceToolBinary } from "#app/mcp/workspaceTool";
export { bootstrapArkwardenDataDir } from "#app/utils/setup/fencedScratch";
export { MODULE_FETCH_CRED_SUBDIR } from "#app/utils/setup/moduleFetch";
export { registryHosts, resolveModuleCredentialEnv } from "#app/utils/setup/registryAuth";
// Reading a Terraform tree: HCL, modules, roots, addresses, the provider schema.
export {
  CATALOGUE_NAME,
  classifyModuleSource,
  classifyRef,
  collectModuleGraph,
  collectModuleInterface,
  dependencyOrderedModuleDirs,
  isExactVersion,
  isInHouseModule,
  isModuleDir,
  type ModuleBlock,
  type ModuleCatalogueEntry,
  type ModuleInterface,
  type ModuleSourceKind,
  moduleDirExists,
  ORG_SOURCE_PREFIX,
  parseModuleBlocks,
  parseModuleCatalogue,
  parseModuleInterface,
  parseModuleInterfaceSites,
  parseOrgSources,
  type RefKind,
  readTextCapped,
  readTextWithinCwd,
  refPins,
  splitModuleSource,
  tokenizeCatalogue,
  WALK_SKIP_DIRS,
  walkFilesBySuffix,
  walkFilesBySuffixDetailed,
  walkTfFiles,
  warnUnexpandableOrgSources,
} from "#app/mcp/modules";
export {
  _clearProviderSchemaCache,
  loadProvidersSchema,
  unknownArgsForResource,
} from "#app/mcp/providerSchema";
export {
  classifyRootDirs,
  detectEnvironmentTwins,
  discoverTerraformRoots,
  groupFilesByDir,
} from "#app/mcp/roots";
export {
  BLOCK_LABEL,
  blockAddress,
  type HclBlock,
  isStringLiteral,
  lineOf,
  MODULE_HEADER,
  maskNonCode,
  matchBraceBody,
  parseBlocks,
  RESOURCE_HEADER,
  skipNonCode,
  stringEnd,
  stripTrailingComment,
  topLevelAssignments,
  topLevelEntries,
  unquoteLabel,
} from "#app/mcp/terraform/hcl";
export { localSourceFrom } from "#app/mcp/terraform/localModules";
export { count, verb } from "#app/mcp/terraform/prose";
export {
  addressKey,
  instanceKeysOf,
  isModuleAddress,
  moduleHops,
  normaliseAddress,
  qualify,
  stripIndices,
  stripModuleHops,
} from "#app/mcp/terraform/refactor/addresses";
export {
  describeTruncation,
  readTfTree,
  type SourceFile,
  type TreeTruncation,
} from "#app/mcp/terraform/tree";
// Whether third-party text (fetched modules, read files) reached the run.
export {
  noteModulesFetched,
  noteReadThirdPartyText,
  thirdPartyTextReason,
} from "#app/mcp/thirdPartyText";
// `arkwarden assess` and the compliance crosswalk.
export { runAssessCli } from "#app/commands/assess";
export {
  type AssessmentLanguages,
  type AssessmentScorecard,
  buildAssessment,
  countedScorecard,
  renderAssessmentMarkdown,
  runAssessmentPipeline,
} from "#app/mcp/assess";
export {
  buildCrosswalkReport,
  type ConcernForCrosswalk,
  CROSSWALK_DIGEST,
  type CrosswalkReport,
  ENGINE_CROSSWALK_VERSION,
  emittableControlIds,
  hubControlsForThemes,
  packControlsForConcern,
  packControlsForThemes,
  requiredControlViolations,
  THEME_TO_NIST,
} from "#app/mcp/crosswalk";
export { cyberEssentialsScore } from "#app/mcp/cyberEssentials";
// The CI host layer (GitHub, GitLab, Azure DevOps) and the pull request event.
export { AzureDevOpsClient } from "#app/host/azureDevOps/client";
export { azureDevOpsCiContext } from "#app/host/azureDevOps/context";
export { AzureDevOpsLog } from "#app/host/azureDevOps/log";
export { guardStdio, type StdioGuard } from "#app/host/azureDevOps/stdio";
export { detectHost } from "#app/host/detect";
export type { Env } from "#app/host/env";
export { GitLabClient } from "#app/host/gitlab/client";
export { gitlabCiContext } from "#app/host/gitlab/context";
export { tokenOf } from "#app/host/gitlab/gateReport";
export { GitLabLog, OUTPUTS_FILE } from "#app/host/gitlab/log";
export {
  countsOnlyNote,
  FINDING_DETAILS,
  type FindingDetails,
  type FindingDisclosure,
  findingDisclosure,
  parseVisibility,
  type RepositoryVisibility,
  showsFindingDetails,
} from "#app/host/visibility";
export { resolveRepositoryVisibility } from "#app/host/github/visibility";
export { guardGitLabStdio } from "#app/host/gitlab/stdio";
export { appendMarkers, readMarkers } from "#app/host/markers";
export {
  AnchorNotInDiffError,
  type CiLog,
  type GitHostClient,
  type GitHostWriter,
  type HostCapabilities,
  type HostChangedFile,
  type HostChangeStatus,
  type HostCreatedPullRequest,
  type HostPullRequest,
  type HostRepository,
  type HostThread,
  type NewPullRequest,
  type NewStatus,
  type NewThread,
  type PullRequestUpdate,
  StaleStatusError,
} from "#app/host/types";
export {
  type PullRequestRunContext,
  readPullRequestEvent,
} from "#app/utils/github/pullRequestEvent";
// The federation variable names the sandbox's host binding hides from a command.
export {
  FEDERATION_ENV_NAMES,
  FEDERATION_ORGANIZATION_ID_ENV,
  FEDERATION_RULE_ID_ENV,
  FEDERATION_TOKEN_FILE_ENV,
} from "#app/utils/federationEnvNames";
