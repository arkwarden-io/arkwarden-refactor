/**
 * The cwd-scoped context the read-only tools run against.
 *
 * Kept apart from `localServer.ts`, which imports every tool the local MCP
 * server offers: a consumer that only needs a context (the assess command, and
 * the tool suites that build one to call a single tool) should not have to load
 * the whole tool registry to get it. That import was about 1.8 s per test file.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRODUCT_SLUG } from "#app/brand";
import type { LocalToolContext } from "#app/mcp/localContext";
import { DEFAULT_RELEASE_POLICY } from "#app/mcp/terraform/releaseHold";
import { parseToolsNetwork } from "#app/mcp/terraform/scannerEgress";
import type { Severity } from "#app/mcp/terraform/types";
import { initToolState } from "#app/toolState";
import { parseToolSelection } from "#app/utils/prompt/toolSelection";

export interface LocalMcpOptions {
  /** absolute workspace directory the tools operate on. */
  cwd: string;
  severityThreshold?: Severity | undefined;
  scanScope?: "full" | "diff" | undefined;
  /** multi-language Assess scope ("auto" | "terraform" | comma list); undefined → "auto". */
  iacLanguages?: string | undefined;
  /** default remediation grouping ("file" | "rule"); undefined → "file". */
  grouping?: "file" | "rule" | undefined;
  /** newline/comma-separated approved module list (same as the action input). */
  moduleCatalogue?: string | undefined;
  /** the unified tool-selection list (same syntax as the action input). */
  toolsEnabled?: string | undefined;
  /** per-scanner egress policy (same syntax as the `tools_network` input). */
  toolsNetwork?: string | undefined;
  /** scoped token to fetch private cross-repo `git::` modules at init. */
  moduleFetchToken?: string | undefined;
  /** SSH/deploy key for `git::ssh://…` cross-repo modules (the SSH counterpart). */
  moduleFetchSshKey?: string | undefined;
  /** scoped bearer token to fetch a private Terraform REGISTRY module at init. */
  registryToken?: string | undefined;
  /** host(s) the registry token authorises (default: app.terraform.io). */
  registryHost?: string | undefined;
}

/** build the cwd-scoped context the read-only tools run against. */
export function buildLocalContext(options: LocalMcpOptions): LocalToolContext {
  return {
    payload: {
      cwd: options.cwd,
      // no workflow pins a mode on the local server
      mode: undefined,
      scanScope: options.scanScope,
      iacLanguages: options.iacLanguages,
      severityThreshold: options.severityThreshold,
      grouping: options.grouping,
      autonomyThreshold: undefined,
      // the local server has no action inputs; the rule uses its own default.
      repeatedLiteralThreshold: undefined,
      // no settings on the local server, so the opt-in rule stays off
      identifierStyle: "off",
      naming: null,
      varFiles: undefined,
      costIncreaseBlockUsd: undefined,
      // a local `arkwarden-refactor mcp` run has no PR/push surface, so the
      // allow_replace gate never engages — terraform_plan reports
      // blocked_destructive informationally with push_will_block: false.
      allowReplace: undefined,
      allowMajorUpgrade: undefined,
      // no inputs on the local server: the hold and the 7 day minimum age stay on
      releasePolicy: DEFAULT_RELEASE_POLICY,
      // no PR surface, so remediation branches keep their plain names
      baseBranch: undefined,
      refactorExamples: false,
      moduleCatalogue: options.moduleCatalogue,
      toolsEnabled: parseToolSelection(options.toolsEnabled),
      // no allowed_paths input on the local server, so the one writing tool
      // (terraform_tag) is bounded by the default Terraform-file globs.
      allowedPaths: undefined,
      toolsNetwork: parseToolsNetwork(options.toolsNetwork),
      gitleaks: false,
      terratest: false,
      // a local `arkwarden-refactor mcp` user invoking terraform_module_docs has asked
      // for the README write (same rationale as the emit_sarif exception), and
      // there is no push surface here for the allow-list to gate.
      docs: true,
      terraformMcp: false,
      opentofuMcp: false,
      // read-only offer surface: terraform_fix_memory reads a committed
      // `.arkwarden.fix-library.json` so a local CLI/IDE session gets the same
      // proven priors a Cloud-connected run does. Capture (the write side) only
      // happens on the full Action run, so enabling it here is offer-only.
      fixMemory: true,
      moduleFetchToken: options.moduleFetchToken,
      moduleFetchSshKey: options.moduleFetchSshKey,
      registryToken: options.registryToken,
      registryHost: options.registryHost,
    },
    toolState: initToolState({ progressComment: undefined }),
    tmpdir: mkdtempSync(join(tmpdir(), `${PRODUCT_SLUG}-mcp-`)),
    // the one surface where terraform_plan executes terraform: the operator's own tree, machine and
    // credentials, and only once they passed --trust-tree (runPlan refuses an untrusted tree)
    planExecutes: true,
  };
}
