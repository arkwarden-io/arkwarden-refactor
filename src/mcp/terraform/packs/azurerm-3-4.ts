import type { TransformEntry, TransformPack } from "#app/mcp/terraform/transformPacks";

/**
 * azurerm 3.x → 4.0.
 *
 * Transcribed from HashiCorp's own v4.0 upgrade guide (cited below). Everything
 * here is a documented upstream breaking change — nothing is inferred from the
 * schema or guessed from a naming pattern, even where v4's renames are visibly
 * systematic (`enable_x` → `x_enabled`). Guessing the rest of that family would
 * be indistinguishable, to a reader, from the entries that were actually
 * verified, and an entry nobody checked is exactly the kind of confident-wrong
 * claim this product exists to refuse.
 *
 * ⚠️ NOT EXHAUSTIVE. v4 removed ~70 resources and changed arguments on well over
 * a hundred. This pack carries the ones most likely to appear in real Terraform
 * and, above all, the ones whose migration MOVES STATE — because those are the
 * ones where getting it wrong destroys data rather than failing a build. For
 * completeness, `terraform_validate`'s `unknown_arguments` reads the installed
 * v4 schema and will name every argument this table missed.
 */

const SOURCE =
  "https://registry.terraform.io/providers/hashicorp/azurerm/latest/docs/guides/4.0-upgrade-guide";

/** `azurerm_<old>` → `azurerm_<new>` where the whole resource TYPE changed.
 *
 *  Every one of these is `manual_import`. A `moved {}` block cannot carry state
 *  between two different resource types — it moves an address, not a schema — so
 *  the only correct path is `terraform state rm` + `terraform import` against the
 *  new type. Ship this as a config edit alone and the apply destroys the live
 *  database and creates an empty one. */
const REMOVED_RESOURCES: [from: string, to: string | null][] = [
  ["azurerm_sql_server", "azurerm_mssql_server"],
  ["azurerm_sql_database", "azurerm_mssql_database"],
  ["azurerm_sql_firewall_rule", "azurerm_mssql_firewall_rule"],
  ["azurerm_sql_failover_group", "azurerm_mssql_failover_group"],
  ["azurerm_sql_virtual_network_rule", "azurerm_mssql_virtual_network_rule"],
  ["azurerm_sql_managed_instance", "azurerm_mssql_managed_instance"],
  ["azurerm_sql_managed_database", "azurerm_mssql_managed_database"],
  ["azurerm_mysql_server", "azurerm_mysql_flexible_server"],
  ["azurerm_mysql_database", "azurerm_mysql_flexible_database"],
  ["azurerm_mysql_configuration", "azurerm_mysql_flexible_server_configuration"],
  ["azurerm_mysql_firewall_rule", "azurerm_mysql_flexible_server_firewall_rule"],
  ["azurerm_mariadb_server", "azurerm_mysql_flexible_server"],
  ["azurerm_mariadb_database", "azurerm_mysql_flexible_database"],
  ["azurerm_mariadb_configuration", "azurerm_mysql_flexible_server_configuration"],
  ["azurerm_mariadb_firewall_rule", "azurerm_mysql_flexible_server_firewall_rule"],
  ["azurerm_template_deployment", "azurerm_resource_group_template_deployment"],
  [
    "azurerm_monitor_action_rule_action_group",
    "azurerm_monitor_alert_processing_rule_action_group",
  ],
  ["azurerm_monitor_action_rule_suppression", "azurerm_monitor_alert_processing_rule_suppression"],
  // Removed outright — the guide names no replacement resource, so neither do we.
  ["azurerm_monitor_log_profile", null],
];

