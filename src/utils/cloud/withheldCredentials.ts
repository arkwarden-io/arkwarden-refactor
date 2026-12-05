/**
 * Credentials that must never be sent to ArkWarden Cloud.
 *
 * Two GitHub tokens can end up as the run's MCP token without ArkWarden having minted
 * them: the workflow's own job token (the split-job claim path) and an external
 * `GH_TOKEN`, which may be a PAT or an app token the user supplied precisely to keep
 * ArkWarden out of their GitHub trust path. Cloud routes that take a GitHub token read
 * it from the run's MCP token, so without a check at the one place every Cloud request
 * goes through, those two would be sent as `Authorization: Bearer`.
 *
 * `resolveTokens` registers them here; `cloudRequest` refuses them. A leaf module on
 * purpose: both of those import it, and neither may import the other.
 */
const withheld = new Set<string>();

/** Refuse `token` at the Cloud request seam until {@link releaseCloudCredential} is called. */
export function withholdFromCloud(token: string): void {
  if (token) withheld.add(token);
}

export function releaseCloudCredential(token: string): void {
  withheld.delete(token);
}

/** Whether `token` is one that must stay on the runner and with GitHub. */
export function isWithheldFromCloud(token: string): boolean {
  return withheld.has(token);
}
