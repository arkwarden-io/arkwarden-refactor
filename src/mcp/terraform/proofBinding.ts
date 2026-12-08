import type { ScanSession } from "#app/mcp/terraform/scanSession";
import { isUnfingerprintable, proofTreeFingerprint } from "#app/mcp/terraform/treeFingerprint";

type RecordedProof = NonNullable<ScanSession["refactorEquivalence"]>;

const STALE_REASON =
  "the Terraform tree (or a lock file) changed after terraform_equivalence_check proved it, so that " +
  "proof does not describe what is being shipped. Re-run terraform_equivalence_check on the final tree.";

/**
 * Does the recorded proof describe the tree on disk?
 *
 * An equivalence proof is a claim about the exact tree it compared. The agent keeps
 * editing after proving, so the claim is honoured only while the tree's fingerprint
 * (every Terraform source, variable and lock file) still equals the one recorded
 * with it. FAILS CLOSED: a proof with no fingerprint, or a tree that cannot be read in
 * full (walk truncated, a file unreadable), is stale.
 */
export function proofDescribesTree(proof: RecordedProof, cwd: string): boolean {
  if (!proof.tree_fingerprint || isUnfingerprintable(proof.tree_fingerprint)) return false;
  try {
    const current = proofTreeFingerprint(cwd);
    return !isUnfingerprintable(current) && current === proof.tree_fingerprint;
  } catch {
    return false;
  }
}

/**
 * The recorded refactor proof as every consumer may rely on it: the proof itself
 * while it still describes the tree, and a downgraded `unverifiable` once it does
 * not. The downgrade is what keeps a stale proof out of the push and PR gates, the
 * signed evidence bundle and the Cloud report: none of them can read "equivalent"
 * from a tree the proof never saw, and each says why instead.
 */
export function refactorProofForTree(
  session: ScanSession,
  cwd: string,
): ScanSession["refactorEquivalence"] {
  const proof = session.refactorEquivalence;
  if (!proof || proofDescribesTree(proof, cwd)) return proof;
  return {
    ...proof,
    equivalent: false,
    verdict: "unverifiable",
    plan_corroborated: false,
    unsettled_only_keyed_relevel: false,
    reasons: [STALE_REASON, ...proof.reasons],
  };
}