/** Straight top-level argument renames: same meaning, same value, new name. */
const ARGUMENT_RENAMES: [resource: string, from: string, to: string][] = [
  ["azurerm_storage_account", "enable_https_traffic_only", "https_traffic_only_enabled"],
  ["azurerm_network_interface", "enable_accelerated_networking", "accelerated_networking_enabled"],
  ["azurerm_network_interface", "enable_ip_forwarding", "ip_forwarding_enabled"],
  ["azurerm_redis_cache", "enable_non_ssl_port", "non_ssl_port_enabled"],
  ["azurerm_kubernetes_cluster", "automatic_channel_upgrade", "automatic_upgrade_channel"],
  ["azurerm_kubernetes_cluster", "node_os_channel_upgrade", "node_os_upgrade_channel"],
  ["azurerm_kubernetes_cluster_node_pool", "enable_auto_scaling", "auto_scaling_enabled"],
  ["azurerm_kubernetes_cluster_node_pool", "enable_node_public_ip", "node_public_ip_enabled"],
  ["azurerm_kubernetes_cluster_node_pool", "enable_host_encryption", "host_encryption_enabled"],
  [
    "azurerm_cosmosdb_account",
    "enable_multiple_write_locations",
    "multiple_write_locations_enabled",
  ],
  ["azurerm_cosmosdb_account", "enable_free_tier", "free_tier_enabled"],
  ["azurerm_cosmosdb_account", "enable_automatic_failover", "automatic_failover_enabled"],
  ["azurerm_servicebus_queue", "enable_batched_operations", "batched_operations_enabled"],
  ["azurerm_servicebus_queue", "enable_express", "express_enabled"],
  ["azurerm_servicebus_queue", "enable_partitioning", "partitioning_enabled"],
  ["azurerm_servicebus_topic", "enable_batched_operations", "batched_operations_enabled"],
  ["azurerm_servicebus_topic", "enable_express", "express_enabled"],
  ["azurerm_servicebus_topic", "enable_partitioning", "partitioning_enabled"],
  ["azurerm_servicebus_subscription", "enable_batched_operations", "batched_operations_enabled"],
  ["azurerm_managed_application", "parameters", "parameter_values"],
  ["azurerm_sentinel_automation_rule", "condition", "condition_json"],
  [
    "azurerm_machine_learning_workspace",
    "public_access_behind_virtual_network_enabled",
    "public_network_access_enabled",
  ],
];

/** Renames inside a nested block. The parser sees top-level argument names only,
 *  so these can never be `confirmed` — they are reported as leads to check by
 *  hand, which is why they are kept separate rather than mixed in above.
 *
 *  ⚠️ Filing a nested argument as top-level makes the entry DEAD, not merely
 *  imprecise: the matcher tests membership of the depth-0 name list, which a
 *  nested argument never appears in. `network_interface.is_primary` was written
 *  as bare `is_primary` in the first cut and could never have fired. */
const NESTED_RENAMES: [resource: string, from: string, to: string][] = [
  [
    "azurerm_kubernetes_cluster",
    "default_node_pool.enable_auto_scaling",
    "default_node_pool.auto_scaling_enabled",
  ],
  [
    "azurerm_kubernetes_cluster",
    "default_node_pool.enable_node_public_ip",
    "default_node_pool.node_public_ip_enabled",
  ],
  [
    "azurerm_kubernetes_cluster",
    "default_node_pool.enable_host_encryption",
    "default_node_pool.host_encryption_enabled",
  ],
  [
    "azurerm_redis_cache",
    "redis_configuration.enable_authentication",
    "redis_configuration.authentication_enabled",
  ],
];

/** Arguments removed from inside a nested block. Same depth-0 caveat as above. */
const NESTED_REMOVED: [resource: string, arg: string][] = [
  ["azurerm_site_recovery_replicated_vm", "network_interface.is_primary"],
];

