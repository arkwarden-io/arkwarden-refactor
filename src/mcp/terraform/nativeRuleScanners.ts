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

import { scanDialect } from "#app/mcp/terraform/dialect";
import { scanGovernanceFile } from "#app/mcp/terraform/governance";
import { scanInterfaceHygiene } from "#app/mcp/terraform/moduleInterfaceRules";
import {
  CROSS_DIALECT_SYNTAX,
  DEPRECATED_S3_BUCKET_ARGUMENT,
  DEPRECATED_STATE_LOCKING,
  DYNAMIC_DESTROY_PROTECTION,
  IMPERATIVE_ACTION_TRIGGER,
  LEGACY_BLOCK_ASSIGNMENT,
  LEGACY_INTERPOLATION,
  MISSING_REQUIRED_PROVIDERS,
  MISSING_REQUIRED_VERSION,
  NATIVE_SOURCE,
  REPEATED_LITERAL,
  SECRET_PERSISTED_TO_STATE,
  SHADOWED_CONFIGURATION_FILE,
  UNDOCUMENTED_OUTPUT,
  UNDOCUMENTED_VARIABLE,
  UNPINNED_PROVIDER_VERSION,
  UNTYPED_VARIABLE,
} from "#app/mcp/terraform/nativeRules";
import { scanNormalizationRules } from "#app/mcp/terraform/normalization";
import { scanRepeatedLiterals } from "#app/mcp/terraform/repeatedLiteral";
import type { NativeRuleScanner } from "#app/mcp/terraform/ruleContext";
import { scanS3SplitFiles } from "#app/mcp/terraform/s3Split";
import {
  deprecatedStateLockingToConcerns,
  findDeprecatedStateLocking,
} from "#app/mcp/terraform/stateLocking";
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
    name: "version-requirements",
    rules: [MISSING_REQUIRED_VERSION, MISSING_REQUIRED_PROVIDERS, UNPINNED_PROVIDER_VERSION],
    // Whole-tree: "is this a root" and "is the constraint declared anywhere in
    // this directory" are both properties of a DIRECTORY, and declaring
    // required_version in versions.tf and the provider in main.tf is the common
    // layout — a per-file scan would report the second as missing the first.
    scan: (ctx) => ({ concerns: scanVersionRequirements(ctx.files) }),
  },
  {
    name: "normalization",
    rules: [LEGACY_INTERPOLATION, LEGACY_BLOCK_ASSIGNMENT],
    // Per FILE, one finding per legacy form rather than per site: a 0.11-era
    // file carries dozens of the same wrapper and the fix is one pass over it.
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
];
