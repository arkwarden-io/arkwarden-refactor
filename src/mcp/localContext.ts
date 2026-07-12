import type { ToolState } from "#app/toolState";
import type { ResolvedPayload } from "#app/utils/payload";

/**
 * The cwd-scoped, GitHub-free subset of `ToolContext` that the read-only
 * Terraform tools depend on. Two providers exist:
 *
 *   - the GitHub Action run: the full `ToolContext` (structurally assignable —
 *     it carries these fields plus the GitHub/auth surface), and
 *   - `terramend mcp` (the local stdio MCP server): exactly this shape, built
 *     from CLI flags — no octokit, no tokens, no event payload.
 *
 * Keep this interface to fields a LOCAL run can genuinely provide. A tool that
 * needs more (octokit, push, PR state) belongs on `ToolContext`, not here.
 */
export interface LocalToolContext {
  payload: Pick<
    ResolvedPayload,
    | "cwd"
    | "scanScope"
    // multi-language Assess scope: which IaC languages the READ-ONLY surfaces
    // (Assess / SARIF / evidence) report on ("auto" | "terraform" | comma list).
    // The fix loop stays Terraform-first regardless of this.
    | "iacLanguages"
    | "severityThreshold"
    | "grouping"
    | "autonomyThreshold"
    | "costIncreaseBlockUsd"
    | "moduleCatalogue"
    // resource addresses the operator allows to be destroyed/replaced. Read by
    // terraform_plan (read-only) to surface, at plan time, whether a stateful
    // destroy/replace WOULD be blocked at push — moving the allow_replace gate
    // earlier so a committing mode abandons before a wasted commit/push.
    | "allowReplace"
    // the unified tool selection + module-fetch/registry credentials are honoured
    // on the local stdio MCP server too (read-only scans + private-module init).
    | "toolsEnabled"
    | "gitleaks"
    | "terratest"
    | "docs"
    | "terraformMcp"
    | "moduleFetchToken"
    | "moduleFetchSshKey"
    | "registryToken"
    | "registryHost"
    | "opentofuMcp"
    // §5.12 reusable proven-fix memory: capture proven transformations + offer
    // them as priors (via the read-only terraform_fix_memory tool). Honoured on
    // the local stdio MCP server too, so a CLI/IDE session benefits from a
    // committed `.terramend.fix-memory.json`.
    | "fixMemory"
  >;
  toolState: ToolState;
  tmpdir: string;
}
