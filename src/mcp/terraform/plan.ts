import { createHash } from "node:crypto";
import type { BlastTier } from "#app/mcp/terraform/types";

// --- terraform plan (the safety gate) -------------------------------------

export interface PlanSummary {
  /** resources to add / change / destroy, from the plan's change_summary. */
  add: number;
  change: number;
  destroy: number;
  /** every resource with a real action (create/update/delete/replace) — the set
   * that powers blast-radius and plan-stability. */
  changed: { address: string; action: string }[];
  /** resources that would be deleted or replaced — the destructive set. */
  destructive: { address: string; action: string }[];
  hasDestroyOrReplace: boolean;
  /** state-only moves (`moved {}` blocks / refactors): the new address and the
   * address it came from. Moves don't mutate live infrastructure, so they are
   * NOT in `changed` — they power the modularization gate (`isPureMovePlan`). */
  moved: { address: string; previousAddress: string | null }[];
}

/**
 * Parse `terraform plan -json` (newline-delimited JSON). `change_summary` gives
 * the add/change/destroy totals; each `planned_change` with a real action is
 * collected into `changed`, and the delete/replace subset into `destructive`
 * (the high-risk set a reviewer must scrutinise). Non-mutating actions are
 * ignored, as are non-JSON / non-plan lines, so a noisy stream (provider logs,
 * diagnostics) parses cleanly.
 *
 * NB on the action enum: terraform's machine-readable UI (the `-json` stream)
 * spells no-op as `"noop"` — NOT `"no-op"` — and also emits `"move"` / `"import"`
 * / `"forget"` for state-only operations that don't mutate live infrastructure.
 * None of those should count toward `changed` (they'd inflate the blast
 * radius). We skip them explicitly; `"no-op"` is tolerated too in case a wrapper
 * or older format hyphenates it. See
 * https://developer.hashicorp.com/terraform/internals/machine-readable-ui.
 */
const NON_MUTATING_PLAN_ACTIONS: ReadonlySet<string> = new Set([
  "noop",
  "no-op",
  "read",
  "move",
  "import",
  "forget",
]);

