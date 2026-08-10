import type { TransformEntry, TransformPack } from "#app/mcp/terraform/transformPacks";

/**
 * google 6.x → 7.0 (released October 2025).
 *
 * Transcribed from HashiCorp's own v7 upgrade guide (cited below). The guide is
 * auto-generated from the provider's own change annotations, which makes it
 * unusually literal — so this pack stays literal too, and where the guide gives
 * a replacement it is quoted rather than paraphrased.
 *
 * ⚠️ RESOURCES ONLY, same as the aws pack: `collectResourceArguments` parses
 * `resource` blocks and never `data` blocks, so v7's data-source change
 * (`google_service_account_key.project` removed) is deliberately absent — filed
 * here it could never fire.
 *
 * ⚠️ THE DANGEROUS ONES ARE THE DELETION-PROTECTION DEFAULTS. Three resources
 * gained or flipped a deletion guard in v7 (`google_alloydb_cluster`
 * `deletion_protection` → `true`, `google_secure_source_manager_*`
 * `deletion_policy` → `PREVENT`, `google_project_service` `disable_on_destroy`
 * no longer defaulting to `true`). None of these breaks a plan. They change what
 * `terraform destroy` does to live data — in both directions, which is why the
 * entries say to state the value explicitly rather than to accept the new one.
 *
 * ⚠️ NOT EXHAUSTIVE. `terraform_validate`'s `unknown_arguments` reads the
 * installed v7 schema and names every field this table missed.
 */

const SOURCE =
  "https://registry.terraform.io/providers/hashicorp/google/latest/docs/guides/version_7_upgrade";

/** Whole resources removed in v7, with the replacement the guide names (or null
 *  where it names none). A `moved {}` block cannot carry state between two
 *  different resource types, so every one of these is `state rm` + `import`. */
const REMOVED_RESOURCES: [from: string, to: string | null][] = [
  ["google_beyondcorp_application", "google_beyondcorp_security_gateway_application"],
  ["google_tpu_node", "google_tpu_v2_vm"],
  // The guide's stated reason, verbatim: "This resource is not functional".
  ["google_notebooks_location", null],
];

/** Straight field renames: same meaning, same value, new name. */
const FIELD_RENAMES: [resource: string, from: string, to: string][] = [
  ["google_bigtable_table_iam_binding", "instance", "instance_name"],
  ["google_bigtable_table_iam_member", "instance", "instance_name"],
  ["google_bigtable_table_iam_policy", "instance", "instance_name"],
];

/**
 * Fields deleted with no replacement named by the guide — the fix is to remove
 * the line.
 *
 * Nested paths are kept here rather than split out because the matcher already
 * treats a dotted `from` as a lead to check by hand; what matters is that they
 * are written at their real depth, since a nested field filed as top-level can
 * never match.
 */
const REMOVED_FIELDS: [resource: string, field: string][] = [
  ["google_gke_hub_membership", "description"],
  ["google_memorystore_instance", "allow_fewer_zones_deployment"],
  ["google_redis_cluster", "allow_fewer_zones_deployment"],
  ["google_colab_runtime_template", "post_startup_script_config"],
  ["google_vertex_ai_endpoint", "enable_secure_private_service_connect"],
  ["google_cloud_run_v2_worker_pool", "template.containers.depends_on"],
  ["google_gke_hub_feature_membership", "configmanagement.binauthz"],
  // "now output-only" — it must come OUT of the configuration, so it is a
  // removal from the author's point of view even though the attribute remains.
  ["google_cloudfunctions2_function", "service_config.service"],
];

/** Fields that became REQUIRED in v7 — absent, `plan` fails. */
const NEWLY_REQUIRED: [resource: string, field: string][] = [
  ["google_network_services_lb_traffic_extension", "load_balancing_scheme"],
  ["google_vertex_ai_index", "metadata"],
  ["google_cloudfunctions2_function", "event_trigger.event_type"],
];

/**
 * Defaults that changed or were withdrawn. Filed as `argument_required` because
 * that kind's trigger is ABSENCE — which is exactly the configuration at risk: a
 * resource that never stated the value and silently inherits a different one
 * after the upgrade. A config that already states it explicitly is unaffected
 * and correctly reports nothing.
 */
