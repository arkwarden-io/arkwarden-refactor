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
 *     the OS sandbox in `@arkwarden/sandbox/runner` rather than by these globs;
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
 * the branded filename. The record shape is shared; the publish is local (in place, into a file
 * created before any shell starts), which the shared rename-based publish cannot be.
 */

import { errorMessage } from "@arkwarden/core/errors";
import { validateGlob } from "@arkwarden/sandbox/glob";
import { resolveRepoRoot } from "@arkwarden/sandbox/runner";
import { prepareHarnessSeal, writeHarnessFile } from "@arkwarden/sandbox/seal";
import {
  writePolicyPath as sharedWritePolicyPath,
  type WritePolicy,
} from "@arkwarden/sandbox/writePolicy";
import {
  type GuardrailContext,
  isGuardedModeName,
  resolveAllowedPaths,
  resolveProtectedPaths,
  runMode,
  VENDORED_MODULE_PATHS,
} from "#app/mcp/guardrails";
import { log } from "#app/utils/cli";

const WRITE_POLICY_FILENAME = "arkwarden-write-policy.json" as const;

/**
 * Derive the policy for the current run, or `null` when no restriction applies
 * (no mode selected or pinned yet, or a mode outside the guarded set — Review, Plan,
 * Assess and friends legitimately write files the Terraform-only allow-list
 * would reject, so gating them would break them).
 */
function buildWritePolicy(ctx: GuardrailContext): WritePolicy | null {
  const mode = runMode(ctx);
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

/** What the file holds while no guarded mode is selected: an absent mode means "no restriction". */
const NO_RESTRICTION = JSON.stringify({ mode: "" });

/**
 * Create the policy file, holding the no-restriction record, before ANY sandboxed command runs
 * (the harness's own files get the same treatment, see `prepareHarnessSeal`). Every shell launch
 * then seals it read-only, and a name that is a mount point cannot be unlinked, renamed over or
 * swapped for a link from inside; without it the file does not exist when the first shell starts,
 * and a `background` shell, which has no timeout, keeps it writable. A name that already exists
 * must be a plain, singly linked file or this throws.
 */
export function seedWritePolicy(tmpdir: string): void {
  prepareHarnessSeal(tmpdir, [WRITE_POLICY_FILENAME]);
  writeHarnessFile(writePolicyPath(tmpdir), NO_RESTRICTION, 0o644);
}

/**
 * Warn about a glob this dialect would match literally (`{a,b}`, `[ab]`, `!x`, `prod/`): a
 * pattern that matches nothing is silent on a protected list, which fails open. The policy is
 * still published as given.
 */
function warnOnUnsupportedGlobs(policy: WritePolicy): void {
  for (const [name, globs] of [
    ["allowed", policy.allowed],
    ["protected", policy.protected],
    ["vendored", policy.vendored],
  ] as const) {
    if (!Array.isArray(globs)) continue;
    for (const glob of globs) {
      const reason = typeof glob === "string" ? validateGlob(glob) : null;
      if (reason !== null) {
        log.warning(
          `the ${name} path glob \`${glob}\` ${reason}; it is matched literally, so it may not cover what you meant`,
        );
      }
    }
  }
}

/**
 * Publish (or clear) the policy for the gates to read.
 *
 * Written IN PLACE (`writeHarnessFile`: no link followed, a plain singly linked file only), not
 * through a staging file and a rename. The file sits in a directory the sandboxed shell can write,
 * and shells launched before this point hold it as a read-only mount: renaming a new file over it
 * would detach that mount in their namespaces and leave the new file writable there, and a
 * predictable staging name is one the shell can occupy. A reader that lands between the truncate
 * and the write sees an empty file, which the gate refuses as unreadable (fail closed), never as
 * "no restriction".
 *
 * Best-effort: the push-time guardrails remain the authoritative, fail-closed backstop, so a
 * failure to publish is logged rather than thrown. The derivation is a thunk inside the try
 * because `resolveRepoRoot()` can throw and `select_mode` must never fail a run.
 */
export function refreshWritePolicy(ctx: GuardrailContext): void {
  try {
    const policy = buildWritePolicy(ctx);
    if (policy) warnOnUnsupportedGlobs(policy);
    writeHarnessFile(
      writePolicyPath(ctx.tmpdir),
      policy ? JSON.stringify(policy) : NO_RESTRICTION,
      0o644,
    );
  } catch (err) {
    log.warning(
      `could not publish the write policy — write-time path enforcement is disabled for this run (push-time guardrails still apply): ${errorMessage(err)}`,
    );
  }
}
