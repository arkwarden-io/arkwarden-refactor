import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { walkFilesBySuffix } from "#app/mcp/modules";
import type { SourceFile } from "#app/mcp/terraform/tree";

/**
 * Fingerprints of the Terraform tree on disk. Kept apart from `workspace.ts` (re-exported
 * there) so a consumer that only needs to recognise a changed tree — the Cloud report, the
 * evidence tools — does not pull in the git and guardrail machinery the workspace reader needs.
 */

/**
 * A stable digest of the Terraform tree, so a reading taken by one tool can be
 * recognised as stale by another.
 *
 * `terraform_plan` and `terraform_equivalence_check` both read the WORKING TREE,
 * and the agent edits between them. A commit sha cannot express that — the
 * uncommitted state is the point — so the fingerprint is over the file set the
 * proof actually compares. Both directions of staleness mislead: pairs derived
 * from a since-fixed tree would decline a correct refactor, and pairs from a
 * since-broken one would report the proof as plan-corroborated when the plan
 * never saw the code being proven.
 */
export function workingTreeFingerprint(files: SourceFile[]): string {
  const h = createHash("sha256");
  // NUL delimits, for the same reason [[qualify]] uses it: it is the one byte a
  // path or an HCL body cannot contain, so two different trees can never hash
  // the same by running one field into the next.
  for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path, "en"))) {
    h.update(f.path);
    h.update("\u0000");
    h.update(f.hcl);
    h.update("\u0000");
  }
  return h.digest("hex");
}

/** every file a plan of the tree reads: Terraform and OpenTofu sources (including
 *  their JSON forms) and variable files. */
const PLAN_INPUT_SUFFIXES = [
  ".tf",
  ".tofu",
  ".tfvars",
  ".tf.json",
  ".tofu.json",
  ".tfvars.json",
] as const;

/**
 * The fingerprint a `terraform_plan` records and the push-time gates compare.
 *
 * Wider than {@link workingTreeFingerprint} over {@link readWorkingTree}, which
 * reads `.tf` only: a plan reads `.tofu` sources and `.tfvars` too, so an edit to
 * any of them after the plan must make the plan stale. A fingerprint blind to
 * them let a plan of an earlier tree stand for a pushed tree whose `.tofu` files
 * had since changed.
 */
export function planTreeFingerprint(cwd: string): string {
  return fingerprintBySuffix(cwd, PLAN_INPUT_SUFFIXES);
}

const LOCK_FILE_SUFFIX = ".terraform.lock.hcl";

/**
 * The fingerprint an equivalence proof is bound to: everything {@link planTreeFingerprint}
 * covers plus the provider lock files. A lock file pins the provider versions the
 * configuration resolves to, so an edit to one changes what the proven tree does
 * without touching a `.tf` file.
 */
export function proofTreeFingerprint(cwd: string): string {
  return fingerprintBySuffix(cwd, [...PLAN_INPUT_SUFFIXES, LOCK_FILE_SUFFIX]);
}

function fingerprintBySuffix(cwd: string, suffixes: readonly string[]): string {
  const files: SourceFile[] = [];
  for (const rel of walkFilesBySuffix(cwd, suffixes)) {
    try {
      files.push({ path: rel.replace(/\\/g, "/"), hcl: readFileSync(join(cwd, rel), "utf8") });
    } catch {
      /* skip unreadable file */
    }
  }
  return workingTreeFingerprint(files);
}
