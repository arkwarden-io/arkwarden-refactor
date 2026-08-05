/**
 * The write-time counterpart to the push-time path guardrails in
 * `action/mcp/guardrails.ts`.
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
 *     the OS sandbox in `action/mcp/shell.ts` rather than by these globs;
 *   - the file-emitting MCP tools (`terraform_emit_sarif`, `_emit_evidence`,
 *     `_emit_oscal`, `_emit_vex`, `terraform_module_docs`), whose output paths
 *     are confined to the workspace by `resolveWithinCwd` but not to
 *     `allowed_paths`.
 * Both remain covered by the push-time gates, which still fail closed, so
 * neither is a route to a merged PR — but neither is stopped at write time.
 *
 * The policy is published as a small JSON file in the run's tmpdir rather than
 * baked into the agent's gate script, because `select_mode` sets
 * `toolState.selectedMode` DURING the run (see action/mcp/selectMode.ts) while
 * the gate script is written before the agent launches. The gate re-reads this
 * file on every tool call, so an auto-selected mode is picked up without
 * restarting the agent. No file (or a non-guarded mode) means no restriction —
 * exactly matching the push-time gates, which no-op outside a guarded mode.
 *
 * Both agent runtimes consume it: action/agents/claudePretoolGate.ts (Claude
 * Code `PreToolUse`) and action/agents/opencodePlugin.ts
 * (`tool.execute.before`).
 */

import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type GuardrailContext,
  isGuardedModeName,
  resolveAllowedPaths,
  resolveProtectedPaths,
  VENDORED_MODULE_PATHS,
} from "#app/mcp/guardrails";
import { resolveRepoRoot } from "#app/mcp/shell";
import { log } from "#app/utils/cli";

export const WRITE_POLICY_FILENAME = "infraweaver-write-policy.json" as const;

/**
 * What the gate scripts read. Deliberately a flat, dependency-free shape: the
 * gates are plain `.mjs` with no imports, so anything richer would have to be
 * re-modelled on the other side.
 */
export interface WritePolicy {
  /** the guarded mode in force — surfaced in the refusal so the model can reason about it. */
  mode: string;
  /**
   * The repo root every glob is resolved against. Carried in the policy rather
   * than derived inside the gates because `main.ts` chdir()s into the `cwd`
   * input for monorepo subdirectories, so neither gate's own process cwd is a
   * safe base — and the push-time globs are always repo-root-relative.
   */
  root: string;
  /** globs a write MUST match (the `allowed_paths` allow-list). */
  allowed: string[];
  /** globs a write must NOT match (the `protected_paths` deny-list). */
  protected: string[];
  /** fetched/vendored module code, which is read-only by the refactor contract. */
  vendored: string[];
}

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
  return join(tmpdir, WRITE_POLICY_FILENAME);
}

/**
 * Publish (or clear) the policy for the gates to read.
 *
 * Written via a temp file + `rename` so a gate that reads concurrently sees
 * either the old policy or the new one, never a half-written file — `rename` is
 * atomic within a filesystem, and the temp file is created in the same tmpdir.
 *
 * Best-effort by design: the push-time guardrails remain the authoritative,
 * fail-closed backstop, so a failure to publish must not abort a run that would
 * otherwise be blocked correctly a few steps later. It is logged, not thrown.
 */
export function refreshWritePolicy(ctx: GuardrailContext): void {
  // everything, including resolving the path, sits inside the try: this is
  // called from the select_mode hot path and must never be able to fail a run.
  // A context without a tmpdir (or an unwritable one) degrades to "no policy
  // published", which the gates read as "no restriction" — the same posture as
  // before this gate existed, with the push-time guardrails still fail-closed.
  try {
    const policy = buildWritePolicy(ctx);
    const target = writePolicyPath(ctx.tmpdir);
    const staging = `${target}.${process.pid}.tmp`;
    // an absent `mode` is the "no restriction" signal the gates already handle,
    // so clearing is just publishing a policy with no mode rather than deleting
    // the file (which would race with a concurrent read).
    writeFileSync(staging, JSON.stringify(policy ?? { mode: "" }), "utf8");
    renameSync(staging, target);
  } catch (err) {
    // warning, not debug: this silently disables write-time enforcement for the
    // whole run, and the only remaining signal would be a push-time refusal
    // much later. The run is still safe (push-time gates fail closed) but the
    // operator should see that a layer went missing.
    log.warning(
      `could not publish the write policy — write-time path enforcement is disabled for this run ` +
        `(push-time guardrails still apply): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
