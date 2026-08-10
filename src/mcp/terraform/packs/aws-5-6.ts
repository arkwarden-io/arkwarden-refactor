import type { TransformEntry, TransformPack } from "#app/mcp/terraform/transformPacks";

/**
 * aws 5.x → 6.0 (released June 2025).
 *
 * Transcribed from HashiCorp's own v6 upgrade guide (cited below). Nothing here
 * is inferred: where the guide names a replacement, this pack names the same
 * one; where it does not, this pack says the argument was removed and stops.
 *
 * ⚠️ RESOURCES ONLY. `collectResourceArguments` parses `resource` blocks; it
 * never sees `data` blocks. v6 changed a great many DATA SOURCES too
 * (`aws_region.name` → `region`, the `aws_s3_bucket` data source's `region` →
 * `bucket_region`, `aws_identitystore_*.filter`, `aws_vpc_peering_connection`,
 * `aws_servicequotas_templates`…). Every one of those is deliberately ABSENT:
 * filed here they would be dead entries that can never fire, which reads as
 * coverage while detecting nothing — the trap the azurerm pack documents.
 *
 * ⚠️ THE INTERESTING PART OF THIS UPGRADE IS `region`. v6's headline feature —
 * a top-level `region` argument on nearly every resource — collided with the
 * handful of resources that already had an argument called `region` meaning
 * something else entirely. Those were renamed. Leaving the old line in place
 * does NOT error: `region` is now a perfectly valid argument that instead
 * declares which region the resource is MANAGED IN. So an untouched
 * `aws_config_aggregate_authorization` silently stops authorizing the region it
 * named and starts being managed in it. validate stays green, plan stays green,
 * no scanner fires. That family is the reason this pack exists.
 *
 * ⚠️ NOT EXHAUSTIVE. v6 changed well over a hundred resources.
 * `terraform_validate`'s `unknown_arguments` reads the installed v6 schema and
 * names every argument this table missed.
 */

const SOURCE =
  "https://registry.terraform.io/providers/hashicorp/aws/latest/docs/guides/version-6-upgrade";

/**
 * Resources REMOVED in v6, with no replacement resource of any kind — the
 * underlying AWS services reached end of life.
 *
 * The type no longer exists in the provider, so the state entry cannot be
 * refreshed, moved or imported anywhere: it has to be dropped with
 * `terraform state rm` and the configuration deleted. There is nothing to
 * migrate TO, which is why `to` is null rather than a guess.
 */
const REMOVED_RESOURCES: string[] = [
  // OpsWorks Stacks reached End of Life — the guide's full list, verbatim.
  "aws_opsworks_application",
  "aws_opsworks_custom_layer",
  "aws_opsworks_ecs_cluster_layer",
  "aws_opsworks_ganglia_layer",
  "aws_opsworks_haproxy_layer",
  "aws_opsworks_instance",
  "aws_opsworks_java_app_layer",
  "aws_opsworks_memcached_layer",
  "aws_opsworks_mysql_layer",
  "aws_opsworks_nodejs_app_layer",
  "aws_opsworks_permission",
  "aws_opsworks_php_app_layer",
  "aws_opsworks_rails_app_layer",
  "aws_opsworks_rds_db_instance",
  "aws_opsworks_stack",
  "aws_opsworks_static_web_layer",
  "aws_opsworks_user_profile",
  // Amazon SimpleDB support removed.
  "aws_simpledb_domain",
  // Amazon WorkLink support removed.
  "aws_worklink_fleet",
  "aws_worklink_website_certificate_authority_association",
];

/**
 * The `region` collision family: an argument that meant one thing in v5 and,
 * left untouched, means something completely different in v6.
 *
 * Every one of these is a `value_change`, never a plain rename, because the old
 * name still parses. This is the `disable_bgp_route_propagation` failure mode at
 * provider scale.
 */
