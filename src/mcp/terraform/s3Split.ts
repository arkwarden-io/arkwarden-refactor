/**
 * `deprecated-s3-bucket-argument` — the AWS provider v4 `aws_s3_bucket` split.
 *
 * THE CHANGE. Provider v4 took thirteen arguments off `aws_s3_bucket` and gave
 * each one its own resource: `versioning {}` became
 * `aws_s3_bucket_versioning`, `acl` became `aws_s3_bucket_acl`, and so on. It is
 * the single largest breaking change in the provider's history and inherited
 * estates are still full of the old form, because the old form keeps working —
 * deprecated, warned about on every plan, and one major away from not working.
 *
 * WHY DETECTION ONLY, AND WHY THAT IS NOT A HALF-MEASURE. Every other relocation
 * this engine proves is a `moved {}` — a STATE MOVE, expressible in reviewable
 * code, reversible by reverting the commit. This one is not. The v4
 * sub-resources are NEW state entries, so the migration is `import`, and an
 * import needs an ID that is not always derivable from the configuration:
 * `aws_s3_bucket_acl` alone needs `bucket,acl` or `bucket` depending on which of
 * two mutually-exclusive arguments is set, and several take an
 * `expected_bucket_owner` the config never mentions. tfedit — the tool that does
 * perform this rewrite — needs tfmigrate as a companion for exactly this reason,
 * and documents that some conversions cannot be completed without reading the
 * live bucket.
 *
 * So this rule reports, precisely, and does not offer to fix. An equivalence
 * claim we cannot prove is worth less than no claim, and a remediation PR that
 * imports the wrong ID adopts the wrong object into state.
 *
 * WHY THE PROVIDER SCHEMA DECIDES, NOT A TABLE. The same discipline as
 * [[writeOnly]]. Whether `versioning` is deprecated is a fact about the provider
 * major the customer has PINNED: on v3 it is the only correct way to write it,
 * and telling a v3 user to migrate would be telling them to break their plan. So
 * the rule fires only when the installed provider says so — either by marking
 * the argument deprecated, or by no longer declaring it at all. No schema ⇒ no
 * finding, reported as a coverage gap.
 *
 * The one thing taken from tfedit is the mapping below: old argument → the
 * resource type that replaces it. That is a fact about the provider's API, and
 * it is not derivable from the schema — the schema says `versioning` is
 * deprecated, it does not say what to use instead.
 *
 * Pure except for `scanS3SplitFiles`, which consults the cached provider schema.
 */
import { PRODUCT_NAME } from "#app/brand";
import { loadProvidersSchema } from "#app/mcp/providerSchema";
import { parseBlocks, stripTrailingComment, topLevelAssignments } from "#app/mcp/terraform/hcl";
import {
  BAND_SEVERITY,
  DEPRECATED_S3_BUCKET_ARGUMENT,
  NATIVE_SOURCE,
} from "#app/mcp/terraform/nativeRules";
import { compareText } from "#app/mcp/terraform/text";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";
import { codeSpan, inertSpanText } from "#app/mcp/untrustedContent";

/** The resource the split moved each argument to. Sourced from tfedit's
 *  `awsv4upgrade` filter set and its import-ID dictionary
 *  (`migration/schema/aws/s3.go`), cross-checked against the installed provider
 *  schema's own deprecation flags — every entry here is marked deprecated by
 *  hashicorp/aws 5.x, and every settable argument it marks deprecated is here. */
export const S3_SPLIT_TARGETS: ReadonlyMap<string, string> = new Map([
  ["acceleration_status", "aws_s3_bucket_accelerate_configuration"],
  ["acl", "aws_s3_bucket_acl"],
  ["cors_rule", "aws_s3_bucket_cors_configuration"],
  ["grant", "aws_s3_bucket_acl"],
  ["lifecycle_rule", "aws_s3_bucket_lifecycle_configuration"],
  ["logging", "aws_s3_bucket_logging"],
  ["object_lock_configuration", "aws_s3_bucket_object_lock_configuration"],
  ["policy", "aws_s3_bucket_policy"],
  ["replication_configuration", "aws_s3_bucket_replication_configuration"],
  ["request_payer", "aws_s3_bucket_request_payment_configuration"],
  ["server_side_encryption_configuration", "aws_s3_bucket_server_side_encryption_configuration"],
  ["versioning", "aws_s3_bucket_versioning"],
  ["website", "aws_s3_bucket_website_configuration"],
]);

/** The resource type the split applies to. Deliberately a constant rather than a
 *  parameter: the mapping above is specific to this one resource's history. */