export function parseTerraformPlanJson(stdout: string): PlanSummary {
  let add = 0;
  let change = 0;
  let destroy = 0;
  const changed: { address: string; action: string }[] = [];
  const destructive: { address: string; action: string }[] = [];
  const moved: { address: string; previousAddress: string | null }[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let msg: {
      type?: string;
      changes?: { add?: number; change?: number; remove?: number };
      change?: {
        action?: string;
        resource?: { addr?: string; resource?: string };
        previous_resource?: { addr?: string; resource?: string };
      };
    };
    try {
      msg = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (msg.type === "change_summary" && msg.changes) {
      add = Number(msg.changes.add) || 0;
      change = Number(msg.changes.change) || 0;
      destroy = Number(msg.changes.remove) || 0;
    } else if (msg.type === "planned_change" && msg.change) {
      const action = String(msg.change.action ?? "");
      // moves are state-only (no infra mutation) but are tracked separately —
      // they prove a modularization refactor is a no-op (`isPureMovePlan`).
      if (action === "move") {
        const address = msg.change.resource?.addr || msg.change.resource?.resource || "(unknown)";
        const previousAddress =
          msg.change.previous_resource?.addr || msg.change.previous_resource?.resource || null;
        moved.push({ address, previousAddress });
        continue;
      }
      if (!action || NON_MUTATING_PLAN_ACTIONS.has(action)) continue;
      const address = msg.change.resource?.addr || msg.change.resource?.resource || "(unknown)";
      changed.push({ address, action });
      // "delete", "replace", and the "*-then-delete" / "delete-then-*" forms.
      if (action.includes("delete") || action === "replace") {
        destructive.push({ address, action });
      }
    }
  }
  return {
    add,
    change,
    destroy,
    changed,
    destructive,
    hasDestroyOrReplace: destructive.length > 0,
    moved,
  };
}

/**
 * modularization gate — true when the plan is PURELY state moves: at least
 * one `moved` entry and zero create/update/delete/replace. That proves a
 * resources→module refactor preserved every resource address (via `moved {}`
 * blocks) and is a no-op on live infrastructure — the condition under which a
 * modularization PR may proceed without human escalation.
 */
export function isPureMovePlan(plan: {
  add: number;
  change: number;
  destroy: number;
  changed: { address: string }[];
  moved: { address: string }[];
}): boolean {
  return (
    plan.moved.length > 0 &&
    plan.changed.length === 0 &&
    plan.add + plan.change + plan.destroy === 0
  );
}

// --- stateful destroy/replace classification (safety gate) ------------

/**
 * Resource types that hold data/state — destroying or replacing one of these
 * means data loss, not just recreation. A remediation that would delete or
 * replace one is hard-blocked at push time unless the operator opts in via the
 * `allow_replace` input. Not exhaustive: it covers the common managed
 * datastores, key and secret stores (and the secret VALUES in them), stored objects,
 * backups and snapshots across AWS / Azure / GCP; extend as new ones come up. A type not
 * listed counts as recreatable: flipping that default per provider prefix would block
 * every security-group or IAM change, and the provider catalogue is not available offline
 * to derive the set from.
 */
export const STATEFUL_RESOURCE_TYPES: ReadonlySet<string> = new Set([
  // AWS
  "aws_db_instance",
  "aws_rds_cluster",
  "aws_rds_cluster_instance",
  "aws_s3_bucket",
  "aws_ebs_volume",
  "aws_efs_file_system",
  "aws_dynamodb_table",
  "aws_dynamodb_global_table",
  "aws_elasticache_cluster",
  "aws_elasticache_replication_group",
  "aws_redshift_cluster",
  "aws_docdb_cluster",
  "aws_neptune_cluster",
  "aws_opensearch_domain",
  "aws_elasticsearch_domain",
  // keys and secrets cannot be recreated with their contents; logs, streams and
  // images hold data the configuration does not
  "aws_kms_key",
  "aws_secretsmanager_secret",
  "aws_msk_cluster",
  "aws_kinesis_stream",
  "aws_memorydb_cluster",
  "aws_cloudwatch_log_group",
  "aws_ecr_repository",
  // a secret's or parameter's value, a stored object, backups and snapshots
  // are content the configuration does not hold
  "aws_secretsmanager_secret_version",
  "aws_ssm_parameter",
  "aws_s3_object",
  "aws_backup_vault",
  "aws_glacier_vault",
  "aws_db_snapshot",
  "aws_ebs_snapshot",
  "aws_fsx_lustre_file_system",
  "aws_fsx_windows_file_system",
  "aws_fsx_ontap_file_system",
  "aws_fsx_openzfs_file_system",
  "aws_keyspaces_table",
  "aws_timestreamwrite_table",
  "aws_acmpca_certificate_authority",
  // Azure
  "azurerm_sql_database",
  "azurerm_mssql_database",
  "azurerm_postgresql_database",
  "azurerm_postgresql_flexible_server",
  "azurerm_mysql_database",
  "azurerm_mysql_flexible_server",
  "azurerm_cosmosdb_account",
  "azurerm_cosmosdb_sql_database",
  // The container is where the documents actually live, and replacing one (a
  // partition-key change does exactly that) empties it. Added 2026-07-27 after
  // The azurerm v3→v4 pack surfaced a documented breaking change that
  // forces this replacement while the guard below could not see it.
  "azurerm_cosmosdb_sql_container",
  "azurerm_storage_account",
  // Data-bearing children of a storage account: the share directory and the
  // table entity hold content the account itself does not.
  "azurerm_storage_share_directory",
  "azurerm_storage_table_entity",
  "azurerm_managed_disk",
  "azurerm_storage_container",
  "azurerm_key_vault",
  "azurerm_key_vault_key",
  "azurerm_mssql_server",
  "azurerm_mssql_managed_instance",
  "azurerm_redis_cache",
  "azurerm_cosmosdb_mongo_database",
  "azurerm_recovery_services_vault",
  "azurerm_key_vault_secret",
  "azurerm_key_vault_certificate",
  "azurerm_key_vault_managed_hardware_security_module",
  "azurerm_postgresql_flexible_server_database",
  "azurerm_mysql_flexible_database",
  "azurerm_mssql_managed_database",
  "azurerm_cosmosdb_mongo_collection",
  "azurerm_cosmosdb_cassandra_keyspace",
  "azurerm_cosmosdb_gremlin_database",
  "azurerm_cosmosdb_table",
  "azurerm_storage_blob",
  "azurerm_storage_share",
  "azurerm_storage_data_lake_gen2_filesystem",
  "azurerm_data_protection_backup_vault",
  // GCP
  "google_sql_database_instance",
  "google_storage_bucket",
  "google_bigtable_instance",
  "google_bigquery_dataset",
  "google_spanner_database",
  "google_redis_instance",
  "google_filestore_instance",
  "google_compute_disk",
  "google_bigquery_table",
  "google_sql_database",
  "google_firestore_database",
  "google_spanner_instance",
  "google_pubsub_topic",
  "google_kms_crypto_key",
  "google_secret_manager_secret",
  "google_bigtable_table",
  "google_alloydb_cluster",
  "google_secret_manager_secret_version",
  "google_storage_bucket_object",
  "google_artifact_registry_repository",
  "google_logging_project_bucket_config",
  "google_redis_cluster",
  "google_compute_snapshot",
  "google_filestore_backup",
  "google_kms_key_ring",
]);

/**
 * Extract the Terraform resource TYPE from a plan address, stripping any
 * `module.<name>.` prefixes and an instance index/key suffix:
 *   `module.db.aws_db_instance.main`               -> `aws_db_instance`
 *   `aws_s3_bucket.data["prod"]`                   -> `aws_s3_bucket`
 *   `module.a.module.b.google_storage_bucket.x[0]` -> `google_storage_bucket`
 * Returns "" when the address has no parseable `type.name` pair.
 */
export function resourceTypeOf(address: string): string {
  const withoutModules = address.replace(/^(?:module\.[^.]+\.)+/, "");
  const cleaned = withoutModules.replace(/\[[^\]]*\]$/, "");
  const segments = cleaned.split(".");
  return segments.at(-2) ?? "";
}