const DEFAULT_CHANGES: [resource: string, field: string, change: string][] = [
  [
    "google_alloydb_cluster",
    "deletion_protection",
    "⚠️ NEW GUARD. v7 adds `deletion_protection`, defaulting to `true`. A cluster that could be torn down by `terraform destroy` under v6 now refuses to be. That is the safer default and it will break a teardown pipeline that relied on the old behaviour — decide which you want and write it down.",
  ],
  [
    "google_secure_source_manager_instance",
    "deletion_policy",
    "⚠️ DEFAULT FLIPPED to `PREVENT`. Under v6 a destroy removed the instance; under v7 the same configuration blocks it. Set `deletion_policy` explicitly.",
  ],
  [
    "google_secure_source_manager_repository",
    "deletion_policy",
    "⚠️ DEFAULT FLIPPED to `PREVENT`. Same as the instance: state it explicitly rather than inheriting the new default.",
  ],
  [
    "google_project_service",
    "disable_on_destroy",
    "⚠️ DEFAULT WITHDRAWN, IN THE DANGEROUS DIRECTION. `disable_on_destroy` no longer defaults to `true`. A configuration that relied on the default to turn an API back off on destroy will now LEAVE IT ENABLED — services stay on (and billable) after the resource is gone, with nothing in the plan to say so.",
  ],
  [
    "google_bigquery_table",
    "view.use_legacy_sql",
    "`view.use_legacy_sql` no longer has a default value in v7. A view that relied on the default must now state which SQL dialect it uses — and the two dialects are not interchangeable.",
  ],
  [
    "google_compute_instance_template",
    "disk.type",
    "v7 stops applying provider defaults to `disk.type`, `disk.mode` and `disk.interface`. A template that omitted them was getting values from the provider; now it gets whatever the API defaults to. Disk type changes on an instance template force a new template — check the plan.",
  ],
  [
    "google_compute_region_instance_template",
    "disk.type",
    "Same as `google_compute_instance_template`: `disk.type`, `disk.mode` and `disk.interface` no longer take provider defaults.",
  ],
  [
    "google_artifact_registry_repository",
    "public_repository",
    "v7 removed the default values on the `public_repository` fields. A remote repository that relied on them must now state them.",
  ],
];

function entry(e: TransformEntry): TransformEntry {
  return e;
}

