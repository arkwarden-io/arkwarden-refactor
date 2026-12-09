/**
 * The NATIVE rule pack — the small set of findings ArkWarden produces itself,
 * rather than normalising out of trivy / checkov / tflint.
 *
 * WHY A NATIVE SOURCE AT ALL. Everything else here is deliberately a
 * normalisation layer over other people's scanners, and that is the right
 * default: re-implementing Checkov would be worse Checkov. These rules exist
 * because no upstream scanner can produce them:
 *
 *   - `secret-persisted-to-state` needs the INSTALLED provider schema to know a
 *     write-only (`_wo`) equivalent exists for this provider version. It is a
 *     fact about the customer's pinned provider, not about a rule database.
 *   - `deprecated-s3-bucket-argument` reads the same schema for the same reason:
 *     whether `aws_s3_bucket.versioning` is deprecated depends entirely on which
 *     provider major is pinned, and on a pre-split one it is the only correct
 *     way to write it.
 *   - the two governance rules are about IaC *shape* (imperative side-effects,
 *     input-bound destroy protection), which config scanners do not model at all.
 *
 * BANDS, AND WHY THEY ARE NOT ALL PASS/FAIL. A finding that says "this is a
 * violation" when it is really "a human should look at this" is the fastest way
 * to lose an assessor. Each rule declares a band, and the band — not the
 * severity — decides what the five-status verdict may claim:
 *
 *   - `verified`        → `fail`. Code-verified from evidence we hold.
 *   - `review-required` → `not-code-verifiable`. Real signal, but whether it is
 *                         acceptable is a governance decision, not a code fact.
 *   - `advisory`        → `not-code-verifiable`. Legitimate patterns live here;
 *                         we surface them and explicitly decline to judge.
 *
 * [[verification]] reads the band, so a rule cannot quietly upgrade itself into a
 * verdict it has no evidence for, and [[crosswalk]] can cite a control without
 * the citation implying a pass/fail the engine never proved.
 */
import { PRODUCT_NAME, TOOL_NAME } from "#app/brand";
import type { Concern, Severity } from "#app/mcp/terraform/types";

/** The `Concern.source` every native rule carries. Equal to the emitted-artifact
 *  wordmark, so a SARIF report we produce round-trips back through
 *  `read_findings` as native (not `reviewer`) and stays ✗→✓ verifiable. */
export const NATIVE_SOURCE = TOOL_NAME;

/** What a rule's finding is allowed to claim. See the module note. */
export type NativeBand = "verified" | "review-required" | "advisory";

export interface NativeRule {
  /** bare rule id — the `rule_id` is `arkwarden:<id>` and the content hash uses
   *  this bare form (see `buildConcern`). */
  id: string;
  title: string;
  band: NativeBand;
  category: Concern["category"];
  /** the precise claim the finding makes. Copied into evidence/docs verbatim so
   *  the report and the code can never drift apart. */
  asserts: string;
  /** the claim a reader might infer that this rule explicitly does NOT make. */
  doesNotAssert: string;
}

