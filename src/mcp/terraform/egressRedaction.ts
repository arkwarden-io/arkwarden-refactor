import type { Concern } from "#app/mcp/terraform/types";
import { redactSecrets } from "#app/utils/redact";

/**
 * Repo-derived text leaves the run for Cloud (the report) and for the org-wide
 * proven-fix library other repositories read back. A finding's evidence and the
 * source line it flagged can hold the secret itself, so what is sent is first
 * scrubbed of secret-shaped substrings, and for a finding ABOUT a secret the
 * source line is not sent at all: a hard-coded `password = "…"` has no shape to
 * match, and the line is the secret. Any other finding's snippet can still hold
 * one (a checkov finding on an `aws_db_instance` quotes the block with its
 * `password = "…"`), so a quoted literal assigned to a credential-named key is
 * masked in every snippet.
 */

const SECRET_RULE = /secret|password|credential|private[-_]?key/i;

/**
 * Checkov and trivy checks about a hard-coded credential whose id names none of that
 * (checkov's "secret-in-config" class, and trivy's secrets in EC2 user data).
 */
const SECRET_CHECKS = new Set([
  "CKV_AWS_41",
  "CKV_AWS_45",
  "CKV_AWS_46",
  "CKV_AWS_295",
  "CKV_AZURE_45",
  "CKV_AZURE_239",
  "CKV_BCW_1",
  "CKV_LIN_1",
  "CKV_OCI_1",
  "CKV_OPENSTACK_1",
  "CKV_PAN_1",
  "CKV_TC_13",
  "CKV2_AWS_36",
  "AVD-AWS-0036",
  "AWS-0036",
]);

/** The finding is about a credential in the source, so its source line is the credential. */
export function isSecretFinding(c: Pick<Concern, "source" | "rule_id">): boolean {
  if (c.source === "betterleaks" || SECRET_RULE.test(c.rule_id)) return true;
  const bare = c.rule_id.slice(c.rule_id.indexOf(":") + 1).toUpperCase();
  return SECRET_CHECKS.has(bare);
}

/** a quoted literal after a key that names a credential: `password = "x"`, `"api_key": "x"`, `TOKEN: 'x'` */
const CREDENTIAL_ASSIGNMENT =
  /((?:pass(?:word|wd|phrase)?|secret|token|key|credential|auth)[\w-]*["']?\s*[=:]\s*)(?:"(?:[^"\\\n]|\\.)*"|'[^'\n]*')/gi;

/** `text` with the value of every credential-named assignment replaced by "***". */
function maskCredentialAssignments(text: string): string {
  return text.replace(CREDENTIAL_ASSIGNMENT, '$1"***"');
}

/** `text` with secret-shaped substrings masked; null/undefined stay as they are. */
export function redactEgress<T extends string | null | undefined>(text: T): T {
  return (typeof text === "string" ? redactSecrets(text) : text) as T;
}

/** The flagged source line(s), dropped for a secret finding and scrubbed otherwise. */
export function snippetForEgress(
  c: Pick<Concern, "source" | "rule_id" | "code_snippet">,
): string | null | undefined {
  if (isSecretFinding(c)) return null;
  const snippet = c.code_snippet;
  return typeof snippet === "string" ? redactEgress(maskCredentialAssignments(snippet)) : snippet;
}