const REGION_COLLISIONS: [resource: string, from: string, to: string, meant: string][] = [
  [
    "aws_cloudformation_stack_set_instance",
    "region",
    "stack_set_instance_region",
    "the region the stack set instance is created in",
  ],
  [
    "aws_config_aggregate_authorization",
    "region",
    "authorized_aws_region",
    "the region being authorized to aggregate Config data",
  ],
  [
    "aws_dx_hosted_connection",
    "region",
    "connection_region",
    "the region of the Direct Connect hosted connection",
  ],
  [
    "aws_servicequotas_template",
    "region",
    "aws_region",
    "the region the service-quota template applies to",
  ],
];

/** Straight argument renames: same meaning, same value, new name. */
const ARGUMENT_RENAMES: [resource: string, from: string, to: string][] = [
  ["aws_batch_compute_environment", "compute_environment_name", "name"],
  ["aws_batch_compute_environment", "compute_environment_name_prefix", "name_prefix"],
  ["aws_dx_gateway_association", "vpn_gateway_id", "associated_gateway_id"],
  ["aws_sagemaker_notebook_instance", "accelerator_types", "instance_type"],
  ["aws_flow_log", "log_group_name", "log_destination"],
];

/**
 * Arguments deleted outright — the guide names no replacement, so neither do we.
 * The fix is to remove the line.
 *
 * ⚠️ Nothing COMPUTED belongs here. `aws_opensearch_domain.kibana_endpoint` and
 * `aws_cloudfront_response_headers_policy.etag` were also removed/made read-only
 * in v6, but they are attributes — they never appear as arguments in a `resource`
 * block, so an entry for either could never match.
 */
const REMOVED_ARGUMENTS: [resource: string, arg: string][] = [
  ["aws_api_gateway_account", "reset_on_delete"],
  ["aws_ecs_task_definition", "inference_accelerator"],
  ["aws_launch_template", "elastic_gpu_specifications"],
  ["aws_launch_template", "elastic_inference_accelerator"],
  ["aws_spot_instance_request", "block_duration_minutes"],
  ["aws_redshift_cluster", "snapshot_copy"],
  ["aws_redshift_cluster", "logging"],
  ["aws_guardduty_organization_configuration", "auto_enable"],
];

/** Arguments that became REQUIRED in v6 — absent, `plan` fails. */
const NEWLY_REQUIRED: [resource: string, arg: string][] = [
  ["aws_cur_report_definition", "s3_prefix"],
  ["aws_guardduty_organization_configuration", "auto_enable_organization_members"],
];

function entry(e: TransformEntry): TransformEntry {
  return e;
}