export const SECRET_PERSISTED_TO_STATE = "secret-persisted-to-state";
export const COMMITTED_STATE_FILE = "committed-state-file";
export const HARDCODED_SECRET_ARGUMENT = "hardcoded-secret-argument";
export const IMPERATIVE_ACTION_TRIGGER = "imperative-action-trigger";
export const DYNAMIC_DESTROY_PROTECTION = "dynamic-destroy-protection";
export const DEPRECATED_STATE_LOCKING = "deprecated-state-locking";
export const CROSS_DIALECT_SYNTAX = "cross-dialect-syntax";
export const SHADOWED_CONFIGURATION_FILE = "shadowed-configuration-file";
export const DEPRECATED_S3_BUCKET_ARGUMENT = "deprecated-s3-bucket-argument";
export const MISSING_REQUIRED_VERSION = "missing-required-version";
export const MISSING_REQUIRED_PROVIDERS = "missing-required-providers";
export const UNPINNED_PROVIDER_VERSION = "unpinned-provider-version";
export const UNPINNED_REQUIRED_VERSION = "unpinned-required-version";
export const UNPINNED_MODULE_VERSION = "unpinned-module-version";
export const SUPERSEDED_RESOURCE_TYPE = "superseded-resource-type";
export const LEGACY_INTERPOLATION = "legacy-interpolation";
export const LEGACY_BLOCK_ASSIGNMENT = "legacy-block-assignment";
export const UNTYPED_VARIABLE = "untyped-variable";
export const UNDOCUMENTED_VARIABLE = "undocumented-variable";
export const UNDOCUMENTED_OUTPUT = "undocumented-output";
export const REPEATED_LITERAL = "repeated-literal";
export const IDENTIFIER_STYLE = "identifier-style";
export const NAME_INVALID = "name-invalid";
export const NAME_OFF_CONVENTION = "name-off-convention";
export const PROVIDER_VERSION_RANGE = "provider-version-range";
export const MISSING_PROVIDER_LOCK_FILE = "missing-provider-lock-file";
export const SINGLE_PLATFORM_LOCK_FILE = "single-platform-lock-file";
export const CI_INIT_UPGRADE = "ci-init-upgrade";
export const AUTO_MERGED_PROVIDER_UPDATES = "auto-merged-provider-updates";
export const LOCK_FILE_POST_BREACH_RELEASE = "lock-file-post-breach-release";
export const LOCK_FILE_CHANGED_AFTER_BREACH = "lock-file-changed-after-breach";

