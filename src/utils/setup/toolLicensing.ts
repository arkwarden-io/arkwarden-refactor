/**
 * Tool-licence classification (dependency posture; the "non-permissive-tool
 * confirmation gate").
 *
 * Infraweaver ORCHESTRATES external tools — it never bundles or redistributes
 * their binaries ("be an orchestrator, not a redistributor"). This module
 * makes the licence of every selectable tool explicit so the engine can DEFAULT
 * to the permissively-licensed tools and treat a non-permissive one (tflint's
 * embedded BUSL Terraform fork, HashiCorp's terraform-mcp-server) as an
 * *informed, named opt-in* rather than something whose output is consumed
 * silently. Pure data + pure predicates — the gate that consumes it lives in
 * [[toolSelection]].
 */

/** every external tool the engine can be configured to run. */
export type ToolId =
  | "terraform"
  | "tflint"
  | "trivy"
  | "checkov"
  | "infracost"
  | "gitleaks"
  | "betterleaks"
  | "conftest"
  | "terratest"
  | "terratag"
  | "terraform_mcp"
  | "opentofu_mcp";

/**
 * Coarse licence family the gate reasons about:
 *   - `permissive`     — MIT / Apache-2.0 / BSD / ISC: default-enabled.
 *   - `copyleft`       — MPL / (L)GPL / AGPL: gated (explicit opt-in).
 *   - `source-available` — BUSL / SSPL / Elastic: gated (explicit opt-in).
 */
export type LicenseClass = "permissive" | "copyleft" | "source-available";

export interface ToolLicense {
  id: ToolId;
  /** display name for logs / PR notes. */
  name: string;
  /** human-facing SPDX-ish identifier (shown, never parsed). */
  license: string;
  class: LicenseClass;
  /**
   * The core Terraform CLI is the SUBSTRATE the engine cannot run without and
   * which the operator installs themselves — invoking it is never
   * redistribution. It is licence-classified for honesty (Terraform moved to
   * BUSL-1.1 at v1.6) but EXEMPT from the opt-in gate, so a Terraform fixer
   * always has Terraform.
   */
  required?: boolean;
}

/**
 * The single source of truth for what each tool is licensed under. Verified
 * against the "third-party dependency posture" note (June 2026). Keep in sync
 * when a tool's licence changes (e.g. a vendor relicensing event).
 */
export const TOOL_LICENSES: Readonly<Record<ToolId, ToolLicense>> = {
  terraform: {
    id: "terraform",
    name: "Terraform CLI",
    license: "BUSL-1.1",
    class: "source-available",
    required: true,
  },
  // tflint is MPL-2.0, but it embeds a BUSL Terraform fork — flagged as the
  // canonical "never bundle/redistribute; invoke as an external process" case.
  tflint: {
    id: "tflint",
    name: "TFLint",
    license: "MPL-2.0",
    class: "copyleft",
  },
  trivy: {
    id: "trivy",
    name: "Trivy",
    license: "Apache-2.0",
    class: "permissive",
  },
  checkov: {
    id: "checkov",
    name: "Checkov",
    license: "Apache-2.0",
    class: "permissive",
  },
  infracost: {
    id: "infracost",
    name: "Infracost CLI",
    license: "Apache-2.0",
    class: "permissive",
  },
  gitleaks: {
    id: "gitleaks",
    name: "gitleaks",
    license: "MIT",
    class: "permissive",
  },
  betterleaks: {
    id: "betterleaks",
    name: "Betterleaks",
    license: "MIT",
    class: "permissive",
  },
  conftest: {
    id: "conftest",
    name: "Conftest (OPA)",
    license: "Apache-2.0",
    class: "permissive",
  },
  terratest: {
    id: "terratest",
    name: "Terratest",
    license: "Apache-2.0",
    class: "permissive",
  },
  // env0's terratag rewrites `.tf` files in place to apply a tag set — the one
  // external tool that WRITES to the tree, so it is gated twice: by licence here
  // and by the run's allowed-paths policy at the call site (`terraform_tag`).
  terratag: {
    id: "terratag",
    name: "Terratag",
    license: "MPL-2.0",
    class: "copyleft",
  },
  // HashiCorp's terraform-mcp-server, run as a Docker image — a redistribution-
  // sensitive HashiCorp surface, so it is gated like tflint.
  terraform_mcp: {
    id: "terraform_mcp",
    name: "terraform-mcp-server",
    license: "MPL-2.0",
    class: "copyleft",
  },
  // The OpenTofu project's registry MCP server — the permissively-preferred
  // sibling to terraform-mcp-server (OpenTofu is the MPL fork; Terraform is BUSL).
  // MPL-2.0 → gated as an explicit opt-in, same class as terraform_mcp. Reached
  // as OpenTofu's own hosted endpoint (public registry data, no credentials), so
  // there's no binary to redistribute — but kept behind the opt-in gate for
  // parity and because it's an external network surface the operator chooses.
  opentofu_mcp: {
    id: "opentofu_mcp",
    name: "opentofu-mcp-server",
    license: "MPL-2.0",
    class: "copyleft",
  },
} as const;

export const ALL_TOOL_IDS = Object.keys(TOOL_LICENSES) as ToolId[];

/** a permissively-licensed tool can be enabled by default; anything else needs
 * an explicit, licence-named opt-in. */
export function isPermissive(c: LicenseClass): boolean {
  return c === "permissive";
}

/**
 * A tool whose output must NOT be consumed without an explicit, licence-named
 * opt-in: non-permissive AND not the required substrate. This is the predicate
 * the confirmation gate is built on.
 */
export function isLicenseGated(id: ToolId): boolean {
  const t = TOOL_LICENSES[id];
  return !t.required && !isPermissive(t.class);
}

/** every tool currently behind the licence gate (for docs / reporting). */
export const LICENSE_GATED_TOOLS: ToolId[] = ALL_TOOL_IDS.filter(isLicenseGated);
