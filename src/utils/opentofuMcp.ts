/**
 * OpenTofu MCP server integration — the permissively-licensed sibling to
 * [[terraformMcp]].
 *
 * When the `opentofu_mcp` input is on, the agent harness registers the OpenTofu
 * project's registry MCP server next to infraweaver's. It gives the fixing agent
 * live OpenTofu Registry knowledge — provider/resource docs, module details,
 * current versions — which powers module-source-aware fixes and generation on an
 * OpenTofu repo, the same way `terraform_mcp` does for the Terraform Registry.
 * It's the natural pairing for the OpenTofu-first stance the engine already takes
 * (the scanners fall back to the `tofu` CLI; the licence posture prefers OpenTofu's
 * MPL fork over BUSL Terraform).
 *
 * Why the HOSTED endpoint (not a Docker image like terraform_mcp):
 *   - the OpenTofu MCP server has NO official Docker image; it's published as a
 *     hosted streamable-HTTP endpoint (OpenTofu's own first-party infrastructure)
 *     plus an npx package. The hosted endpoint is the zero-install path — no
 *     docker on the runner, no npm supply-chain surface to pin.
 *   - it serves PUBLIC registry data and needs NO credentials, so pointing the
 *     agent at it exposes no repo content or secrets — the queries are the same
 *     class of public lookups a `tofu init` already makes.
 *
 * Security posture:
 *   - opt-in + licence-gated (MPL-2.0): on only via the `opentofu_mcp` input or by
 *     naming "opentofu_mcp" in tools_enabled — the explicit, licence-aware
 *     acknowledgement (an external network surface the operator chooses).
 *   - read-only registry knowledge only; the server exposes no state/apply/deploy
 *     tools, so there is nothing mutating for the agent to reach.
 */

import {
  resolveToolSelection,
  type ToolSelectionFlags,
} from "#app/utils/toolSelection";

/** OpenTofu's hosted streamable-HTTP MCP endpoint (first-party; public registry
 *  data; no credentials). The zero-install path — no docker, no npm pin. */
export const OPENTOFU_MCP_URL = "https://mcp.opentofu.org/mcp";

/** the registry name the server is registered under in agent MCP configs —
 *  matches the OpenTofu docs' own client-config examples, so agent guidance
 *  written against "the opentofu MCP server" finds it under the expected key. */
export const OPENTOFU_MCP_SERVER_NAME = "opentofu";

export type OpenTofuMcpResolution =
  | { kind: "disabled" }
  | { kind: "available"; url: string };

/**
 * Decide whether the run gets the OpenTofu registry MCP server. Unlike
 * `resolveTerraformMcp` there is no docker probe: the server is a hosted HTTP
 * endpoint, so it's either opted-in (available) or off. A discriminated union so
 * every harness handles both outcomes explicitly.
 */
export function resolveOpenTofuMcp(
  payload: ToolSelectionFlags,
): OpenTofuMcpResolution {
  if (!resolveToolSelection(payload).enabled("opentofu_mcp"))
    return { kind: "disabled" };
  return { kind: "available", url: OPENTOFU_MCP_URL };
}