const S3_BUCKET = "aws_s3_bucket";

const BLOCK_KEYWORDS: readonly string[] = [...S3_SPLIT_TARGETS.keys()];

/**
 * What the installed provider says about `aws_s3_bucket`'s arguments.
 * `null` means the schema is unavailable or does not know the type — the caller
 * must then make NO claim.
 */
interface S3BucketSchema {
  /** every attribute and nested block the provider declares. */
  declared: ReadonlySet<string>;
  /** the settable subset it marks deprecated. */
  deprecated: ReadonlySet<string>;
}
export type S3SchemaLookup = () => S3BucketSchema | null;

/** How far along the removal this argument is, per the INSTALLED provider. */
type S3SplitStatus =
  /** the provider still accepts it and warns. Plans work; the clock is running. */
  | "deprecated"
  /** the provider no longer declares it at all — this configuration cannot plan. */
  | "removed";

export interface S3SplitSite {
  resourceName: string;
  /** the deprecated argument or nested block, e.g. `versioning`. */
  argument: string;
  /** the resource type that replaces it. */
  replacement: string;
  /** whether it is written as `name = …` or as a `name { … }` block. */
  kind: "attribute" | "block";
  status: S3SplitStatus;
  /** 1-based line of the offending argument in the file. */
  line: number;
  /** the argument as written — the assignment for an attribute, the block header
   *  for a block. Bodies are not reproduced: a `lifecycle_rule` can be sixty
   *  lines and the finding is about the argument, not its contents. */
  code: string;
}

/**
 * Every `aws_s3_bucket` argument in `hcl` that the v4 split moved out, according
 * to the INSTALLED provider.
 *
 * Both spellings are checked because the split took both: four plain attributes
 * (`acl`, `policy`, `acceleration_status`, `request_payer`) and nine nested
 * blocks. Nothing outside `S3_SPLIT_TARGETS` is reported even if the provider
 * marks it deprecated — this rule's claim is about the v4 split specifically,
 * and a generic "something is deprecated" finding with no named replacement is
 * not actionable.
 */
export function findS3SplitSites(hcl: string, schemaFor: S3SchemaLookup): S3SplitSite[] {
  const schema = schemaFor();
  if (!schema) return []; // unknown to the installed providers — make no claim
  const out: S3SplitSite[] = [];

  for (const block of parseBlocks(hcl, ["resource"])) {
    const [resourceType = "", resourceName = ""] = block.labels;
    if (resourceType !== S3_BUCKET) continue;

    const statusOf = (argument: string): S3SplitStatus | null => {
      if (schema.deprecated.has(argument)) return "deprecated";
      // declared-and-not-deprecated is the pre-split major: on provider v3 this
      // IS the correct way to write it, and saying otherwise would be telling
      // someone to break a working configuration.
      if (schema.declared.has(argument)) return null;
      return "removed";
    };

    for (const a of topLevelAssignments(block.body)) {
      const replacement = S3_SPLIT_TARGETS.get(a.name);
      if (!replacement) continue;
      const status = statusOf(a.name);
      if (!status) continue;
      out.push({
        resourceName,
        argument: a.name,
        replacement,
        kind: "attribute",
        status,
        line: block.bodyLine + a.bodyLine - 1,
        code: `${a.name} = ${stripTrailingComment(a.value)}`,
      });
    }

    // one pass for all thirteen keywords rather than thirteen passes. `acl` and
    // `policy` are in the alternation but are attributes in practice — the
    // pattern requires a `{` after the name, so `policy = jsonencode({…})` and
    // `acl = "private"` are not matched here and are caught by the loop above.
    for (const nested of parseBlocks(block.body, BLOCK_KEYWORDS)) {
      const replacement = S3_SPLIT_TARGETS.get(nested.keyword);
      const status = statusOf(nested.keyword);
      if (!replacement || !status) continue;
      out.push({
        resourceName,
        argument: nested.keyword,
        replacement,
        kind: "block",
        status,
        line: block.bodyLine + nested.line - 1,
        code: `${nested.keyword} { … }`,
      });
    }
  }
  return out.sort((x, y) => x.line - y.line || compareText(x.argument, y.argument));
}

/**
 * The remediation hint for one site.
 *
 * It states the move and then states, plainly, that this is not something the
 * engine will do for you — because the honest version of that sentence is the
 * whole reason this rule ships detection-only, and burying it would let a reader
 * assume a fix is coming.
 */