export interface DestroyClassification {
  /** destroy/replace of a data-bearing type — high-risk, blocked by default. */
  stateful: { address: string; action: string; type: string }[];
  /** destroy/replace of a recreatable type — recorded, not blocked. */
  ephemeral: { address: string; action: string; type: string }[];
}

/** partition a plan's destructive set into stateful (blocked) vs ephemeral. */
export function classifyDestructive(
  destructive: { address: string; action: string }[],
): DestroyClassification {
  const stateful: DestroyClassification["stateful"] = [];
  const ephemeral: DestroyClassification["ephemeral"] = [];
  for (const d of destructive) {
    const type = resourceTypeOf(d.address);
    (STATEFUL_RESOURCE_TYPES.has(type) ? stateful : ephemeral).push({
      ...d,
      type,
    });
  }
  return { stateful, ephemeral };
}

// --- blast-radius scoring -------------------------------------------

export interface BlastRadius {
  tier: BlastTier;
  /** count of resources the plan would create/update/delete/replace. */
  resourceCount: number;
  /** distinct module addresses touched (root resources count as `root`). */
  modules: string[];
}

/**
 * Extract the module address from a resource address: the `module.X[.module.Y]`
 * call path, or `root` for a top-level resource. Strips instance index/key from
 * EVERY segment — a `count`/`for_each` MODULE carries its key on the module
 * segment (`module.net[0]`), so all instances of one module collapse to one
 * address (else a single-module fix would look cross-module). Removing keys
 * first also tolerates a `.` inside a `for_each` string key.
 *   `aws_s3_bucket.b`                  -> `root`
 *   `module.db.aws_db_instance.main`   -> `module.db`
 *   `module.net[0].aws_vpc.main`       -> `module.net`
 *   `module.a.module.b.google_x.y[0]`  -> `module.a.module.b`
 */
export function moduleAddressOf(address: string): string {
  const cleaned = address.replace(/\[[^\]]*\]/g, "");
  const segments = cleaned.split(".");
  // the resource is the final `type.name` pair; anything before is the module path.
  return segments.length <= 2 ? "root" : segments.slice(0, segments.length - 2).join(".");
}

/**
 * Score how much a fix touches, to route large changes through stricter review:
 * 1–2 resources = `low`, 3–10 = `medium`, more than 10 OR spanning more than one
 * module = `high`. A `high` blast radius should force human-in-the-loop
 * regardless of finding severity. 0 changes is `low` (nothing to do).
 */
export function computeBlastRadius(changed: { address: string }[]): BlastRadius {
  const resourceCount = changed.length;
  const modules = [...new Set(changed.map((c) => moduleAddressOf(c.address)))].sort();
  const crossModule = modules.length > 1;
  let tier: BlastTier;
  if (resourceCount > 10 || crossModule) tier = "high";
  else if (resourceCount >= 3) tier = "medium";
  else tier = "low";
  return { tier, resourceCount, modules };
}

// --- plan stability / idempotency -----------------------------------

