/**
 * The cwd-scoped context the read-only tools run against.
 *
 * Kept apart from `localServer.ts`, which imports every tool the local MCP
 * server offers: a consumer that only needs a context (the tool suites that
 * build one to call a single tool) should not have to load the whole tool
 * registry to get it. That import was about 1.8 s per test file. The assess
 * command needs no tool context at all: it builds the scan-only one
 * (`buildLocalScanContext`), from the same scan settings as this.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRODUCT_SLUG } from "#app/brand";
import type { LocalToolContext } from "#app/mcp/localContext";
import {
  DEFAULT_RELEASE_POLICY,
  type LocalScanOptions,
  localScanPayload,
  type Severity,
} from "#app/scan/index";
import { initToolState } from "#app/toolState";

export interface LocalMcpOptions extends LocalScanOptions {
  severityThreshold?: Severity | undefined;
  scanScope?: "full" | "diff" | undefined;
  /** default remediation grouping ("file" | "rule"); undefined → "file". */
  grouping?: "file" | "rule" | undefined;
  /** newline/comma-separated approved module list (same as the action input). */
  moduleCatalogue?: string | undefined;
}

/** build the cwd-scoped context the read-only tools run against. */
export function buildLocalContext(options: LocalMcpOptions): LocalToolContext {
  return {
    payload: {
      // a local session reviews no pull request
      pullRequest: undefined,
      // the scan settings `arkwarden assess` uses too
      ...localScanPayload(options),
      // no workflow pins a mode on the local server
      mode: undefined,
      scanScope: options.scanScope,
      severityThreshold: options.severityThreshold,
      grouping: options.grouping,
      // no Cloud dispatch reaches the local server
      concernIds: undefined,
      autonomyThreshold: undefined,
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
      // no allowed_paths input on the local server, so the one writing tool
      // (terraform_tag) is bounded by the default Terraform-file globs.
      allowedPaths: undefined,
      // a local `arkwarden-refactor mcp` user invoking terraform_module_docs has asked
      // for the README write (same rationale as the emit_sarif exception), and
      // there is no push surface here for the allow-list to gate.
      docs: true,
      // read-only offer surface: terraform_fix_memory reads a committed
      // `.arkwarden.fix-library.json` so a local CLI/IDE session gets the same
      // proven priors a Cloud-connected run does. Capture (the write side) only
      // happens on the full Action run, so enabling it here is offer-only.
      fixMemory: true,
    },
    // the operator's own machine: no public check, summary or log to keep findings out of
    toolState: { ...initToolState({ progressComment: undefined }), findingDetails: "all" },
    tmpdir: mkdtempSync(join(tmpdir(), `${PRODUCT_SLUG}-mcp-`)),
    // the one surface where terraform_plan executes terraform: the operator's own tree, machine and
    // credentials, and only once they passed --trust-tree (runPlan refuses an untrusted tree)
    planExecutes: true,
  };
}
