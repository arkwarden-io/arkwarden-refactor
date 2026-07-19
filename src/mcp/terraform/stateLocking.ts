/**
 * S3 backend state-locking currency.
 *
 * HashiCorp deprecated DynamoDB-based locking for the `s3` backend in favour of
 * native S3 lockfiles (`use_lockfile = true`), and says it "will be removed in a
 * future minor version". The two may be set together — the documented migration
 * path is to add `use_lockfile` while leaving `dynamodb_table` in place, so
 * older Terraform versions in the same team keep locking against DynamoDB until
 * everyone has moved.
 *
 * WHY THIS IS OURS TO REPORT. Checkov and Trivy answer "is this setting wrong?"
 * and this setting is not wrong — it is *ending*. tflint checks that versions
 * are pinned, not that arguments are current. Nobody else reports a working
 * configuration whose mechanism has an announced end date, and that is exactly
 * the class of thing a Terraform-currency product exists to see.
 *
 * WHY ADVISORY, NOT A FAILURE. DynamoDB locking works today; a repo using it is
 * not exposed. And unlike a resource argument, a backend block cannot be
 * corrected by a pull request alone — changing it requires an operator to run
 * `terraform init -migrate-state` against real state. Presenting that as a
 * fixable violation would be inviting a PR that breaks `init` for everyone.
 *
 * DELIBERATELY NO VERSION CLAIM in the user-facing text. `use_lockfile` needs a
 * recent Terraform, but the backend docs do not pin the version that introduced
 * it, and a wrong minimum in remediation prose is worse than none — it would
 * send someone to upgrade for the wrong reason. The finding names the
 * deprecation, which is checkable, and leaves the version floor to `terraform
 * init`, which enforces it precisely.
 *
 * Pure: HCL text in, findings out.
 */
import { parseBlocks, stripTrailingComment, topLevelAssignments } from "#app/mcp/terraform/hcl";
import {
  BAND_SEVERITY,
  DEPRECATED_STATE_LOCKING,
  NATIVE_SOURCE,
} from "#app/mcp/terraform/nativeRules";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";

export interface DeprecatedLockingSite {
  /** 1-based line of the `backend "s3"` block. */
  line: number;
  /** the `dynamodb_table` value as written (a literal, or an expression). */
  table: string;
}

/** `use_lockfile = true` — the only value that actually enables native locking.
 *  `false`, or an expression we cannot resolve, leaves DynamoDB as the sole
 *  mechanism, so the finding still stands. */
function enablesLockfile(value: string | undefined): boolean {
  return value !== undefined && stripTrailingComment(value) === "true";
}

/**
 * Every `terraform { backend "s3" { … } }` that locks via `dynamodb_table`
 * without `use_lockfile = true`.
 *
 * Walks `terraform` → `backend` explicitly rather than matching `dynamodb_table`
 * anywhere: `aws_dynamodb_table` resources and module inputs of the same name
 * are common, and a currency finding fabricated from one of those would be
 * indistinguishable from a real one to whoever reads the report.
 */
export function findDeprecatedStateLocking(hcl: string): DeprecatedLockingSite[] {
  const out: DeprecatedLockingSite[] = [];
  for (const tf of parseBlocks(hcl, ["terraform"])) {
    for (const backend of parseBlocks(tf.body, ["backend"])) {
      if (backend.labels[0] !== "s3") continue;
      const args = topLevelAssignments(backend.body);
      const get = (key: string): string | undefined => args.find((a) => a.name === key)?.value;
      const table = get("dynamodb_table");
      if (table === undefined) continue;
      if (enablesLockfile(get("use_lockfile"))) continue;
      out.push({
        line: tf.bodyLine + backend.line - 1,
        table: stripTrailingComment(table),
      });
    }
  }
  return out;
}

export function deprecatedStateLockingToConcerns(
  sites: DeprecatedLockingSite[],
  file: string,
): Concern[] {
  return sites.map((site) =>
    buildConcern({
      source: NATIVE_SOURCE,
      rule: DEPRECATED_STATE_LOCKING,
      file,
      line: site.line,
      severity: BAND_SEVERITY.advisory,
      category: "correctness",
      evidence:
        `backend "s3" locks state via dynamodb_table = ${site.table} with no use_lockfile. ` +
        "DynamoDB-based locking is deprecated and HashiCorp will remove it in a future release",
      remediation_hint:
        "Add `use_lockfile = true` to the backend block and keep `dynamodb_table` for now — the two are " +
        "supported together precisely so a team can migrate without a flag day, and older Terraform " +
        "versions still locking through DynamoDB keep working. Drop `dynamodb_table` (and the table) " +
        "only once every consumer of this state has moved. ⚠️ A backend change is NOT a code-only fix: " +
        "it needs `terraform init -migrate-state` run by someone with access to the real state, so this " +
        "belongs in a human-owned change, not an automated remediation PR.",
    }),
  );
}
