import type { Concern } from "#app/mcp/terraform/types";
import { redactSecrets } from "#app/utils/redact";

/**
 * Repo-derived text leaves the run for Cloud (the report) and for the org-wide
 * proven-fix library other repositories read back. A finding's evidence and the
 * source line it flagged can hold the secret itself, so what is sent is first
 * scrubbed of secret-shaped substrings, and for a finding ABOUT a secret the
 * source line is not sent at all: a hard-coded `password = "…"` has no shape to
 * match, and the line is the secret.
 */

const SECRET_RULE = /secret|password|credential|private[-_]?key/i;

/** The finding is about a credential in the source, so its source line is the credential. */
export function isSecretFinding(c: Pick<Concern, "source" | "rule_id">): boolean {
  return c.source === "betterleaks" || SECRET_RULE.test(c.rule_id);
}

/** `text` with secret-shaped substrings masked; null/undefined stay as they are. */
export function redactEgress<T extends string | null | undefined>(text: T): T {
  return (typeof text === "string" ? redactSecrets(text) : text) as T;
}

/** The flagged source line(s), dropped for a secret finding and scrubbed otherwise. */
export function snippetForEgress(
  c: Pick<Concern, "source" | "rule_id" | "code_snippet">,
): string | null | undefined {
  return isSecretFinding(c) ? null : redactEgress(c.code_snippet);
}
