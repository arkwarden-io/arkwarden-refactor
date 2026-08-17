/**
 * The write-time counterpart to the push-time path guardrails in
 * `src/mcp/guardrails.ts`.
 *
 * Those gates (`enforceRemediationPaths`, `enforceProtectedPaths`,
 * `assertNoVendoredModuleEdits`) all read `git diff <run-start> HEAD` — so they
 * only fire once a change is already committed and heading for a push. That is
 * fail-safe but LATE: between the write and the push the modified tree is what
 * every subsequent subprocess sees, so a `terraform plan` or a re-scan can run
 * against a file the guardrails would ultimately refuse. This module moves the
 * same allow/deny decision to the moment of the write itself.
 *
 * SCOPE — this covers the agent's file-writing TOOLS, not every possible write.
 * It deliberately does not cover:
 *   - the MCP `shell` tool (`cat > f`, `tee`, `sed -i`), which is bounded by
 *     the OS sandbox in `src/mcp/shell.ts` rather than by these globs;
 *   - the file-emitting MCP tools (`terraform_emit_sarif`, `_emit_evidence`,
 *     `_emit_oscal`, `_emit_vex`, `terraform_module_docs`), whose output paths
 *     are confined to the workspace by `resolveWithinCwd` but not to
 *     `allowed_paths`.
 * Both remain covered by the push-time gates, which still fail closed, so
 * neither is a route to a merged PR — but neither is stopped at write time.
 *
 * The policy is published as a small JSON file in the run's tmpdir rather than
 * baked into the agent's gate script, because `select_mode` sets
 * `toolState.selectedMode` DURING the run (see src/mcp/selectMode.ts) while
 * the gate script is written before the agent launches. The gate re-reads this
 * file on every tool call, so an auto-selected mode is picked up without
 * restarting the agent. No file (or a non-guarded mode) means no restriction —
 * exactly matching the push-time gates, which no-op outside a guarded mode.
 *
 * Both agent runtimes consume it: src/agents/claudePretoolGate.ts (Claude
 * Code `PreToolUse`) and src/agents/opencodePlugin.ts
 * (`tool.execute.before`).
 *
 * What lives here is the POLICY CONTENT — which globs this product allows, and
 * the branded filename. The record shape and the atomic publish are shared.
 */

import {
  publishWritePolicy,
  writePolicyPath as sharedWritePolicyPath,
  type WritePolicy,
} from "@infraweaver-io/sandbox/writePolicy";
import {
  type GuardrailContext,
  isGuardedModeName,
  resolveAllowedPaths,
  resolveProtectedPaths,
  VENDORED_MODULE_PATHS,
} from "#app/mcp/guardrails";
import { resolveRepoRoot } from "#app/mcp/shell";

export type { WritePolicy };

export const WRITE_POLICY_FILENAME = "infraweaver-write-policy.json" as const;

/**
 * Derive the policy for the current run, or `null` when no restriction applies
 * (no mode selected yet, or a mode outside the guarded set — Review, Plan,
 * Assess and friends legitimately write files the Terraform-only allow-list
 * would reject, so gating them would break them).
 */
export function buildWritePolicy(ctx: GuardrailContext): WritePolicy | null {
  const mode = ctx.toolState.selectedMode;
  if (!mode || !isGuardedModeName(mode)) return null;
  return {
    mode,
    root: resolveRepoRoot(),
    allowed: resolveAllowedPaths(ctx),
    protected: resolveProtectedPaths(ctx),
    vendored: [...VENDORED_MODULE_PATHS],
  };
}

export function writePolicyPath(tmpdir: string): string {
  return sharedWritePolicyPath(tmpdir, WRITE_POLICY_FILENAME);
}

/**
 * Publish (or clear) the policy for the gates to read. Best-effort: the
 * push-time guardrails remain the authoritative, fail-closed backstop, so a
 * failure to publish is logged rather than thrown.
 */
export function refreshWritePolicy(ctx: GuardrailContext): void {
  publishWritePolicy({
    tmpdir: ctx.tmpdir,
    filename: WRITE_POLICY_FILENAME,
    // passed as a thunk so deriving the policy is inside the shared try/catch —
    // resolveRepoRoot() can throw, and select_mode must not fail because of it.
    buildPolicy: () => buildWritePolicy(ctx),
  });
}