export interface StabilityResult {
  /** true when a second plan produced the identical change set. */
  stable: boolean;
  reason?: string;
}

/** a normalized signature of a plan's change set (summary counts + sorted
 * address:action pairs) — two plans with the same signature are equivalent. */
function planSignature(s: PlanSummary): string {
  const set = s.changed
    .map((c) => `${c.address}:${c.action}`)
    .sort()
    .join(",");
  return `+${s.add}~${s.change}-${s.destroy}|${set}`;
}

/**
 * Compare two consecutive plans for stability. ArkWarden never `apply`s (it only
 * opens PRs), so a true "no perpetual diff after apply" cannot be proven here —
 * but a fix whose plan is non-deterministic (e.g. `timestamp()`, `uuid()`, an
 * unkeyed `random_*`, or a data source that varies run-to-run) yields a DIFFERENT
 * plan on the second run, and that is a real perpetual-diff smell we can catch
 * without applying. Stable ⇒ the two plans matched; unstable ⇒ report it.
 */
export function comparePlanStability(first: PlanSummary, second: PlanSummary): StabilityResult {
  if (planSignature(first) === planSignature(second)) return { stable: true };
  return {
    stable: false,
    reason:
      `the plan is not deterministic — a second \`terraform plan\` (same state, no apply) produced a ` +
      `different change set (first: +${first.add} ~${first.change} -${first.destroy}; ` +
      `second: +${second.add} ~${second.change} -${second.destroy}). This is a perpetual-diff smell, ` +
      `usually a non-deterministic value in the config (timestamp()/uuid()/unkeyed random_*/a varying data source).`,
  };
}

// --- multi-root plan aggregation -------------------------------------------

export interface RootPlan {
  /** display label for the root ("." for the top-level root). */
  dir: string;
  summary: PlanSummary;
  stable: boolean;
}

export interface AggregatedPlan {
  add: number;
  change: number;
  destroy: number;
  changed: { address: string; action: string }[];
  destructive: { address: string; action: string }[];
  hasDestroyOrReplace: boolean;
  idempotent: boolean;
  moved: { address: string; previousAddress: string | null }[];
}

/**
 * Aggregate per-root plan results into one view: SUM the add/change/destroy
 * counts, UNION the changed + destructive sets (so blast-radius and the
 * destroy-block see every root's effect), and treat the whole run as
 * non-idempotent if ANY root's plan was unstable. Pure. Single-root input passes
 * straight through (identical to the pre-multi-root behaviour).
 */
export function aggregatePlans(roots: RootPlan[]): AggregatedPlan {
  let add = 0;
  let change = 0;
  let destroy = 0;
  let idempotent = true;
  const changed: { address: string; action: string }[] = [];
  const destructive: { address: string; action: string }[] = [];
  const moved: { address: string; previousAddress: string | null }[] = [];
  for (const r of roots) {
    add += r.summary.add;
    change += r.summary.change;
    destroy += r.summary.destroy;
    changed.push(...r.summary.changed);
    destructive.push(...r.summary.destructive);
    moved.push(...r.summary.moved);
    if (!r.stable) idempotent = false;
  }
  return {
    add,
    change,
    destroy,
    changed,
    destructive,
    hasDestroyOrReplace: destructive.length > 0,
    idempotent,
    moved,
  };
}

// --- plan FILE json (`terraform show -json`) --------------------------------

/**
 * The SECOND plan parser, and deliberately not merged with the first.
 *
 * `parseTerraformPlanJson` above reads the machine-readable UI *event stream*
 * (`terraform plan -json`): a sequence of log lines that says what Terraform
 * decided. It answers "how many things change, and are any of them
 * destructive?" — enough for the blast-radius and destroy-block gates.
 *
 * This one reads the plan FILE rendered as JSON (`terraform show -json tfplan`):
 * a single document carrying, per resource, the FULL before and after attribute
 * maps. That is a different question — "did any attribute's VALUE change?" —
 * and it is the input the attribute-fidelity check (G2) and the plan-pair
 * matcher ([[planPairs]]) need. The event stream simply does not contain the
 * values, so no amount of extending the first parser gets us there.
 *
 * Merging them would mean one function with two disjoint input shapes and two
 * disjoint outputs. They stay separate.
 *
 * Shape reference (`format_version` 1.x):
 * https://developer.hashicorp.com/terraform/internals/json-format
 */

