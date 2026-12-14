/**
 * The context the read-only scan pipeline runs against.
 *
 * `runAssessmentPipeline` needs a workspace, the scanner settings that decide
 * what runs and what it sees, and a temporary directory. That is all of it: no
 * mode, no agent run state, no GitHub. The plan the workflow supplied is passed
 * to it by the host, which keeps the one it read for the run.
 * The Action's tool context and the local stdio server's carry these fields and
 * more, so they satisfy `ScanContext` as they are; `arkwarden assess` builds just
 * this, through `buildLocalScanContext`.
 *
 * `localScanPayload` is the one place the local surfaces (the assess command and
 * the stdio MCP server) set the scan settings, so a local gate and a local MCP
 * session scan with the same defaults.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRODUCT_SLUG } from "#app/brand";
import { parseToolsNetwork } from "#app/mcp/terraform/scannerEgress";
import type { ScanConfig } from "#app/utils/config/scanConfig";
import { parseToolSelection } from "#app/utils/config/toolSelection";

/**
 * The run settings the scan pipeline reads: the scan settings it uses
 * (`ScanConfig`), the workspace and the credentials for private modules. The
 * Action's resolved payload carries these fields with these types and more.
 */
export type ScanPayload = Pick<
  ScanConfig,
  // multi-language Assess scope ("auto" | "terraform" | comma list)
  | "iacLanguages"
  // the tool selection and the dedicated opt-in inputs it folds in
  | "toolsEnabled"
  | "gitleaks"
  | "terratest"
  | "terraformMcp"
  | "opentofuMcp"
  // per-scanner egress policy
  | "toolsNetwork"
  // the native rules' settings
  | "repeatedLiteralThreshold"
  | "identifierStyle"
  | "naming"
  // `-var-file` files the repo assigns to a root, loaded by trivy and checkov
  | "varFiles"
> & {
  /** the workspace; undefined is the process's working directory. */
  cwd: string | undefined;
  // credentials for private modules at init
  moduleFetchToken: string | undefined;
  moduleFetchSshKey: string | undefined;
  registryToken: string | undefined;
  registryHost: string | undefined;
};

export interface ScanContext {
  payload: ScanPayload;
  tmpdir: string;
  /**
   * The run's log counts findings without naming them (a public repository's): what the scan
   * logs about a suppression the change adds then names no rule, file or line.
   */
  countsOnly?: boolean | undefined;
}

export interface LocalScanOptions {
  /** absolute workspace directory to scan. */
  cwd: string;
  /** multi-language Assess scope ("auto" | "terraform" | comma list); undefined → "auto". */
  iacLanguages?: string | undefined;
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

/** The scan settings of a local run, which has flags but no action inputs. */
export function localScanPayload(options: LocalScanOptions): ScanPayload {
  return {
    cwd: options.cwd,
    iacLanguages: options.iacLanguages,
    toolsEnabled: parseToolSelection(options.toolsEnabled),
    gitleaks: false,
    terratest: false,
    terraformMcp: false,
    opentofuMcp: false,
    moduleFetchToken: options.moduleFetchToken,
    moduleFetchSshKey: options.moduleFetchSshKey,
    registryToken: options.registryToken,
    registryHost: options.registryHost,
    toolsNetwork: parseToolsNetwork(options.toolsNetwork),
    // no action inputs locally; the rule uses its own default.
    repeatedLiteralThreshold: undefined,
    // no settings locally, so the opt-in rules stay off
    identifierStyle: "off",
    naming: null,
    varFiles: undefined,
  };
}

/** Build the context a local scan (`arkwarden assess`) runs against. */
export function buildLocalScanContext(options: LocalScanOptions): ScanContext {
  return {
    payload: localScanPayload(options),
    tmpdir: mkdtempSync(join(tmpdir(), `${PRODUCT_SLUG}-mcp-`)),
  };
}
