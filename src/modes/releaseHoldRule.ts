/**
 * Prompt rule for every mode that may write a provider or module version: the release hold.
 * The tool already keeps held releases out of `latest`; this tells the model not to route
 * around it (memory, a docs page, the registry MCP) and to report what was skipped.
 * See `mcp/terraform/releaseHold.ts` for the incident and the rules.
 */
export const RELEASE_HOLD_RULE = `**Release hold (supply chain).** On 5 December 2026 HashiCorp's release signing key was stolen from its CI, so a later HashiCorp release may be correctly signed and hostile. \`terraform_version_currency\` therefore never names a HashiCorp release published on or after that date, nor any release younger than the run's minimum release age, as \`latest\`, \`newest_satisfying\` or \`latest_in_major\`. Never write a provider or module version that tool did not offer: not one from memory, from a docs page, from the Terraform Registry MCP or from \`skipped_releases\`. When a row lists \`skipped_releases\`, say so in the PR body and in the final report: name each newer version that was skipped and its reason, once, in a short line. A row marked \`pinned_to_held_release\` already sits on a held release: report it for a human and do not bump it, downgrade it or pin around it.`;