/** One entry of the plan file's `resource_changes[]`. */
export interface PlanResourceChange {
  /** full address including module path and instance key. */
  address: string;
  /** set by Terraform when a `moved {}` block relocated this resource. THE
   * observation that distinguishes "moved cleanly" from "nothing happened" —
   * both otherwise present as an empty plan. */
  previousAddress: string | null;
  /** `managed` or `data`. Only managed resources describe infrastructure we own;
   * data sources are reads and never participate in a move. */
  mode: string;
  type: string;
  name: string;
  /** e.g. `["no-op"]`, `["create"]`, `["delete"]`, `["delete","create"]`. */
  actions: string[];
  /** attribute map as it exists in state (null for a create). */
  before: Record<string, unknown> | null;
  /** attribute map as planned (null for a delete). */
  after: Record<string, unknown> | null;
  /** mirror of `after` carrying `true` at every value not known until apply.
   * Ignoring this is the classic way to get plan comparison wrong: a new
   * resource's `id`/`arn` are KNOWN in `before` (they are in state) and UNKNOWN
   * in `after`, so a naive comparison marks every pair as different. */
  afterUnknown: unknown;
  /** mirror of `after` carrying `true` at every value Terraform marks sensitive. An UNREDACTED
   * plan still holds the value in `after`, so anything that quotes a planned value must check it. */
  afterSensitive?: unknown;
}

export interface PlanFile {
  formatVersion: string;
  terraformVersion: string;
  resourceChanges: PlanResourceChange[];
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

/**
 * Parse `terraform show -json <planfile>` output. Tolerant by design: a missing
 * or malformed `resource_changes` yields an empty list rather than throwing, so
 * a caller degrades to "no comparison available" (which the verdict layer
 * reports as unverifiable) instead of failing the run. Malformed JSON is the
 * one hard error — that means we were handed something that is not a plan.
 *
 * The tolerance is bounded, not absolute: `formatVersion` is left `""` when the
 * document carries no `format_version`, and {@link isNoOpPlan} refuses to
 * declare such a document a no-op. Parsing stays lenient; the safety CLAIM does
 * not (#13h(b)).
 */
export function parseTerraformPlanFile(stdout: string): PlanFile {
  const doc = asRecord(JSON.parse(stdout));
  const raw = doc?.resource_changes;
  const resourceChanges: PlanResourceChange[] = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const rc = asRecord(entry);
      if (!rc) continue;
      const change = asRecord(rc.change);
      const actions = Array.isArray(change?.actions) ? change.actions.map(String) : [];
      const address = typeof rc.address === "string" ? rc.address : "";
      if (address === "") continue;
      resourceChanges.push({
        address,
        previousAddress: typeof rc.previous_address === "string" ? rc.previous_address : null,
        mode: typeof rc.mode === "string" ? rc.mode : "managed",
        type: typeof rc.type === "string" ? rc.type : resourceTypeOf(address),
        name: typeof rc.name === "string" ? rc.name : "",
        actions,
        before: asRecord(change?.before),
        after: asRecord(change?.after),
        afterUnknown: change?.after_unknown,
        afterSensitive: change?.after_sensitive,
      });
    }
  }
  return {
    formatVersion: typeof doc?.format_version === "string" ? doc.format_version : "",
    terraformVersion: typeof doc?.terraform_version === "string" ? doc.terraform_version : "",
    resourceChanges,
  };
}

const planDigests = new WeakMap<PlanFile, string>();

/**
 * A digest of everything read from a parsed plan, for a cache key that must change
 * with it: two plans that differ in any change entry never share one. Computed once
 * per parsed plan.
 */
export function planDigest(plan: PlanFile): string {
  let digest = planDigests.get(plan);
  if (digest === undefined) {
    digest = createHash("sha256").update(JSON.stringify(plan.resourceChanges)).digest("hex");
    planDigests.set(plan, digest);
  }
  return digest;
}

/**
 * The O1 pass condition, corrected. The scope doc's "0 add / 0 destroy /
 * 0 replace" is necessary but NOT sufficient: adopting a third-party module
 * frequently forces in-place UPDATES (a `Name` tag, `enable_dns_hostnames`)
 * that satisfy it while plainly not being a no-op. The gate is zero changes of
 * any kind — every managed resource's action is exactly `["no-op"]`.
 *
 * Moves are not an exception to that: a resource relocated by a `moved {}`
 * block still plans as `no-op`, carrying `previous_address`. So a clean refactor
 * passes here, and `movedAddresses` reports which resources moved — the
 * distinction between "moved cleanly" and "the engine did nothing", which an
 * empty plan alone cannot tell you.
 */