export const NATIVE_RULES: readonly NativeRule[] = [
  {
    id: SECRET_PERSISTED_TO_STATE,
    title: "Secret argument persisted to state where a write-only equivalent exists",
    band: "verified",
    category: "security",
    asserts:
      "the INSTALLED provider's schema declares a write-only counterpart for this argument, and the " +
      "configuration assigns the persisted form — so the value is written to Terraform state in plain text",
    doesNotAssert:
      "that the state file is exposed, or that the value is a real credential — state may be encrypted " +
      "and the value may be a placeholder; the finding is about persistence, not about who can read it",
  },
  {
    id: COMMITTED_STATE_FILE,
    title: "Terraform state file committed to the repository",
    band: "verified",
    category: "security",
    asserts:
      "git tracks a `.tfstate` / `.tfstate.backup` file at this path, so the plaintext record of every " +
      "attribute Terraform read back from the provider is in the history of every clone and fork",
    doesNotAssert:
      "that the state contains a live credential, or that anyone has read it — the file is never opened; " +
      "the finding is that state is under version control, and what it recorded is for the owner to say",
  },
  {
    id: HARDCODED_SECRET_ARGUMENT,
    title: "Credential written into the configuration as a literal",
    band: "verified",
    category: "security",
    asserts:
      "an argument, map key or variable whose name says it holds a credential (`password`, `token`, " +
      "`client_secret`, `api_key`, …) is assigned a string literal, so the value is in the repository " +
      "and in its history",
    doesNotAssert:
      "that the value is a live credential — it may be a test value; the finding is that a credential " +
      "slot is filled from the code rather than at run time",
  },
  {
    id: IMPERATIVE_ACTION_TRIGGER,
    title: "Imperative side-effect invoked from declarative IaC (action / action_trigger)",
    band: "review-required",
    category: "correctness",
    asserts:
      "this configuration invokes a provider action as a side-effect of a resource lifecycle event, so an " +
      "apply performs work that is not described by the resource graph and is not reproducible from state",
    doesNotAssert:
      "that the action is wrong or unsafe — actions are a supported Terraform feature and many uses are " +
      "legitimate; the change-control question of who approved an out-of-graph side-effect is a human one",
  },
  {
    id: DYNAMIC_DESTROY_PROTECTION,
    title: "Destroy protection on a stateful resource is bound to an input variable",
    band: "advisory",
    category: "correctness",
    asserts:
      "`prevent_destroy` is set from an expression rather than a literal, so whether this resource is " +
      "protected depends on the values supplied at plan time and cannot be determined from the code alone",
    doesNotAssert:
      "that protection is absent — the dynamic form is the documented OpenTofu pattern for varying " +
      "protection across environments; this is reported as UNVERIFIABLE, never as a failure",
  },
  {
    id: DEPRECATED_STATE_LOCKING,
    title: "S3 backend relies on deprecated DynamoDB state locking",
    band: "advisory",
    category: "correctness",
    asserts:
      'this `backend "s3"` block configures DynamoDB-based locking (`dynamodb_table`) without also ' +
      "setting `use_lockfile`, so the only thing preventing two concurrent applies from corrupting state " +
      "is a mechanism HashiCorp has deprecated and will remove in a future release",
    doesNotAssert:
      "that state is currently unlocked or at risk — DynamoDB locking works today; this is a currency " +
      "finding about a mechanism with an end date, not a security failure, and the backend block cannot " +
      "be changed without an operator running `terraform init -migrate-state`",
  },
  {
    id: CROSS_DIALECT_SYNTAX,
    title: "No IaC binary can apply this tree — it excludes both Terraform and OpenTofu",
    band: "verified",
    category: "correctness",
    asserts:
      "the files Terraform loads use OpenTofu-exclusive syntax AND the files OpenTofu loads use " +
      "Terraform-exclusive syntax — accounting for `.tofu` shadowing `.tf` — so neither binary can parse " +
      "this configuration, whichever one the pipeline runs",
    doesNotAssert:
      "anything about a tree only ONE binary can apply: a repo of `.tf` files using OpenTofu-exclusive " +
      "syntax is a normal OpenTofu repo (OpenTofu reads `.tf` natively), and the rule stays silent rather " +
      "than guess which binary the customer runs",
  },
  {
    id: SHADOWED_CONFIGURATION_FILE,
    title: "A `.tf` and a `.tofu` file share a base name, so one is never loaded",
    band: "advisory",
    category: "correctness",
    asserts:
      "two files in the same directory share a base name across the `.tf`/`.tofu` extensions, and the " +
      "loading rules mean exactly one of them is read: OpenTofu prefers the `.tofu` and ignores the `.tf`, " +
      "while Terraform never reads `.tofu` at all",
    doesNotAssert:
      "that this is a mistake — it is the documented way to ship one module both binaries can apply; it is " +
      "reported so that an edit landing in the file the runner ignores is a visible risk rather than a " +
      "silent no-op",
  },
  {
    id: DEPRECATED_S3_BUCKET_ARGUMENT,
    title: "`aws_s3_bucket` argument moved out by the provider v4 split",
    band: "verified",
    category: "correctness",
    asserts:
      "the INSTALLED AWS provider marks this `aws_s3_bucket` argument deprecated — or no longer declares " +
      "it at all — because the v4 split moved it to a standalone resource; this is a fact read from the " +
      "provider the customer has pinned, not from a rule database, so a configuration still on a " +
      "pre-split major is never reported",
    doesNotAssert:
      `that the configuration is broken today, or that ${PRODUCT_NAME} will fix it. A deprecated argument ` +
      "still plans and applies; and the migration is an `import` rather than a `moved {}` — the new " +
      "resource is a NEW state entry, some import IDs are not derivable from the configuration alone, " +
      "and rewriting the code without importing would DESTROY the setting on the next apply. " +
      `${PRODUCT_NAME} reports the fact and deliberately offers no automated remediation`,
  },
  {
    id: MISSING_REQUIRED_VERSION,
    title: "Root module declares no `required_version`",
    band: "verified",
    category: "correctness",
    asserts:
      "this directory is a Terraform ROOT (it configures a provider or a backend) and no `required_version` " +
      "is declared in any of its `.tf` files, so the configuration will run under whatever CLI version is " +
      "installed",
    doesNotAssert:
      "that any particular version is wrong, or that the configuration currently fails. It is also scoped " +
      "to ROOT modules by choice: Terraform honours `required_version` in child modules too, but reporting " +
      "every module in a monorepo for one missing line is how a rule teaches people to ignore it",
  },
  {
    id: MISSING_REQUIRED_PROVIDERS,
    title: "Root module declares no `required_providers`",
    band: "verified",
    category: "correctness",
    asserts:
      "this directory is a Terraform ROOT and declares no `required_providers` block, so every provider's " +
      "source namespace AND version are implicit — `init` resolves the newest release of a namespace " +
      "inferred from the local name",
    doesNotAssert:
      "that the implicit resolution is currently wrong. `hashicorp/<name>` is usually the right namespace " +
      "and today's newest release usually works; the finding is that neither is written down, so neither " +
      "is reproducible",
  },
  {
    id: UNPINNED_PROVIDER_VERSION,
    title: "Provider constraint admits more than one major",
    band: "verified",
    category: "correctness",
    asserts:
      "a declared provider requirement either carries no `version` at all or carries one that admits more " +
      "than one major version, so a later `init` can install a new major with no commit in this repository",
    doesNotAssert:
      "that a single-major constraint is exact. `~> 5.0` floats within major 5 and is deliberately NOT " +
      "reported — it is the ecosystem norm, and flagging it would bury the cases that matter. Only " +
      "crossing a MAJOR renames arguments and removes blocks, which is the boundary this rule and the " +
      "push guardrail both draw",
  },
  {
    id: UNPINNED_REQUIRED_VERSION,
    title: "Core `required_version` constraint admits more than one major",
    band: "verified",
    category: "correctness",
    asserts:
      "this root declares a `required_version` whose constraint admits more than one MAJOR of the CLI " +
      "(`>= 0.12`, or an unbounded `>= 1.5`), so contributors and CI can run under any newer major — " +
      "and Terraform state written by a newer CLI cannot be read by an older one, so the constraint " +
      "does not do the one job it exists for",
    doesNotAssert:
      "that a single-major constraint is exact — `~> 1.9` floats within major 1 and is deliberately " +
      "not reported, the same boundary `unpinned-provider-version` draws. A `required_version` whose " +
      "value is not a plain string constraint is not judged at all",
  },
  {
    id: UNPINNED_MODULE_VERSION,
    title: "Registry module constraint admits more than one major",
    band: "verified",
    category: "correctness",
    asserts:
      "a registry `module {}` call either carries no `version` at all or carries one that admits more " +
      "than one major version, so a later `init` can adopt a new major of that module — with the " +
      "resources, defaults and removals that come with it — and no commit in this repository",
    doesNotAssert:
      "that a single-major constraint is exact: `~> 5.0` floats within major 5 and is deliberately NOT " +
      "reported, the same boundary the provider and CLI rules draw. Git-sourced modules are not judged " +
      "here at all — a `?ref=` pins by tag or SHA and has no major to cross. The push guardrail already " +
      "refuses a constraint a RUN widens; this rule is what sees the ones a codebase arrived with",
  },
  {
    id: SUPERSEDED_RESOURCE_TYPE,
    title: "Resource type superseded by a current replacement",
    band: "advisory",
    category: "correctness",
    asserts:
      "this configuration declares a type its own ecosystem has moved past — `aws_launch_configuration` " +
      "(AWS discourages launch configurations in favour of launch templates and no longer extends them " +
      "to new instance types), `aws_elb` (the Classic Load Balancer generation before `aws_lb`), or " +
      '`data "template_file"` (the archived template provider, replaced by the built-in ' +
      "`templatefile()` function)",
    doesNotAssert:
      `that the configuration is broken today — each form still plans and applies. Nor that ` +
      `${PRODUCT_NAME} will convert it as a refactor: every one of these migrations ALTERS the resource ` +
      "set (a new resource replaces an old one, or a data source becomes a function call), so it is " +
      "Remediate-with-a-reviewed-plan work, never an equivalence-proven relocation",
  },
  {
    id: LEGACY_INTERPOLATION,
    title: "Legacy whole-string interpolation wrapping",
    band: "advisory",
    category: "style",
    asserts:
      // biome-ignore lint/suspicious/noTemplateCurlyInString: this quotes Terraform's interpolation syntax in prose — a template literal would evaluate the very form the rule reports on
      'one or more string literals in this file are EXACTLY one interpolation (`"${expr}"`), the HCL ' +
      "0.11 form of writing a bare `expr`. Terraform evaluates the two identically, so unwrapping is " +
      "the no-op cleanup the equivalence check proves: same resource set, same argument names, zero " +
      "`moved {}` blocks",
    doesNotAssert:
      "that the file is wrong or will stop working. The wrapped form has no deprecation date, so this " +
      "is form and not behaviour. Sites `terraform fmt` already rewrites are not reported — the rule " +
      "names only the positions (map literals, lists, calls, conditionals) the formatter never touches, " +
      "one finding per site so a reviewer gets the exact lines",
  },
  {
    id: LEGACY_BLOCK_ASSIGNMENT,
    title: "Legacy HCL 0.11 block syntax for a map argument",
    band: "advisory",
    category: "style",
    asserts:
      "this file assigns a well-known map ARGUMENT with HCL 0.11 block syntax — `vars {` on a " +
      "`template_file`, `config {` on a `terraform_remote_state` — instead of an assignment " +
      "(`vars = {`). Both forms parse to the same value on modern Terraform",
    doesNotAssert:
      "that a genuine nested BLOCK is being reported. The match requires BOTH the argument name and an " +
      "enclosing block type known to take it as a map — a bare name match reported " +
      "`google_composer_environment`'s real `config` block as legacy syntax, which is why the enclosing " +
      "type is part of the rule. The trade is missed instances, never false ones",
  },
  {
    id: UNTYPED_VARIABLE,
    title: "`variable` declared with no `type`",
    band: "advisory",
    category: "style",
    asserts:
      "this `variable` block declares no `type`, so Terraform accepts whatever the caller supplies and " +
      "infers a type from the `default` when there is one — the declaration constrains nothing",
    doesNotAssert:
      "that an untyped variable is always wrong: a genuinely polymorphic passthrough is a legitimate " +
      "use, which is why this is advisory. Unlike the two documentation rules beside it, this one DOES " +
      "apply to root modules — a type is a validation contract whether the value arrives from a calling " +
      "module or from a `.tfvars` file",
  },
  {
    id: UNDOCUMENTED_VARIABLE,
    title: "Module `variable` declared with no `description`",
    band: "advisory",
    category: "style",
    asserts:
      "this directory is a Terraform MODULE — it declares variables or outputs and configures neither a " +
      "provider nor a backend — and one or more of its `variable` blocks carries no `description`, so " +
      "generated documentation and a consumer's editor tooltip have nothing to show for it",
    doesNotAssert:
      "that a ROOT module's variables need descriptions. A description exists for a CONSUMER reading a " +
      "module's published interface; a root's variables are set by `.tfvars` and CI, so roots are " +
      "deliberately out of scope. It also does not judge the quality of a description that is present",
  },
  {
    id: UNDOCUMENTED_OUTPUT,
    title: "Module `output` declared with no `description`",
    band: "advisory",
    category: "style",
    asserts:
      "this directory is a Terraform MODULE and one or more of its `output` blocks carries no " +
      "`description`, so a consumer reading the module's interface is told the value's name and nothing " +
      "about what it contains",
    doesNotAssert:
      "that a root module's outputs need descriptions, for the same reason as the variable rule: " +
      "nothing consumes them. It also does not assert the output is unused — that is a different " +
      "question this rule cannot answer from one directory",
  },
  {
    id: REPEATED_LITERAL,
    title: "String literal repeated enough times in one module to be a `local`",
    band: "advisory",
    category: "style",
    asserts:
      "this exact string appears as a VALUE at least `repeated_literal_threshold` times inside one " +
      "directory. Block labels, map keys, anything inside a `terraform { }` block, and any string " +
      "containing an interpolation are excluded — the first two are names rather than values, the " +
      "third forbids expressions outright, and the fourth is already one",
    doesNotAssert:
      "that the repetition is wrong, or that every occurrence means the same thing — two unrelated " +
      "resources can legitimately carry the same tag. What it asserts is that the copies can now " +
      "drift independently. It also does not look ACROSS directories: a `local` has one " +
      "directory's scope, and the same value in twelve environment roots is twelve one-shot " +
      "values, not a repetition",
  },
  {
    id: IDENTIFIER_STYLE,
    title: "Block label is not snake_case or repeats its type",
    band: "advisory",
    category: "style",
    asserts:
      "the label of this `resource`, `data` or `module` block is not lower-case words joined by " +
      'underscores, or contains its own type (`aws_instance` "aws_instance_web"), against the ' +
      "naming style HashiCorp, Google Cloud and AWS all publish. Reported only when the repository " +
      "sets `identifier_style: snake_case`",
    doesNotAssert:
      "that the configuration is wrong or that a rename is safe without its `moved {}` block — a " +
      "label is the state address, so the rename is proven by a plan that shows no change. Variable " +
      "and output names are not judged: they are a module's interface, and renaming one breaks " +
      "callers this scan cannot see. Cloud resource names are a different question",
  },
  {
    id: NAME_INVALID,
    title: "Cloud resource name breaks the vendor's length or character rule",
    band: "verified",
    category: "correctness",
    asserts:
      "the literal cloud name of this Azure, Google Cloud or AWS resource (its `name`, or the " +
      "argument that holds it, such as `project_id` or `bucket`), or the name a supplied plan gives " +
      "a resource it creates, breaks the length or character rule the vendor (Microsoft, Google or " +
      "AWS) publishes for its resource type, so the cloud refuses the name when the resource is " +
      "created and that apply fails. Reported only when the repository has a `naming:` block in " +
      ".arkwarden.yml",
    doesNotAssert:
      "anything about a name built from variables or functions when no plan is supplied, which " +
      "source cannot show, or about a resource type for which the vendor publishes no rule; whether " +
      "the name is also unique where it must be is for the apply to say; nor that no resource " +
      "exists under the name: one that predates the vendor's rule (a legacy S3 bucket) was " +
      "accepted when it was created, and renaming it replaces it",
  },
  {
    id: NAME_OFF_CONVENTION,
    title: "Cloud resource name departs from the repository's naming convention",
    band: "advisory",
    category: "style",
    asserts:
      "the literal cloud name of this Azure, Google Cloud or AWS resource, or the name a supplied " +
      "plan gives a resource it creates, does not contain the vendor's abbreviation for its type " +
      "(Microsoft's or Google's: AWS publishes none), or does not match the pattern the repository's " +
      "`naming:` block sets. Reported only when that block names a preset or a pattern",
    doesNotAssert:
      "that the name is wrong or that renaming is safe: a convention is the team's choice, and " +
      "renaming an existing cloud resource usually replaces it, so the finding is a fix only for a " +
      "resource the plan shows as new",
  },
  {
    id: PROVIDER_VERSION_RANGE,
    title: "Root provider constraint is a range, not an exact version, and no lock file pins it",
    band: "advisory",
    category: "security",
    asserts:
      "a ROOT module's `required_providers` constrains a provider to a range inside one major " +
      "(`~> 6.0`, `>= 6.1, < 6.5`) rather than an exact version, and this root has no " +
      "`.terraform.lock.hcl` entry for that provider, so the next `terraform init` installs whatever " +
      "release in the range is newest that day — with no commit in this repository",
    doesNotAssert:
      "that a range is wrong in general: with a committed lock file a range is the ecosystem norm, " +
      "because the lock file is what pins the exact version and its hashes, so a provider the lock " +
      "file covers is never reported. Constraints that cross a major are the " +
      "`unpinned-provider-version` rule's, and child modules are out of scope — a module " +
      "legitimately declares the range it supports and the root decides the version",
  },
  {
    id: MISSING_PROVIDER_LOCK_FILE,
    title: "Root module has no `.terraform.lock.hcl`",
    band: "advisory",
    category: "security",
    asserts:
      "this directory is a Terraform ROOT that uses providers and no `.terraform.lock.hcl` sits " +
      "beside it, so nothing in the repository records which provider release was reviewed or its " +
      "checksums: every `init` resolves and trusts whatever the registry serves that day",
    doesNotAssert:
      "that the lock file does not exist anywhere. Some pipelines generate it per run (Terragrunt " +
      "does, in its cache directory) or keep it out of git on purpose, and those are decisions this " +
      "rule cannot see; it reports the fact that the repository holds none. A tree the walk could " +
      "not finish reading is reported as a coverage gap, never as a missing lock file",
  },
  {
    id: SINGLE_PLATFORM_LOCK_FILE,
    title: "`.terraform.lock.hcl` records checksums for at most one platform",
    band: "advisory",
    category: "security",
    asserts:
      "at least one provider entry in this lock file carries at most one `h1:` hash and at most " +
      "one `zh:` hash, so the checksums cover one platform's package: a runner on another platform " +
      "installs a provider the lock file has no checksum for, which `init` then adds without review " +
      "or, under `-lockfile=readonly`, rejects",
    doesNotAssert:
      "that the lock file is wrong for a team that runs one platform everywhere, which is why this is " +
      "advisory. An entry from the registry normally carries one `h1:` and many `zh:` hashes and is " +
      "not reported; neither is one added with `terraform providers lock` for several platforms",
  },
  {
    id: CI_INIT_UPGRADE,
    title: "CI pipeline runs `init -upgrade`",
    band: "review-required",
    category: "security",
    asserts:
      "a CI pipeline file runs `terraform init -upgrade` (or `tofu` / `terragrunt`, or sets " +
      "`TF_CLI_ARGS_init` to include it), which ignores the lock file and installs the newest " +
      "release each provider's constraint admits, on every run, with no commit and no review",
    doesNotAssert:
      "that the step is wrong: a scheduled job that runs `-upgrade` and opens a pull request " +
      "carrying the new lock file is the sanctioned way to take updates. What it reports is that the " +
      "step exists; whether it can reach `plan` or `apply` with credentials is for a reviewer to say",
  },
  {
    id: AUTO_MERGED_PROVIDER_UPDATES,
    title: "Dependency bot merges Terraform provider updates without a review or a wait",
    band: "review-required",
    category: "security",
    asserts:
      "a Renovate configuration enables `automerge` for Terraform provider updates, or a workflow " +
      "merges Dependabot pull requests automatically while Dependabot is configured for Terraform, " +
      "and neither sets a minimum release age of seven days or more, so a provider release lands on " +
      "the default branch the moment its checks pass",
    doesNotAssert:
      "that a hostile release has been merged, or that auto-merge is wrong for every ecosystem: " +
      "rules scoped to other managers are not reported, and a `minimumReleaseAge` (Renovate) or " +
      "`cooldown` (Dependabot) of seven days or more clears the finding. Whether checks alone are an " +
      "adequate gate for provider code is a governance decision",
  },
  {
    id: LOCK_FILE_POST_BREACH_RELEASE,
    title: "Lock file pins a HashiCorp provider release from after the 5 December 2026 breach",
    band: "verified",
    category: "security",
    asserts:
      "this `.terraform.lock.hcl` pins a `hashicorp/*` provider at a version above the last release " +
      "HashiCorp published before the breach (aws 6.75.0, azurerm 5.16.0, google and google-beta " +
      "8.12.0, hcp 0.115.0), so that release was published on or after the day HashiCorp's release " +
      "signing key was stolen, and its signature no longer proves it came from HashiCorp's own pipeline",
    doesNotAssert:
      "that the release is malicious: none has been found. It asserts that its provenance cannot be " +
      "trusted until HashiCorp confirms the keys are rotated, and that the only dates used are the " +
      "ones shipped here, so a provider outside that table is never reported by this rule",
  },
  {
    id: LOCK_FILE_CHANGED_AFTER_BREACH,
    title: "Lock file with HashiCorp provider entries was last committed after the breach",
    band: "advisory",
    category: "security",
    asserts:
      "git's last commit to this `.terraform.lock.hcl` is dated on or after 5 December 2026 and the " +
      "file pins `hashicorp/*` providers whose release dates this package does not ship, so one of " +
      "them may have been refreshed to a release published after HashiCorp's release signing key was stolen",
    doesNotAssert:
      "that any of those entries is a post-breach release: the commit may have touched another " +
      "provider, and the file's history is the only evidence used. A lock file git cannot date, or " +
      "last committed before 5 December, is never reported",
  },
];

