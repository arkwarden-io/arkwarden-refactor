/**
 * The native pack's execution registry: every rule in `NATIVE_RULES`, mapped to
 * the scanner responsible for producing it.
 *
 * This file is the counterpart to [[nativeRules]]. That one declares what a rule
 * IS and what its finding may claim; this one declares what RUNS. Keeping them
 * as two lists over one set of ids is deliberate — a rule's metadata is read by
 * the verdict logic, the crosswalk and the report, none of which should have to
 * import a scanner to ask what band a rule is in.
 *
 * THE INVARIANT, and it is enforced rather than described: the union of every
 * scanner's `rules` equals the set of ids in `NATIVE_RULES`, exactly, with no id
 * claimed twice. `nativeRuleScanners.test.ts` asserts it, so a rule added to
 * either list without the other fails the build instead of silently never
 * running (or running and being unattributable).
 *
 * A scanner may own more than one rule. The three interface-hygiene rules come
 * from one parse of a directory and the two normalisation rules from one pass
 * over a file; splitting them to make the table prettier would mean doing that
 * work two and three times.
 *
 * WHAT THIS FILE IS NOT. It holds no rule logic. Each entry adapts an existing
 * detector to the common shape and nothing else, so the reasoning for a rule
 * stays in the module that owns it, next to the tests that pin it down.
 */

import { scanAutoMergedProviderUpdates, scanCiInitUpgrade } from "#app/mcp/terraform/ciSupplyChain";
import { scanCloudNames } from "#app/mcp/terraform/cloudNames";
import { scanDialect } from "#app/mcp/terraform/dialect";
import { scanGovernanceFile } from "#app/mcp/terraform/governance";
import { scanHardcodedSecrets } from "#app/mcp/terraform/hardcodedSecrets";
import { scanIdentifierStyle } from "#app/mcp/terraform/identifierStyle";
import { scanInterfaceHygiene } from "#app/mcp/terraform/moduleInterfaceRules";
import { scanUnpinnedModules } from "#app/mcp/terraform/moduleVersionConstraints";
import {
  AUTO_MERGED_PROVIDER_UPDATES,
  CI_INIT_UPGRADE,
  COMMITTED_STATE_FILE,
  CROSS_DIALECT_SYNTAX,
  DEPRECATED_S3_BUCKET_ARGUMENT,
  DEPRECATED_STATE_LOCKING,
  DYNAMIC_DESTROY_PROTECTION,
  HARDCODED_SECRET_ARGUMENT,
  IDENTIFIER_STYLE,
  IMPERATIVE_ACTION_TRIGGER,
  LEGACY_BLOCK_ASSIGNMENT,
  LEGACY_INTERPOLATION,
  LOCK_FILE_CHANGED_AFTER_BREACH,
  LOCK_FILE_POST_BREACH_RELEASE,
  MISSING_PROVIDER_LOCK_FILE,
  MISSING_REQUIRED_PROVIDERS,
  MISSING_REQUIRED_VERSION,
  NAME_INVALID,
  NAME_OFF_CONVENTION,
  NATIVE_SOURCE,
  PROVIDER_VERSION_RANGE,
  REPEATED_LITERAL,
  SECRET_PERSISTED_TO_STATE,
  SHADOWED_CONFIGURATION_FILE,
  SINGLE_PLATFORM_LOCK_FILE,
  SUPERSEDED_RESOURCE_TYPE,
  UNDOCUMENTED_OUTPUT,
  UNDOCUMENTED_VARIABLE,
  UNPINNED_MODULE_VERSION,
  UNPINNED_PROVIDER_VERSION,
  UNPINNED_REQUIRED_VERSION,
  UNTYPED_VARIABLE,
} from "#app/mcp/terraform/nativeRules";
import { scanNormalizationRules } from "#app/mcp/terraform/normalization";
import { scanPlanCloudNames } from "#app/mcp/terraform/planCloudNames";
import { scanProviderLockFiles } from "#app/mcp/terraform/providerLockFiles";
import { scanProviderVersionRanges } from "#app/mcp/terraform/providerVersionRange";
import { scanRepeatedLiterals } from "#app/mcp/terraform/repeatedLiteral";
import type { NativeRuleScanner } from "#app/mcp/terraform/ruleContext";
import { scanS3SplitFiles } from "#app/mcp/terraform/s3Split";
import { scanCommittedStateFiles } from "#app/mcp/terraform/stateFiles";
import {
  deprecatedStateLockingToConcerns,
  findDeprecatedStateLocking,
} from "#app/mcp/terraform/stateLocking";
import { scanSupersededResources } from "#app/mcp/terraform/supersededResources";
import { lastCommitDate } from "#app/mcp/terraform/supplyChainInputs";
import { scanVersionRequirements } from "#app/mcp/terraform/versionRequirements";
import { scanWriteOnlyFiles } from "#app/mcp/terraform/writeOnly";

