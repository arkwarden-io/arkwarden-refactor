import type { TransformEntry, TransformPack } from "#app/mcp/terraform/transformPacks";

/**
 * cloudflare 4.x → 5.0.
 *
 * This pack is deliberately THIN, and the reason is the interesting part:
 * Cloudflare ships its own migration tool. `tf-migrate` rewrites the HCL,
 * generates the `moved {}` blocks and updates cross-file references, and the
 * provider carries state upgraders from v5.19 onward. Re-implementing forty
 * resource renames here would produce a worse version of something the vendor
 * maintains — the same "integrate upward, don't compete" call the product makes
 * everywhere else.
 *
 * So what this pack contributes is the thing `tf-migrate` deliberately does not:
 * a verdict on whether the change is safe to ship unattended. It names the
 * renames whose state moves automatically (fine) and, separately, the handful
 * the vendor's own guide marks **Manual** — those have no `MoveState` handler,
 * so they need `terraform state rm` + `terraform import` and must never be
 * applied by an agent on its own.
 */

const SOURCE =
  "https://github.com/cloudflare/terraform-provider-cloudflare/blob/main/docs/guides/version-5-migration.md";

/** Renames the provider can carry across automatically (`moved {}` blocks, or a
 *  built-in `MoveState` handler on v5.19+). State survives; no replacement. */
const AUTO_RENAMES: [from: string, to: string][] = [
  ["cloudflare_record", "cloudflare_dns_record"],
  ["cloudflare_tunnel", "cloudflare_zero_trust_tunnel_cloudflared"],
  ["cloudflare_access_application", "cloudflare_zero_trust_access_application"],
  ["cloudflare_teams_rule", "cloudflare_zero_trust_gateway_policy"],
];

/** Renames where the resource also SPLIT, so a `moved {}` block carries only
 *  part of what the v4 resource managed. The remainder has to be created fresh,
 *  and saying only "renamed" would leave it silently unmanaged. */
const SPLIT_RENAMES: [from: string, to: string, alsoNeeded: string, what: string][] = [
  [
    "cloudflare_argo",
    "cloudflare_argo_smart_routing",
    "cloudflare_argo_tiered_caching",
    "tiered caching",
  ],
];

/** Marked **Manual** in Cloudflare's rename table: no automatic state move.
 *  Applying the config edit alone destroys and recreates the resource. */
const MANUAL_RENAMES: [from: string, to: string][] = [
  ["cloudflare_access_custom_page", "cloudflare_zero_trust_access_custom_page"],
  ["cloudflare_access_keys_configuration", "cloudflare_zero_trust_access_key_configuration"],
  ["cloudflare_device_policy_certificates", "cloudflare_zero_trust_device_certificates"],
  ["cloudflare_gre_tunnel", "cloudflare_magic_wan_gre_tunnel"],
];

const ENTRIES: TransformEntry[] = [
  {
    id: "cloudflare.4-5.use-tf-migrate",
    kind: "provider_setting",
    resource_type: null,
    from: "manual v4 → v5 rewrite",
    to: "tf-migrate",
    state_move: "auto",
    forces_replacement: false,
    note: "Cloudflare maintains `tf-migrate` (github.com/cloudflare/tf-migrate) for this upgrade: it rewrites resource types, transforms attributes, generates `moved {}` blocks and fixes cross-file references. Run it first and review its diff — do not hand-migrate what it already handles. Terraform 1.8+ is needed for `moved {}`, and provider v5.19+ ships the automatic state upgraders.",
  },
  ...AUTO_RENAMES.map(
    ([from, to]): TransformEntry => ({
      id: `cloudflare.4-5.resource.${from}`,
      kind: "resource_renamed",
      resource_type: from,
      from,
      to,
      state_move: "moved_block",
      forces_replacement: false,
      note: `Renamed in v5: \`${from}\` → \`${to}\`. Author a \`moved {}\` block (or let \`tf-migrate\` generate it) so state follows the rename instead of the resource being destroyed and recreated.`,
    }),
  ),
  ...SPLIT_RENAMES.map(
    ([from, to, alsoNeeded, what]): TransformEntry => ({
      id: `cloudflare.4-5.resource.${from}`,
      kind: "resource_renamed",
      resource_type: from,
      from,
      to,
      state_move: "moved_block",
      forces_replacement: false,
      value_change: `⚠️ v4's \`${from}\` managed TWO things; v5 splits them. \`${to}\` inherits the state via \`moved {}\`, but ${what} does NOT come with it — it needs a fresh \`${alsoNeeded}\` resource. Rename alone and ${what} silently stops being managed by Terraform, with no plan diff to warn you.`,
      note: `Renamed AND split in v5: \`${from}\` → \`${to}\` + \`${alsoNeeded}\`. Author the \`moved {}\` block for the first and create the second.`,
    }),
  ),
  ...MANUAL_RENAMES.map(
    ([from, to]): TransformEntry => ({
      id: `cloudflare.4-5.resource.${from}`,
      kind: "resource_renamed",
      resource_type: from,
      from,
      to,
      state_move: "manual_import",
      forces_replacement: true,
      note: `\`${from}\` → \`${to}\` is marked **Manual** in Cloudflare's own rename table: there is no automatic state move, so a \`moved {}\` block will not help. This needs \`terraform state rm\` + \`terraform import\` performed by a human.`,
    }),
  ),
];

export const CLOUDFLARE_4_TO_5: TransformPack = {
  provider: "cloudflare",
  from_major: 4,
  to_major: 5,
  version: "2026.07",
  source: SOURCE,
  exhaustive: false,
  official_tool: "tf-migrate — https://github.com/cloudflare/tf-migrate",
  entries: ENTRIES,
};
