// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The scanner's part of the sandbox host, for the one module that binds it
 * (`src/mcp/sandboxHost.ts`). The scanner's own commands, Terraform and the scanning tools,
 * start under that host, so it is built from the package's base with what this Action adds.
 * `installScanSandbox` binds the package's own host and shell network defaults and is read by the
 * test that compares them with this Action's (`packageNetworkDefaults.test.ts`).
 */
export { createScanSandboxHost, installScanSandbox } from "@arkwarden/scan";