/**
 * Arguments deleted with no replacement — the fix is to remove the line.
 *
 * ⚠️ Everything here must be a genuine deletion. An argument that was removed
 * *in favour of* another one belongs above as a rename with a `value_change`:
 * telling someone to delete `soap_pass_through` rather than write
 * `api_type = "soap"` silently converts their SOAP API to HTTP. Two entries in
 * the first cut of this pack were misfiled that way.
 *
 * ⚠️ Nothing COMPUTED belongs here either. `azurerm_cosmosdb_account.connection_strings`
 * was removed in v4, but it is a read-only attribute — it never appears as an
 * argument in a `resource` block, so an entry for it can never match. It would
 * have looked like coverage of a real breakage (`…account.x.connection_strings[0]`
 * in an expression elsewhere) while detecting nothing.
 */
const REMOVED_ARGUMENTS: [resource: string, arg: string][] = [
  ["azurerm_kubernetes_cluster", "enable_pod_security_policy"],
  ["azurerm_kubernetes_cluster", "custom_ca_trust_enabled"],
  ["azurerm_kubernetes_cluster", "message_of_the_day"],
  ["azurerm_kubernetes_cluster_node_pool", "custom_ca_trust_enabled"],
  ["azurerm_kubernetes_cluster_node_pool", "message_of_the_day"],
  ["azurerm_storage_share_directory", "storage_account_name"],
  ["azurerm_storage_table_entity", "storage_account_name"],
  ["azurerm_dev_test_lab", "storage_type"],
  ["azurerm_machine_learning_compute_instance", "location"],
];

/** Arguments that became REQUIRED in v4 — absent, `plan` fails. */
const NEWLY_REQUIRED: [resource: string, arg: string][] = [
  ["azurerm_virtual_network_gateway_connection", "shared_key"],
  ["azurerm_dashboard_grafana", "grafana_major_version"],
  ["azurerm_monitor_activity_log_alert", "location"],
];

function entry(e: TransformEntry): TransformEntry {
  return e;
}