/**
 * The gap the two schema-backed rules report when the installed provider schema
 * is unavailable — no `terraform init`, or no terraform at all, which is the
 * ordinary case on a plain CI runner.
 *
 * Both rules go blind for the same single reason and report it under this one
 * id, so a consumer can map the gap onto `SCHEMA_BACKED_RULES` rather than
 * guessing from prose. Exported because [[standardsReport]] matches on it to
 * decide which rules are `inconclusive` rather than `conforming`.
 */
export const PROVIDER_SCHEMA_GAP = `${NATIVE_SOURCE}:provider-schema`;

/** the gap reported when the workspace walk was bounded before it finished. */
export const WORKSPACE_TRUNCATED_GAP = `${NATIVE_SOURCE}:workspace-truncated`;

/**
 * The gap reported when a file was found but was too large to hold.
 *
 * Distinct from the truncated-workspace gap because the two say different things
 * to whoever reads the report: truncation means an UNKNOWN amount of the estate
 * was never reached, while this names the exact files that were skipped. A reader
 * can go and look at these; nobody can go and look at "the rest".
 */
export const WORKSPACE_OVERSIZE_GAP = `${NATIVE_SOURCE}:file-too-large`;

export const NATIVE_RULE_SCANNERS: readonly NativeRuleScanner[] = [
  {
    name: "governance",
    rules: [IMPERATIVE_ACTION_TRIGGER, DYNAMIC_DESTROY_PROTECTION],
    scan: (ctx) => ({
      concerns: ctx.files.flatMap((f) => scanGovernanceFile(f.hcl, f.path).concerns),
    }),
  },
  {
    name: "state-locking",
    rules: [DEPRECATED_STATE_LOCKING],
    scan: (ctx) => ({
      concerns: ctx.files.flatMap((f) =>
        deprecatedStateLockingToConcerns(findDeprecatedStateLocking(f.hcl), f.path),
      ),
    }),
  },
  {
    name: "dialect",
    rules: [CROSS_DIALECT_SYNTAX, SHADOWED_CONFIGURATION_FILE],
    // The only rule that needs the `.tofu` half: shadowing is a fact about a
    // PAIR of files, so it cannot be derived one dialect at a time.
    scan: (ctx) => ({ concerns: scanDialect([...ctx.files, ...ctx.tofuFiles]) }),
  },
  {
    name: "committed-state",
    rules: [COMMITTED_STATE_FILE],
    // Uses `ctx.cwd` without touching the provider schema, which the RuleContext
    // note warns about — the exception is deliberate and narrow. The question
    // ("does the REPOSITORY track a state file") is not answerable from the `.tf`
    // tree at all: a state file is not Terraform source, so it is not in
    // `ctx.files`, and "is it on disk" is the wrong question (a local `apply`
    // leaves one legitimately). One `git ls-files` call asks exactly the right
    // one. See [[stateFiles]].
    scan: (ctx) => scanCommittedStateFiles(ctx.cwd),
  },
  {
    name: "hardcoded-secrets",
    rules: [HARDCODED_SECRET_ARGUMENT],
    // Per file: the argument's name and its literal are both on the line itself.
    // The only rule that reads `.tfvars`: an input file holds values, not config.
    scan: (ctx) => ({ concerns: scanHardcodedSecrets(ctx.files, ctx.tfvarsFiles) }),
  },
  {
    name: "write-only",
    rules: [SECRET_PERSISTED_TO_STATE],
    scan: (ctx) => {
      const r = scanWriteOnlyFiles(ctx.cwd, ctx.files);
      return {
        concerns: r.concerns,
        ...(r.coverageGap ? { gaps: [{ check: PROVIDER_SCHEMA_GAP, reason: r.coverageGap }] } : {}),
      };
    },
  },
  {
    name: "s3-split",
    rules: [DEPRECATED_S3_BUCKET_ARGUMENT],
    scan: (ctx) => {
      const r = scanS3SplitFiles(ctx.cwd, ctx.files);
      return {
        concerns: r.concerns,
        ...(r.coverageGap ? { gaps: [{ check: PROVIDER_SCHEMA_GAP, reason: r.coverageGap }] } : {}),
      };
    },
  },
  {
    name: "superseded-resources",
    rules: [SUPERSEDED_RESOURCE_TYPE],
    // A static ecosystem-level list (unlike the schema-backed S3 split), so it
    // needs no provider schema and can never report a coverage gap.
    scan: (ctx) => ({ concerns: scanSupersededResources(ctx.files) }),
  },
  {
    name: "version-requirements",
    rules: [
      MISSING_REQUIRED_VERSION,
      MISSING_REQUIRED_PROVIDERS,
      UNPINNED_PROVIDER_VERSION,
      UNPINNED_REQUIRED_VERSION,
    ],
    // Whole-tree: "is this a root" and "is the constraint declared anywhere in
    // this directory" are both properties of a DIRECTORY, and declaring
    // required_version in versions.tf and the provider in main.tf is the common
    // layout — a per-file scan would report the second as missing the first.
    scan: (ctx) => ({ concerns: scanVersionRequirements(ctx.files) }),
  },
  {
    name: "module-version-constraints",
    rules: [UNPINNED_MODULE_VERSION],
    // Whole-tree: one loose pin on a module called from four roots is one thing
    // to fix, and a per-file scan would report it four times.
    scan: (ctx) => ({ concerns: scanUnpinnedModules(ctx.files) }),
  },
  {
    name: "normalization",
    rules: [LEGACY_INTERPOLATION, LEGACY_BLOCK_ASSIGNMENT],
    // Per SITE, and only sites `terraform fmt` does not reach — the exact-line
    // granularity and the fmt filter are both G17 decisions; see the module
    // note in [[normalization]].
    scan: (ctx) => ({ concerns: scanNormalizationRules(ctx.files) }),
  },
  {
    name: "interface-hygiene",
    rules: [UNTYPED_VARIABLE, UNDOCUMENTED_VARIABLE, UNDOCUMENTED_OUTPUT],
    // Whole-tree, because both "is this directory a module" and "how many of its
    // variables are undocumented" are properties of a DIRECTORY.
    scan: (ctx) => ({ concerns: scanInterfaceHygiene(ctx.files) }),
  },
  {
    name: "repeated-literal",
    rules: [REPEATED_LITERAL],
    // Scoped per DIRECTORY, because that is the scope a `local` has. The
    // threshold is a parameter: where the line sits is house style rather than
    // a fact about Terraform.
    scan: (ctx) => ({
      concerns: scanRepeatedLiterals(ctx.files, ctx.repeatedLiteralThreshold),
    }),
  },
  {
    name: "identifier-style",
    rules: [IDENTIFIER_STYLE],
    // Per DIRECTORY: a suggested label must not collide with an address the
    // directory already uses. Off unless the repository opted in.
    scan: (ctx) => ({ concerns: scanIdentifierStyle(ctx.files, ctx.identifierStyle) }),
  },
  {
    name: "cloud-names",
    rules: [NAME_INVALID, NAME_OFF_CONVENTION],
    // Literal names from the source; a name a variable builds from the supplied plan, if any.
    scan: (ctx) => {
      const planned = scanPlanCloudNames(ctx.files, ctx.naming, ctx.plan);
      return {
        concerns: [...scanCloudNames(ctx.files, ctx.naming), ...planned.concerns],
        ...(planned.gaps.length > 0 ? { gaps: planned.gaps } : {}),
      };
    },
  },
  {
    name: "provider-version-range",
    rules: [PROVIDER_VERSION_RANGE],
    // Roots only, and only for a provider the root's own lock file does not record: with a
    // committed lock file a range is the ecosystem norm. See [[providerVersionRange]].
    scan: (ctx) => ({
      concerns: scanProviderVersionRanges({
        files: ctx.files,
        lockFiles: ctx.supplyChain.lockFiles,
        lockWalkTruncated: ctx.supplyChain.lockWalkTruncated,
      }),
    }),
  },
  {
    name: "provider-lock-files",
    rules: [
      MISSING_PROVIDER_LOCK_FILE,
      SINGLE_PLATFORM_LOCK_FILE,
      LOCK_FILE_POST_BREACH_RELEASE,
      LOCK_FILE_CHANGED_AFTER_BREACH,
    ],
    // One parse of each lock file serves all four. The only git call is the lock file's last
    // commit date, made for a lock file with entries nothing else can date.
    scan: (ctx) =>
      scanProviderLockFiles({
        files: ctx.files,
        lockFiles: ctx.supplyChain.lockFiles,
        lockWalkTruncated: ctx.supplyChain.lockWalkTruncated,
        commitDateOf: (path) => lastCommitDate(ctx.cwd, path),
      }),
  },
  {
    name: "ci-init-upgrade",
    rules: [CI_INIT_UPGRADE],
    // a pipeline file the reader skipped, or text a cap cut, is a coverage gap, never a clean pass
    scan: (ctx) => scanCiInitUpgrade(ctx.supplyChain.ci, ctx.supplyChain),
  },
  {
    name: "auto-merged-provider-updates",
    rules: [AUTO_MERGED_PROVIDER_UPDATES],
    scan: (ctx) =>
      scanAutoMergedProviderUpdates({
        updater: ctx.supplyChain.updater,
        ci: ctx.supplyChain.ci,
        ciTruncated: ctx.supplyChain.ciTruncated,
        ciSkipped: ctx.supplyChain.ciSkipped,
      }),
  },
];