/**
 * The rules that run only when the repository turns them on. Off, they report
 * nothing, and [[standardsReport]] must not read that silence as conforming.
 */
export const OPT_IN_RULES: readonly string[] = [
  IDENTIFIER_STYLE,
  NAME_INVALID,
  NAME_OFF_CONVENTION,
];

/**
 * The rules that read the INSTALLED provider schema, and therefore the rules
 * that can fail to RUN rather than merely finding nothing.
 *
 * Both go blind for the same single reason — no schema — which is why
 * [[nativeScan]] reports them as one `partial` coverage gap. Named here rather
 * than in the scanner because it is a property of the rules: read either one's
 * `asserts` and it says "the INSTALLED provider". Anything consuming a scan has
 * to know which silences are honest ones, and [[standardsReport]] in particular
 * must never call a rule that did not run "conforming".
 */
export const SCHEMA_BACKED_RULES: readonly string[] = [
  SECRET_PERSISTED_TO_STATE,
  DEPRECATED_S3_BUCKET_ARGUMENT,
];

const BY_ID: ReadonlyMap<string, NativeRule> = new Map(NATIVE_RULES.map((r) => [r.id, r]));

/**
 * The native rule a concern belongs to, or null when it isn't one of ours.
 * Accepts both the namespaced `arkwarden:<id>` and the bare `<id>` form so it
 * works on a concern before and after `buildConcern` namespaces it.
 */
export function nativeRuleOf(ruleId: string): NativeRule | null {
  const prefix = `${NATIVE_SOURCE}:`;
  const bare = ruleId.startsWith(prefix) ? ruleId.slice(prefix.length) : ruleId;
  return BY_ID.get(bare) ?? null;
}

/** The severity floor a band implies. A rule may report HIGHER than its floor for
 *  a worse instance (a hardcoded literal secret beats a referenced one), but a
 *  non-`verified` band can never present as a critical/high violation — that is
 *  the loudness a code-verified `fail` has earned and these have not. */
export const BAND_SEVERITY: Record<NativeBand, Severity> = {
  verified: "medium",
  "review-required": "medium",
  advisory: "low",
};

/** The reason text a non-`verified` band carries into the five-status verdict. */
export function bandVerdictReason(rule: NativeRule): string | null {
  switch (rule.band) {
    case "verified":
      return null;
    case "review-required":
      return `${rule.doesNotAssert} — reported for review, not as a violation`;
    case "advisory":
      return `${rule.doesNotAssert} — reported as advisory, not as a violation`;
  }
}