const ENTRIES: TransformEntry[] = [
  // ── provider block ──────────────────────────────────────────────────────
  entry({
    id: "azurerm.3-4.provider-subscription-id",
    kind: "provider_setting",
    resource_type: null,
    from: "(implicit subscription)",
    to: "subscription_id",
    state_move: "auto",
    forces_replacement: false,
    note: "v4 requires `subscription_id` in the provider block (or ARM_SUBSCRIPTION_ID in the environment). Prefer the environment variable in CI so a subscription id is not committed.",
  }),
  entry({
    id: "azurerm.3-4.provider-registrations",
    kind: "provider_setting",
    resource_type: null,
    from: "skip_provider_registration",
    to: "resource_provider_registrations",
    state_move: "auto",
    forces_replacement: false,
    value_change:
      'not a boolean any more — it takes a MODE: `core`, `extended`, `all`, `none` or `legacy`. `skip_provider_registration = true` becomes `resource_provider_registrations = "none"`.',
    note: "Replace the boolean with the equivalent registration mode; `resource_providers_to_register` can name extra RPs alongside it.",
  }),

  // ── whole-resource replacements (state must be moved by hand) ───────────
  ...REMOVED_RESOURCES.map(([from, to]) =>
    entry({
      id: `azurerm.3-4.resource.${from}`,
      kind: to ? "resource_renamed" : "resource_removed",
      resource_type: from,
      from,
      to,
      state_move: "manual_import",
      forces_replacement: true,
      note: to
        ? `\`${from}\` was removed in v4. Migrate to \`${to}\`: the schemas differ, so this is \`terraform state rm\` + \`terraform import\`, NOT a rename and NOT a \`moved {}\` block.`
        : `\`${from}\` was removed in v4 with no replacement resource. The configuration has to be deleted and the capability re-provisioned another way.`,
    }),
  ),

  // ── argument renames ────────────────────────────────────────────────────
  ...ARGUMENT_RENAMES.map(([resource, from, to]) =>
    entry({
      id: `azurerm.3-4.arg.${resource}.${from}`,
      kind: "argument_renamed",
      resource_type: resource,
      from,
      to,
      state_move: "auto",
      forces_replacement: false,
      note: `Renamed in v4: \`${from}\` → \`${to}\`. Same meaning and same value — a plan after the edit should show no change.`,
    }),
  ),
  ...NESTED_RENAMES.map(([resource, from, to]) =>
    entry({
      id: `azurerm.3-4.arg.${resource}.${from}`,
      kind: "argument_renamed",
      resource_type: resource,
      from,
      to,
      state_move: "auto",
      forces_replacement: false,
      note: `Renamed in v4, INSIDE a nested block: \`${from}\` → \`${to}\`. Open the block and check — the scanner only sees top-level argument names, so it cannot confirm this one for you.`,
    }),
  ),

  // ── the ones that are NOT pure renames ──────────────────────────────────
  entry({
    id: "azurerm.3-4.arg.azurerm_route_table.disable_bgp_route_propagation",
    kind: "argument_renamed",
    resource_type: "azurerm_route_table",
    from: "disable_bgp_route_propagation",
    to: "bgp_route_propagation_enabled",
    state_move: "auto",
    forces_replacement: false,
    value_change:
      "⚠️ THE BOOLEAN IS INVERTED. `disable_bgp_route_propagation = true` becomes `bgp_route_propagation_enabled = false`. Copying the value across silently reverses route propagation on a live network, and nothing — validate, plan shape, or any scanner — will flag it.",
    note: "Rename AND negate. Treat every occurrence as a value change, not a rename.",
  }),
  // ⚠️ THE SUBNET FAMILY. Both of these read as boring boolean renames and are
  // neither. v3's `enforce_*` pair used INVERTED polarity (`true` = *disable*
  // the policy); v4's replacements are positive, and one of them is a string.
  // Carrying the value across breaks Private Link on a live subnet with a green
  // validate, a green plan shape and no scanner finding — the same trap as the
  // route-table entry below, which the first cut of this pack caught while
  // missing these two.
  entry({
    id: "azurerm.3-4.arg.azurerm_subnet.enforce_private_link_service_network_policies",
    kind: "argument_renamed",
    resource_type: "azurerm_subnet",
    from: "enforce_private_link_service_network_policies",
    to: "private_link_service_network_policies_enabled",
    state_move: "auto",
    forces_replacement: false,
    value_change:
      "⚠️ THE BOOLEAN IS INVERTED. In v3, `enforce_… = true` DISABLED the policy; in v4, `private_link_service_network_policies_enabled = true` ENABLES it. `true` must become `false` and vice versa. A subnet hosting a Private Link Service needs the policy disabled — copy the value across unchanged and you enable it, and the service stops working.",
    note: "Rename AND negate. Note the defaults also flipped (v3 `false`, v4 `true`), so an omitted argument does not mean the same thing either.",
  }),
  entry({
    id: "azurerm.3-4.arg.azurerm_subnet.enforce_private_link_endpoint_network_policies",
    kind: "argument_renamed",
    resource_type: "azurerm_subnet",
    from: "enforce_private_link_endpoint_network_policies",
    to: "private_endpoint_network_policies",
    state_move: "auto",
    forces_replacement: false,
    value_change:
      '⚠️ NOT A DELETION AND NOT A BOOLEAN. It becomes a STRING: `"Enabled"` / `"Disabled"`. v3\'s inverted polarity applies, so `enforce_… = false` (policies enforced) becomes `private_endpoint_network_policies = "Enabled"`, and `= true` becomes `"Disabled"`. ⚠️ v4 DEFAULTS this to `"Disabled"` — simply dropping the line silently stops NSGs and route tables applying to every private endpoint in that subnet.',
    note: "Removed in favour of `private_endpoint_network_policies`. Always write the replacement explicitly; never delete the line and rely on the default.",
  }),
  entry({
    id: "azurerm.3-4.arg.azurerm_api_management_api.soap_pass_through",
    kind: "argument_renamed",
    resource_type: "azurerm_api_management_api",
    from: "soap_pass_through",
    to: "api_type",
    state_move: "auto",
    forces_replacement: false,
    value_change:
      '`soap_pass_through = true` becomes `api_type = "soap"`; `false` becomes `api_type = "http"` (also v4\'s default). Deleting the line instead converts a SOAP-fronted API to HTTP.',
    note: "Removed in favour of the `api_type` property — a replacement, not a deletion.",
  }),
  entry({
    id: "azurerm.3-4.arg.azurerm_cosmosdb_sql_container.partition_key_path",
    kind: "argument_renamed",
    resource_type: "azurerm_cosmosdb_sql_container",
    from: "partition_key_path",
    to: "partition_key_paths",
    state_move: "auto",
    forces_replacement: true,
    value_change: 'the type changed from a string to a list — wrap the existing value: `["/id"]`.',
    note: "Changing a container's partition key forces replacement of the container, which loses its data. Confirm the plan before shipping.",
  }),
  entry({
    id: "azurerm.3-4.arg.azurerm_container_group.network_profile_id",
    kind: "argument_renamed",
    resource_type: "azurerm_container_group",
    from: "network_profile_id",
    to: "subnet_ids",
    state_move: "auto",
    forces_replacement: true,
    value_change:
      "a network-profile id is not a subnet id — supply the subnet id(s) the profile referenced.",
    note: "Network profiles were retired; the container group now takes subnet ids directly.",
  }),
  entry({
    id: "azurerm.3-4.arg.azurerm_storage_share_directory.share_name",
    kind: "argument_renamed",
    resource_type: "azurerm_storage_share_directory",
    from: "share_name",
    to: "storage_share_id",
    state_move: "auto",
    forces_replacement: true,
    value_change: "a name is not an id — reference the share resource's `id` attribute.",
    note: "Also drop `storage_account_name`; the share id carries it.",
  }),
  entry({
    id: "azurerm.3-4.arg.azurerm_storage_table_entity.table_name",
    kind: "argument_renamed",
    resource_type: "azurerm_storage_table_entity",
    from: "table_name",
    to: "storage_table_id",
    state_move: "auto",
    forces_replacement: true,
    value_change: "a name is not an id — reference the table resource's `id` attribute.",
    note: "Also drop `storage_account_name`; the table id carries it.",
  }),

  // ── deletions and new requirements ──────────────────────────────────────
  ...REMOVED_ARGUMENTS.map(([resource, arg]) =>
    entry({
      id: `azurerm.3-4.removed.${resource}.${arg}`,
      kind: "argument_removed",
      resource_type: resource,
      from: arg,
      to: null,
      state_move: "auto",
      forces_replacement: false,
      note: `\`${arg}\` was removed from \`${resource}\` in v4 — delete the line.`,
    }),
  ),
  ...NESTED_REMOVED.map(([resource, arg]) =>
    entry({
      id: `azurerm.3-4.removed.${resource}.${arg}`,
      kind: "argument_removed",
      resource_type: resource,
      from: arg,
      to: null,
      state_move: "auto",
      forces_replacement: false,
      note: `\`${arg}\` was removed from \`${resource}\` in v4 — delete the line. It lives INSIDE a nested block, so the scanner cannot confirm it for you; open the block and check.`,
    }),
  ),
  ...NEWLY_REQUIRED.map(([resource, arg]) =>
    entry({
      id: `azurerm.3-4.required.${resource}.${arg}`,
      kind: "argument_required",
      resource_type: resource,
      from: arg,
      to: arg,
      state_move: "auto",
      forces_replacement: false,
      note: `\`${arg}\` is REQUIRED on \`${resource}\` in v4. Add it before planning, or the plan fails.`,
    }),
  ),
];

export const AZURERM_3_TO_4: TransformPack = {
  provider: "azurerm",
  from_major: 3,
  to_major: 4,
  version: "2026.07",
  source: SOURCE,
  exhaustive: false,
  entries: ENTRIES,
};