export function s3SplitHint(site: S3SplitSite): string {
  // the label comes from the pull request and is written into code spans below
  const bucket = inertSpanText(`${S3_BUCKET}.${site.resourceName}`);
  const move =
    site.kind === "block"
      ? `Move the \`${site.argument} {}\` block out of \`${bucket}\` into a ` +
        `\`${site.replacement}\` resource with \`bucket = ${bucket}.id\``
      : `Move \`${site.argument}\` out of \`${bucket}\` into a ` +
        `\`${site.replacement}\` resource with \`bucket = ${bucket}.id\``;

  const objectLock =
    site.argument === "object_lock_configuration"
      ? ' Note the split is uneven here: `object_lock_configuration.object_lock_enabled = "Enabled"` ' +
        "becomes the top-level `object_lock_enabled = true` on the bucket — a string became a bool — " +
        "while only the `rule` block moves to the new resource."
      : "";

  const acl =
    site.replacement === "aws_s3_bucket_acl"
      ? " `aws_s3_bucket_acl` takes `acl` and `access_control_policy` as mutually exclusive " +
        "alternatives, and its import ID differs between them (`bucket,acl` versus `bucket`), so the " +
        "two spellings do not migrate the same way."
      : "";

  return (
    `${move}.${objectLock}${acl} ⚠️ This is an \`import\`, NOT a \`moved {}\` — the new resource is a ` +
    `NEW state entry, so simply rewriting the configuration would make the next apply DESTROY the ` +
    `setting and recreate it. Each new resource has to be imported against the live bucket, and some ` +
    `import IDs are not derivable from the configuration alone. ${PRODUCT_NAME} reports this and ` +
    `does not attempt it: an equivalence it cannot prove is worth less than no claim.`
  );
}

/** Turn detected sites into native concerns. */
export function s3SplitToConcerns(sites: S3SplitSite[], file: string): Concern[] {
  return sites.map((site) =>
    buildConcern({
      source: NATIVE_SOURCE,
      rule: DEPRECATED_S3_BUCKET_ARGUMENT,
      file,
      line: site.line,
      // `removed` is not the same finding as `deprecated`. A deprecated argument
      // plans with a warning; one the installed provider no longer declares does
      // not plan at all, which is a broken configuration rather than an ageing
      // one.
      severity: site.status === "removed" ? "high" : BAND_SEVERITY.verified,
      category: "correctness",
      evidence:
        `${codeSpan(`${S3_BUCKET}.${site.resourceName}`)}: \`${site.argument}\` ` +
        (site.status === "removed"
          ? "is not declared by the INSTALLED AWS provider — it was removed by the v4 " +
            `\`${S3_BUCKET}\` split and this configuration cannot plan against this provider version`
          : "is marked deprecated by the INSTALLED AWS provider — the v4 " +
            `\`${S3_BUCKET}\` split moved it to \`${site.replacement}\``),
      remediation_hint: s3SplitHint(site),
      code_snippet: site.code,
    }),
  );
}

// --- workspace scan (I/O composition) ----------------------------------------

export interface S3SplitScan {
  concerns: Concern[];
  /** set when the provider schema was unavailable, so this rule did NOT run. An
   *  honest coverage gap, never a silent pass. */
  coverageGap: string | null;
}

/**
 * The workspace-level entry point, over files ALREADY READ by the caller.
 * Mirrors [[scanWriteOnlyFiles]]: the native pack reads the tree once and hands
 * the same text to every rule.
 */
export function scanS3SplitFiles(cwd: string, files: readonly SourceFile[]): S3SplitScan {
  const schema = loadProvidersSchema(cwd);
  const bucket = schema?.get(S3_BUCKET);
  const lookup: S3SchemaLookup = () =>
    bucket
      ? {
          declared: new Set([...bucket.attributes, ...bucket.blocks]),
          deprecated: bucket.deprecated,
        }
      : null;
  const concerns: Concern[] = [];
  if (bucket) {
    for (const { path: file, hcl } of files) {
      concerns.push(...s3SplitToConcerns(findS3SplitSites(hcl, lookup), file));
    }
  }
  return {
    concerns,
    coverageGap: schema
      ? // schema present but no `aws_s3_bucket` means the AWS provider is not in
        // use here, which is not a gap — there is nothing to be blind to.
        null
      : "provider schema unavailable (the directory is not `terraform init`-ed, or terraform is not " +
        "installed) — whether an `aws_s3_bucket` argument is deprecated is a fact about the INSTALLED " +
        "provider major, so no v4-split claim was made either way",
  };
}