const ENTRIES: TransformEntry[] = [
  // ── provider block ──────────────────────────────────────────────────────
  entry({
    id: "aws.5-6.provider-region-argument",
    kind: "provider_setting",
    resource_type: null,
    from: "provider alias per region",
    to: "region (per resource)",
    state_move: "auto",
    forces_replacement: false,
    value_change:
      "⚠️ `region` is now a valid argument on nearly every resource, so a pre-existing `region = …` line that used to mean something else NO LONGER ERRORS — it silently becomes “manage this resource in that region”. Audit every `region` argument in the repo against the rename list below before upgrading; the compiler cannot help you here.",
    note: "v6 adds `region` to most resources, so cross-region infrastructure no longer needs a provider alias per region. The upside comes with the collision above.",
  }),
  entry({
    id: "aws.5-6.provider-endpoints-removed",
    kind: "provider_setting",
    resource_type: null,
    from: "endpoints.opsworks / endpoints.simpledb / endpoints.sdb / endpoints.worklink",
    to: null,
    state_move: "auto",
    forces_replacement: false,
    note: "These custom-endpoint overrides were removed from the provider block along with the services themselves (OpsWorks Stacks EOL, SimpleDB and WorkLink support removed). Delete the lines.",
  }),
  entry({
    id: "aws.5-6.nullable-boolean-validation",
    kind: "provider_setting",
    resource_type: null,
    from: "nullable boolean accepting 0 / 1",
    to: 'nullable boolean accepting "" / true / false',
    state_move: "auto",
    forces_replacement: false,
    value_change:
      'A nullable boolean now accepts only `""`, `true` or `false`. `0` and `1` are rejected. Affects `aws_accessanalyzer_archive_rule.filter.exists`, `aws_alb_target_group.preserve_client_ip`, `aws_lb_target_group.preserve_client_ip`, `aws_cloudtrail_event_data_store.suspend`, `aws_ec2_spot_instance_fleet.terminate_instances_on_delete`, `aws_elasticache_cluster.auto_minor_version_upgrade`, `aws_elasticache_replication_group.at_rest_encryption_enabled` / `.auto_minor_version_upgrade`, the `imagebuilder` / `launch_template` EBS and network-interface booleans, and `aws_mq_broker.logs.audit`.',
    note: "Replace any `0` / `1` used as a nullable boolean with `false` / `true`. This fails at plan time, so it is loud rather than dangerous.",
  }),
  entry({
    id: "aws.5-6.aws_instance.user_data-clear-text",
    kind: "provider_setting",
    resource_type: null,
    from: "aws_instance.user_data (hashed in state)",
    to: "aws_instance.user_data (clear text in state)",
    state_move: "auto",
    forces_replacement: false,
    value_change:
      "⚠️ `aws_instance.user_data` no longer applies hashing and is now stored in CLEAR TEXT. Anything secret that a v5 config put in user_data — and was hidden behind a hash in state — is now readable to anyone who can read the state file. Check the backend's access controls before upgrading, and move real secrets out of user_data.",
    note: "Filed as a provider-level note because the argument was neither renamed nor removed — only how its value is stored changed, which no schema check can surface.",
  }),

  // ── resources deleted with the service ──────────────────────────────────
  ...REMOVED_RESOURCES.map((from) =>
    entry({
      id: `aws.5-6.resource.${from}`,
      kind: "resource_removed",
      resource_type: from,
      from,
      to: null,
      state_move: "manual_import",
      forces_replacement: true,
      note: `\`${from}\` was removed in v6 — the underlying AWS service reached end of life, so there is no replacement resource. Drop the state entry with \`terraform state rm\` and delete the configuration; there is nothing to migrate to.`,
    }),
  ),

  // ── the region collision ────────────────────────────────────────────────
  ...REGION_COLLISIONS.map(([resource, from, to, meant]) =>
    entry({
      id: `aws.5-6.arg.${resource}.${from}`,
      kind: "argument_renamed",
      resource_type: resource,
      from,
      to,
      state_move: "auto",
      forces_replacement: false,
      value_change: `⚠️ NOT A SAFE RENAME TO SKIP. In v5, \`${from}\` on this resource meant ${meant}. In v6 that name is taken by the new provider-level region override, so the old meaning moved to \`${to}\`. Leaving the line untouched still PARSES and still PLANS — it just quietly means something else. Copy the value to \`${to}\`.`,
      note: `Renamed in v6 because of the new per-resource \`region\` argument: \`${from}\` → \`${to}\`.`,
    }),
  ),

  // ── straight renames ────────────────────────────────────────────────────
  ...ARGUMENT_RENAMES.map(([resource, from, to]) =>
    entry({
      id: `aws.5-6.arg.${resource}.${from}`,
      kind: "argument_renamed",
      resource_type: resource,
      from,
      to,
      state_move: "auto",
      forces_replacement: false,
      note: `Renamed in v6: \`${from}\` → \`${to}\`.`,
    }),
  ),

  // ── renames where the VALUE has to change too ───────────────────────────
  entry({
    id: "aws.5-6.arg.aws_eip.vpc",
    kind: "argument_renamed",
    resource_type: "aws_eip",
    from: "vpc",
    to: "domain",
    state_move: "auto",
    forces_replacement: false,
    value_change:
      '⚠️ THE TYPE CHANGES. `vpc` was a boolean; `domain` is a string. `vpc = true` becomes `domain = "vpc"`. Writing `domain = true` will not plan.',
    note: "`vpc` was removed in v6 in favour of `domain`.",
  }),
  entry({
    id: "aws.5-6.arg.aws_ssm_association.instance_id",
    kind: "argument_renamed",
    resource_type: "aws_ssm_association",
    from: "instance_id",
    to: "targets",
    state_move: "auto",
    forces_replacement: false,
    value_change:
      '⚠️ NOT A RENAME. `instance_id` was a single id; `targets` is a block taking a key and a list of values — `targets { key = "InstanceIds", values = [<id>] }`. Copying the bare id across will not plan.',
    note: "`instance_id` was removed in v6; associations are expressed through `targets`.",
  }),
  entry({
    id: "aws.5-6.arg.aws_batch_job_queue.compute_environments",
    kind: "argument_renamed",
    resource_type: "aws_batch_job_queue",
    from: "compute_environments",
    to: "compute_environment_order",
    state_move: "auto",
    forces_replacement: false,
    value_change:
      "⚠️ NOT A RENAME. `compute_environments` was an ordered list of ARNs; `compute_environment_order` is a set of blocks, each carrying an explicit `order` and `compute_environment`. The ordering that was implicit in the list must now be written out — get it wrong and jobs schedule onto the wrong environment first.",
    note: "`compute_environments` was removed in v6 in favour of `compute_environment_order` blocks.",
  }),
  entry({
    id: "aws.5-6.arg.aws_eks_addon.resolve_conflicts",
    kind: "argument_renamed",
    resource_type: "aws_eks_addon",
    from: "resolve_conflicts",
    to: "resolve_conflicts_on_create",
    state_move: "auto",
    forces_replacement: false,
    value_change:
      "⚠️ ONE ARGUMENT BECAME TWO. v6 splits `resolve_conflicts` into `resolve_conflicts_on_create` and `resolve_conflicts_on_update`. Setting only the first leaves UPDATE behaviour at the provider default, which is not necessarily what the single v5 value did — decide both explicitly.",
    note: "`resolve_conflicts` was removed in v6; use `resolve_conflicts_on_create` and `resolve_conflicts_on_update`.",
  }),
  entry({
    id: "aws.5-6.arg.aws_instance.cpu_core_count",
    kind: "argument_renamed",
    resource_type: "aws_instance",
    from: "cpu_core_count",
    to: "cpu_options.core_count",
    state_move: "auto",
    forces_replacement: false,
    value_change:
      "Moved INTO a block: `cpu_core_count` and `cpu_threads_per_core` were removed and now live inside `cpu_options { core_count = …, threads_per_core = … }`.",
    note: "Removed in v6 in favour of the `cpu_options` block. Changing an instance's CPU options is a stop/start operation on a live instance — check the plan before applying.",
  }),
  entry({
    id: "aws.5-6.arg.aws_dms_endpoint.s3_settings",
    kind: "argument_renamed",
    resource_type: "aws_dms_endpoint",
    from: "s3_settings",
    to: "aws_dms_s3_endpoint",
    state_move: "manual_import",
    forces_replacement: true,
    value_change:
      "⚠️ THE BLOCK BECAME A SEPARATE RESOURCE. `s3_settings` was removed from `aws_dms_endpoint`; the guide directs you to the `aws_dms_s3_endpoint` resource. That is a different resource type, so state cannot follow with a `moved {}` block.",
    note: "Migrating an S3 DMS endpoint means creating `aws_dms_s3_endpoint` and reconciling state by hand (`state rm` + `import`). Do not ship the config edit alone.",
  }),
  entry({
    id: "aws.5-6.arg.aws_api_gateway_deployment.stage_name",
    kind: "argument_renamed",
    resource_type: "aws_api_gateway_deployment",
    from: "stage_name",
    to: "aws_api_gateway_stage",
    state_move: "manual_import",
    forces_replacement: true,
    value_change:
      "⚠️ THE STAGE BECAME A SEPARATE RESOURCE. v6 removed `stage_name`, `stage_description`, `canary_settings`, `invoke_url` and `execution_arn` from `aws_api_gateway_deployment`; the guide directs you to the `aws_api_gateway_stage` resource. Anything referencing `.invoke_url` or `.execution_arn` off the deployment must be repointed at the stage.",
    note: "Create `aws_api_gateway_stage` and import the existing stage rather than letting the deployment recreate it — a destroyed and recreated stage takes the API's live URL with it.",
  }),

  // ── deletions ───────────────────────────────────────────────────────────
  ...REMOVED_ARGUMENTS.map(([resource, arg]) =>
    entry({
      id: `aws.5-6.arg.${resource}.${arg}`,
      kind: "argument_removed",
      resource_type: resource,
      from: arg,
      to: null,
      state_move: "auto",
      forces_replacement: false,
      note: `\`${arg}\` was removed from \`${resource}\` in v6 and the guide names no in-place replacement. Delete the line, then check the guide before assuming the capability is gone rather than relocated.`,
    }),
  ),

  // ── newly required ──────────────────────────────────────────────────────
  ...NEWLY_REQUIRED.map(([resource, arg]) =>
    entry({
      id: `aws.5-6.required.${resource}.${arg}`,
      kind: "argument_required",
      resource_type: resource,
      from: arg,
      to: null,
      state_move: "auto",
      forces_replacement: false,
      note: `\`${arg}\` is required on \`${resource}\` in v6. A configuration without it will not plan.`,
    }),
  ),

  // ── default changes: silent, and one of them touches data at rest ───────
  entry({
    id: "aws.5-6.default.aws_redshift_cluster.encrypted",
    kind: "argument_required",
    resource_type: "aws_redshift_cluster",
    from: "encrypted",
    to: null,
    state_move: "auto",
    forces_replacement: false,
    value_change:
      "⚠️ THE DEFAULT FLIPPED. `encrypted` now defaults to `true`. A v5 cluster that never stated it was unencrypted; after the upgrade the same configuration asks for an encrypted cluster. State it EXPLICITLY before upgrading so the plan says what you meant, and read the plan carefully — changing encryption on a live Redshift cluster is a data migration, not a flag.",
    note: "Set `encrypted` explicitly rather than relying on the default, in either direction.",
  }),
  entry({
    id: "aws.5-6.default.aws_redshift_cluster.publicly_accessible",
    kind: "argument_required",
    resource_type: "aws_redshift_cluster",
    from: "publicly_accessible",
    to: null,
    state_move: "auto",
    forces_replacement: false,
    value_change:
      "⚠️ THE DEFAULT FLIPPED. `publicly_accessible` now defaults to `false`. A v5 cluster that relied on the old default and was reachable from the internet will be made private by the next apply — correct for security, and an outage if something outside the VPC depends on it. State it explicitly.",
    note: "Set `publicly_accessible` explicitly before upgrading.",
  }),
  entry({
    id: "aws.5-6.default.aws_elasticache_replication_group.auth_token_update_strategy",
    kind: "argument_required",
    resource_type: "aws_elasticache_replication_group",
    from: "auth_token_update_strategy",
    to: null,
    state_move: "auto",
    forces_replacement: false,
    value_change:
      "`auth_token_update_strategy` no longer has a default value in v6. Configurations that relied on the default must now state the strategy.",
    note: "Set it explicitly; the guide does not carry the old default forward.",
  }),
];

export const AWS_5_TO_6: TransformPack = {
  provider: "aws",
  from_major: 5,
  to_major: 6,
  version: "2026.08",
  source: SOURCE,
  exhaustive: false,
  entries: ENTRIES,
};