const ENTRIES: TransformEntry[] = [
  // ── provider-level ──────────────────────────────────────────────────────
  entry({
    id: "google.6-7.import-format-strict",
    kind: "provider_setting",
    resource_type: null,
    from: "lenient `terraform import` ids",
    to: "documented import format, exactly",
    state_move: "manual_import",
    forces_replacement: false,
    value_change:
      "v7 validates import ids strictly: every id supplied to `terraform import` must match the documented format exactly. An import script or `import {}` block that worked under v6 with a short or differently-punctuated id will now fail.",
    note: "Check any import blocks and CI import scripts against the resource's documented format before upgrading. This fails loudly, so it is an interruption rather than a hazard.",
  }),
  entry({
    id: "google.6-7.google_storage_notification.topic-format",
    kind: "provider_setting",
    resource_type: null,
    from: "google_storage_notification.topic (short name)",
    to: "google_storage_notification.topic (projects/{{project}}/topics/{{topic}})",
    state_move: "auto",
    forces_replacement: false,
    value_change:
      "⚠️ `google_storage_notification` moved to the Plugin Framework and its `topic` now takes the FULLY-QUALIFIED form `projects/{{project}}/topics/{{topic}}`. A short topic name that was accepted under v6 changes the resource's stored value — expect a diff, and check it is a diff and not a recreate before applying.",
    note: "Filed as a provider-level note because the field was neither renamed nor removed: only the accepted value format changed, which no schema check surfaces.",
  }),
  entry({
    id: "google.6-7.google_storage_bucket.retention_period-type",
    kind: "provider_setting",
    resource_type: null,
    from: "google_storage_bucket retention_period (number)",
    to: "google_storage_bucket retention_period (string)",
    state_move: "auto",
    forces_replacement: false,
    value_change:
      "`retention_period` changed from an integer to a string type. Only affects buckets that set a retention policy; those must quote the value. This fails at plan time rather than silently, so it is loud.",
    note: "Filed at provider level because the field is nested inside `retention_policy` and only a minority of buckets set it — a per-resource entry would flag every bucket in the repo.",
  }),

  // ── whole-resource replacements (state must be moved by hand) ───────────
  ...REMOVED_RESOURCES.map(([from, to]) =>
    entry({
      id: `google.6-7.resource.${from}`,
      kind: to ? "resource_renamed" : "resource_removed",
      resource_type: from,
      from,
      to,
      state_move: "manual_import",
      forces_replacement: true,
      note: to
        ? `\`${from}\` was removed in v7. Migrate to \`${to}\`: the schemas differ, so this is \`terraform state rm\` + \`terraform import\`, NOT a rename and NOT a \`moved {}\` block.`
        : `\`${from}\` was removed in v7 with no replacement — the guide's stated reason is that the resource is not functional. Delete the configuration and drop the state entry.`,
    }),
  ),

  // ── field renames ───────────────────────────────────────────────────────
  ...FIELD_RENAMES.map(([resource, from, to]) =>
    entry({
      id: `google.6-7.field.${resource}.${from}`,
      kind: "argument_renamed",
      resource_type: resource,
      from,
      to,
      state_move: "auto",
      forces_replacement: false,
      note: `Renamed in v7: \`${from}\` → \`${to}\`. Same meaning and same value — a plan after the edit should show no change.`,
    }),
  ),

  // ── the one rename that changes what the resource manages ───────────────
  entry({
    id: "google.6-7.field.google_compute_subnetwork.enable_flow_logs",
    kind: "argument_renamed",
    resource_type: "google_compute_subnetwork",
    from: "enable_flow_logs",
    to: "log_config",
    state_move: "auto",
    forces_replacement: false,
    value_change:
      "⚠️ NOT A RENAME. `enable_flow_logs` was a boolean; `log_config` is a block carrying the sampling rate, aggregation interval and metadata settings. Deleting the boolean without adding the block turns VPC flow logs OFF on a live subnet — and flow logs are frequently the evidence a security control depends on, so the loss is silent until someone needs the data.",
    note: "`enable_flow_logs` was removed in v7 in favour of `log_config`. Add the block explicitly rather than relying on the removal to preserve logging.",
  }),

  // ── deletions ───────────────────────────────────────────────────────────
  ...REMOVED_FIELDS.map(([resource, field]) =>
    entry({
      id: `google.6-7.field.${resource}.${field}`,
      kind: "argument_removed",
      resource_type: resource,
      from: field,
      to: null,
      state_move: "auto",
      forces_replacement: false,
      note: field.includes(".")
        ? `\`${field}\` was removed from \`${resource}\` in v7. It lives inside a nested block, so the scanner cannot confirm it for you — open the block and check.`
        : `\`${field}\` was removed from \`${resource}\` in v7 with no replacement named by the guide. Delete the line.`,
    }),
  ),

  // ── newly required ──────────────────────────────────────────────────────
  ...NEWLY_REQUIRED.map(([resource, field]) =>
    entry({
      id: `google.6-7.required.${resource}.${field}`,
      kind: "argument_required",
      resource_type: resource,
      from: field,
      to: null,
      state_move: "auto",
      forces_replacement: false,
      note: `\`${field}\` is required on \`${resource}\` in v7. A configuration without it will not plan.`,
    }),
  ),

  // ── defaults that changed underneath you ────────────────────────────────
  ...DEFAULT_CHANGES.map(([resource, field, change]) =>
    entry({
      id: `google.6-7.default.${resource}.${field}`,
      kind: "argument_required",
      resource_type: resource,
      from: field,
      to: null,
      state_move: "auto",
      forces_replacement: false,
      value_change: change,
      note: `State \`${field}\` explicitly on \`${resource}\` before upgrading, so the plan reflects a decision rather than a changed default.`,
    }),
  ),
];

export const GOOGLE_6_TO_7: TransformPack = {
  provider: "google",
  from_major: 6,
  to_major: 7,
  version: "2026.08",
  source: SOURCE,
  exhaustive: false,
  entries: ENTRIES,
};
