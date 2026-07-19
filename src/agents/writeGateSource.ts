/**
 * The path-decision half of the write-time gates, emitted as source text that
 * both agent runtimes embed into the standalone scripts they drop in the run
 * tmpdir (see action/agents/claudePretoolGate.ts and
 * action/agents/opencodePlugin.ts).
 *
 * It lives in one place because the two runtimes previously derived their base
 * directory differently (the hook payload's `cwd` vs `process.cwd()`), which
 * would silently misalign every glob the moment one of them changed. Sharing
 * the source keeps a single definition of "is this write allowed", and keeps it
 * aligned with the push-time gates in action/mcp/guardrails.ts that re-check
 * the same globs.
 *
 * The emitted code is dependency-free (node builtins only) because the scripts
 * run outside the bundle, with no module resolution available to them.
 */

import { globToRegex } from "#app/mcp/guardrails";

/**
 * Shared helper source. Defines `refuseWrite(policy, rawPath, root)` returning
 * a refusal string or null, plus the primitives it needs. Callers supply their
 * own `targetPathOf` because the two runtimes name tool arguments differently.
 */
export const WRITE_GATE_HELPERS_SOURCE = `
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

// embedded verbatim from globToRegex in action/mcp/guardrails.ts via
// Function.prototype.toString, so these gates and the push-time guardrails
// share one definition of glob membership rather than a copy that can drift.
// The function is a self-contained named declaration, which is what keeps this
// valid through esbuild bundling and minification.
const globToRegex = ${globToRegex.toString()};

function matchesAny(path, globs) {
  if (!Array.isArray(globs)) return false;
  return globs.some((g) => globToRegex(g).test(path));
}

/**
 * Deny-list membership. Matches case-insensitively IN ADDITION to exactly:
 * macOS and Windows resolve \`PROD/main.tf\` and \`prod/main.tf\` to the same
 * file, so a case variant must not slip past protected_paths. The allow-list
 * deliberately stays case-sensitive — failing closed there is an inconvenience,
 * whereas failing open on a deny-list is a security hole.
 */
function denyMatches(path, globs) {
  if (matchesAny(path, globs)) return true;
  if (!Array.isArray(globs)) return false;
  const lower = path.toLowerCase();
  return globs.some((g) => globToRegex(String(g).toLowerCase()).test(lower));
}

/**
 * Resolve to a real path, following symlinks on the deepest EXISTING ancestor.
 * resolve() alone is purely lexical, so a symlink planted inside the checkout
 * ("link" -> "../outside") would produce a repo-relative path that passes every
 * glob while the write itself lands outside the work tree — where the push-time
 * guardrails can never see it, because \`git diff\` does not report it.
 */
function realDeepest(p) {
  let current = resolve(p);
  const trailing = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return trailing.length === 0 ? real : join(real, ...trailing.slice().reverse());
    } catch {
      const parent = dirname(current);
      // reached the filesystem root without finding anything that exists —
      // fall back to the lexical resolution rather than looping forever.
      if (parent === current) return resolve(p);
      trailing.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Repo-root-relative POSIX path, matching what \`git diff --name-only\` yields
 * for the push-time gates, or null when the write escapes the workspace.
 *
 * The base is the REPO ROOT, never the process cwd: main.ts chdir()s into the
 * \`cwd\` input for monorepo subdirectories, and the push-time globs are always
 * repo-root-relative, so resolving against cwd would misalign every glob in
 * exactly the runs that configure one.
 */
function repoRelativePath(rawPath, root) {
  const realRoot = realDeepest(root);
  const absolute = isAbsolute(rawPath) ? rawPath : resolve(realRoot, rawPath);
  const rel = relative(realRoot, realDeepest(absolute)).replace(/\\\\/g, "/");
  if (rel === "" || rel === ".." || rel.startsWith("../")) return null;
  // on Windows, path.relative returns an ABSOLUTE path when the two roots
  // differ (another drive letter, or a UNC share). Such a path must be a
  // refusal, not something that happens to match \`**/*.tf\`.
  if (isAbsolute(rel) || rel.startsWith("//")) return null;
  return rel;
}

/**
 * Refusal string when the write must be blocked, or null to allow. Deny-lists
 * are checked BEFORE the allow-list: a .tf file inside protected_paths matches
 * the allow-list too, and must still be refused. A policy whose arrays are
 * missing or malformed fails CLOSED — an unusable policy must not silently
 * become a pass.
 */
function refuseWrite(policy, rawPath, root) {
  const rel = repoRelativePath(rawPath, root);
  if (rel === null) {
    return "write blocked (protected-paths guardrail): '" + rawPath +
      "' resolves outside the repository workspace. Write only inside the checkout.";
  }
  if (denyMatches(rel, policy.protected)) {
    return "write blocked (protected-paths guardrail): '" + rel +
      "' matches the protected_paths globs [" + (policy.protected || []).join(", ") +
      "], which are marked never-auto-modify. Leave this file for a human and fix the concern elsewhere.";
  }
  if (denyMatches(rel, policy.vendored)) {
    return "write blocked (read-only module guardrail): '" + rel +
      "' is FETCHED module code under the local module cache, which is read-only. " +
      "Fix a module-internal concern at the CALL SITE via the module's inputs, never by editing the vendored copy.";
  }
  if (!Array.isArray(policy.allowed) || !matchesAny(rel, policy.allowed)) {
    return "write blocked (Terraform-only guardrail): '" + rel +
      "' is outside the allowed paths [" + (policy.allowed || []).join(", ") +
      "]. " + policy.mode + " must only touch Terraform files — keep the change to those.";
  }
  return null;
}

function readWritePolicy(policyPath) {
  try {
    const parsed = JSON.parse(readFileSync(policyPath, "utf8"));
    // an absent/empty mode is the "no guarded mode selected" signal — the
    // policy file exists for the whole run but only restricts once a guarded
    // mode is chosen, mirroring the push-time gates' isGuardedMode() no-op.
    if (!parsed || typeof parsed.mode !== "string" || parsed.mode === "") return null;
    if (typeof parsed.root !== "string" || parsed.root === "") return null;
    return parsed;
  } catch {
    // no policy published yet (or unreadable). the push-time guardrails remain
    // the fail-closed backstop, so allowing here cannot let a bad change reach
    // a PR — it only defers the refusal to push time.
    return null;
  }
}
`;
