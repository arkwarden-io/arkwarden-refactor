import type { ToolState } from "#app/toolState";
import type { ResolvedPayload } from "#app/utils/config/payload";
import type { OctokitWithPlugins } from "#app/utils/github/github";

/**
 * The cwd-scoped, GitHub-free subset of `ToolContext` that the read-only
 * Terraform tools depend on. Two providers exist:
 *
 *   - the GitHub Action run: the full `ToolContext` (structurally assignable —
 *     it carries these fields plus the GitHub/auth surface), and
 *   - `arkwarden-refactor mcp` (the local stdio MCP server): exactly this shape, built
 *     from CLI flags — no octokit, no tokens, no event payload.
 *
 * Keep this interface to fields a LOCAL run can genuinely provide. A tool that
 * needs more (octokit, push, PR state) belongs on `ToolContext`, not here.
 */
export interface LocalToolContext {
  payload: Pick<
    ResolvedPayload,
    | "cwd"
    // the mode the workflow pinned: a tool that gates on the run's mode reads it
    // through `runMode`, since a pinned run need not call select_mode.
    | "mode"
    | "scanScope"
    // multi-language Assess scope: which IaC languages the READ-ONLY surfaces
    // (Assess / SARIF / evidence) report on ("auto" | "terraform" | comma list).
    // The fix loop stays Terraform-first regardless of this.
    | "iacLanguages"
    | "severityThreshold"
    | "grouping"
    // the concern ids a Cloud dispatch targets: each is grouped alone, never with its file
    | "concernIds"
    | "autonomyThreshold"
    // how many copies of a string literal in one directory make it a `local`
    // (the native `repeated-literal` rule). Honoured on the local stdio MCP
    // server too, so a CLI session scans on the same threshold as CI.
    | "repeatedLiteralThreshold"
    // the opt-in `identifier-style` rule (`off` unless `identifier_style` turns it on)
    | "identifierStyle"
    // the `naming:` block for the opt-in cloud-name rules (null unless set)
    | "naming"
    // `-var-file` files the repo assigns to a root, loaded by trivy and checkov
    | "varFiles"
    | "costIncreaseBlockUsd"
    | "moduleCatalogue"
    // resource addresses the operator allows to be destroyed/replaced. Read by
    // terraform_plan (read-only) to surface, at plan time, whether a stateful
    // destroy/replace WOULD be blocked at push — moving the allow_replace gate
    // earlier so a committing mode abandons before a wasted commit/push.
    | "allowReplace"
    | "allowMajorUpgrade"
    // which registry releases a version lookup may offer (HashiCorp hold + minimum age)
    | "releasePolicy"
    // the unified tool selection + module-fetch/registry credentials are honoured
    // on the local stdio MCP server too (read-only scans + private-module init).
    | "toolsEnabled"
    // the write-path policy, so the one tool that rewrites `.tf` files itself
    // (`terraform_tag`) is bounded by the same globs push_branch enforces.
    | "allowedPaths"
    // per-scanner egress policy (supply-chain 0.2) — honoured wherever the
    // scanners run, so a local session gets the same bounded-egress toolchain.
    | "toolsNetwork"
    | "gitleaks"
    | "terratest"
    | "docs"
    | "terraformMcp"
    | "moduleFetchToken"
    | "moduleFetchSshKey"
    | "registryToken"
    | "registryHost"
    | "opentofuMcp"
    // reusable proven-fix memory: capture proven transformations + offer
    // them as priors (via the read-only terraform_fix_memory tool). Honoured on
    // the local stdio MCP server too, so a CLI/IDE session benefits from a
    // committed `.arkwarden.fix-library.json`.
    | "fixMemory"
    // the PR base a remediation branch is named for (see remediationBranchSuffix)
    | "baseBranch"
    // the head the policy gate records its verdict against
    | "pullRequest"
    // whether Refactor may propose changes inside `examples/` (refactorScope)
    | "refactorExamples"
  >;
  toolState: ToolState;
  tmpdir: string;
  /** `terraform_plan` may EXECUTE terraform here, with the ambient cloud credentials. Set only by
   *  the local stdio server, whose operator pointed it at their own tree on their own machine.
   *  Absent everywhere else — the Action's context never carries it — and absent means the plan
   *  tool executes nothing and reads a bundle another job took (see `runPlanFromBundle`). */
  planExecutes?: boolean | undefined;
  /** resolved upstream model specifier driving this run's agent (e.g.
   * "anthropic/claude-opus-4-8"). The Action's full `ToolContext` carries it
   * (structurally assignable); a local `arkwarden-refactor mcp` session has no agent of
   * its own, so it is absent there. Read by `terraform_emit_evidence` for the
   * bundle's PROVENANCE block — recording WHO produced the evidence, not
   * just what was found. */
  resolvedModel?: string | undefined;
  /** the repository, for its default branch. The Action's full `ToolContext`
   * carries it; a local session has none, so its remediation branches keep the
   * plain `remediate/<id>` name. */
  repo?: { owner?: string; name?: string; data: { default_branch?: string | null } } | undefined;
  /** the Action's GitHub client, read only to find the remediation PRs already
   * open, so a group that has one keeps that PR's branch. A local session has
   * none and names its branches from the group and base alone. */
  octokit?: OctokitWithPlugins | undefined;
}