export function isNoOpPlan(plan: PlanFile): boolean {
  // FAIL CLOSED on a document we did not actually read as a plan (#13h(b)).
  //
  // `parseTerraformPlanFile` is tolerant by design: a missing or malformed
  // `resource_changes` yields an empty list so a caller degrades to "no
  // comparison available". That tolerance is right for the parser and WRONG
  // here, because this function does not report data — it makes a safety CLAIM,
  // and `every()` over an empty list is `true`. Handed `{}`, a truncated
  // `terraform show` or a future output shape we cannot read, the old code
  // answered "yes, pure no-op" from a plan it had never seen. In the O1 oracle
  // that is a proof passing with zero evidence behind it.
  //
  // `format_version` is the gate because `terraform show -json` always emits it
  // (it is the documented contract version of the output), so its absence means
  // one thing only: this is not `terraform show -json` output. An empty plan
  // that IS one — zero managed resources — still legitimately returns true; the
  // caller distinguishes "no-op" from "moved nothing" via `movedAddresses`.
  if (plan.formatVersion === "") return false;
  return plan.resourceChanges
    .filter((rc) => rc.mode === "managed")
    .every((rc) => rc.actions.length === 1 && rc.actions[0] === "no-op");
}

/** managed resources the plan reports as relocated, with where they came from. */
export function movedAddresses(plan: PlanFile): { address: string; previousAddress: string }[] {
  const out: { address: string; previousAddress: string }[] = [];
  for (const rc of plan.resourceChanges) {
    if (rc.mode !== "managed" || rc.previousAddress === null) continue;
    out.push({ address: rc.address, previousAddress: rc.previousAddress });
  }
  return out;
}

/**
 * The action a plan file's `change.actions` list amounts to, in the vocabulary the
 * event stream uses (`create`, `update`, `delete`, `replace`); undefined when the
 * entry changes no live infrastructure.
 *
 * Terraform spells a replacement as `["delete","create"]` (or `["create","delete"]`
 * under `create_before_destroy`). An action list this does not recognise reads as
 * the worst thing it could be: anything naming `delete` is destructive, so a
 * Terraform that grows a new action never turns a destroy into "nothing".
 */
function changeActionOf(actions: readonly string[]): string | undefined {
  const deletes = actions.includes("delete");
  const creates = actions.includes("create");
  if (deletes && creates) return "replace";
  if (deletes) return "delete";
  if (creates) return "create";
  if (actions.includes("update")) return "update";
  return undefined;
}

/**
 * A {@link PlanSummary} from `terraform show -json` output, the shape the gates
 * already read from the event stream ([[parseTerraformPlanJson]]).
 *
 * The plan FILE is what a credentials job can hand over redacted ([[redactPlan]]),
 * and the event stream is not kept anywhere: this derives the same counts from the
 * file so a verdict reached from a handed-over plan and one reached from a plan run
 * in-process are the same verdict. The totals follow `change_summary`: a replace is
 * one add and one remove. Data sources, reads, no-ops and forgets change no
 * infrastructure and stay out of `changed`; a relocation (`previous_address`) is
 * listed in `moved`, and a resource moved AND edited appears in both, as the stream
 * reports it.
 *
 * It is a parse, not a claim: callers that need the document to BE a plan check
 * `formatVersion` first (an empty one is not `terraform show -json` output).
 */
export function summaryFromPlanFile(plan: PlanFile): PlanSummary {
  let add = 0;
  let change = 0;
  let destroy = 0;
  const changed: PlanSummary["changed"] = [];
  const destructive: PlanSummary["destructive"] = [];
  const moved: PlanSummary["moved"] = [];
  for (const rc of plan.resourceChanges) {
    if (rc.mode !== "managed") continue;
    if (rc.previousAddress !== null) {
      moved.push({ address: rc.address, previousAddress: rc.previousAddress });
    }
    const action = changeActionOf(rc.actions);
    if (action === undefined) continue;
    changed.push({ address: rc.address, action });
    if (action === "create" || action === "replace") add++;
    if (action === "update") change++;
    if (action === "delete" || action === "replace") {
      destroy++;
      destructive.push({ address: rc.address, action });
    }
  }
  return {
    add,
    change,
    destroy,
    changed,
    destructive,
    hasDestroyOrReplace: destructive.length > 0,
    moved,
  };
}
