import { readRawEnv } from "#app/utils/processEnv";

/**
 * The environment variables Claude Code reads to authenticate with Anthropic's workload
 * identity federation: it swaps a CI job's OIDC token (read from a file) for a short-lived
 * Anthropic access token, so no `ANTHROPIC_API_KEY` is stored.
 * https://platform.claude.com/docs/en/manage-claude/wif-reference
 *
 * A leaf module (processEnv only) because the sandbox and plan env filters, the credential
 * detection and the session that mints the token all name these variables.
 */
export const FEDERATION_RULE_ID_ENV = "ANTHROPIC_FEDERATION_RULE_ID";
export const FEDERATION_ORGANIZATION_ID_ENV = "ANTHROPIC_ORGANIZATION_ID";
/** Names the file Claude Code re-reads on every token exchange. A pointer to a credential. */
export const FEDERATION_TOKEN_FILE_ENV = "ANTHROPIC_IDENTITY_TOKEN_FILE";
const FEDERATION_SERVICE_ACCOUNT_ID_ENV = "ANTHROPIC_SERVICE_ACCOUNT_ID";
const FEDERATION_WORKSPACE_ID_ENV = "ANTHROPIC_WORKSPACE_ID";

/** Every federation variable: none of them belongs in the environment of a tool the agent drives. */
export const FEDERATION_ENV_NAMES: readonly string[] = [
  FEDERATION_RULE_ID_ENV,
  FEDERATION_ORGANIZATION_ID_ENV,
  FEDERATION_TOKEN_FILE_ENV,
  FEDERATION_SERVICE_ACCOUNT_ID_ENV,
  FEDERATION_WORKSPACE_ID_ENV,
];

const FEDERATION_NAME = new Set(FEDERATION_ENV_NAMES);

/** Is `name` one of the federation variables? Matched whole and case-insensitively, like the other credential lists. */
export function isFederationEnvName(name: string): boolean {
  return FEDERATION_NAME.has(name.toUpperCase());
}

/** Start of every setup error the federation session throws; `isByokSetupError` passes these through to the PR comment. */
export const FEDERATION_SETUP_MARKER = "Anthropic federation is not set up:";

function isSet(name: string): boolean {
  return (readRawEnv(name)?.trim() ?? "") !== "";
}

/**
 * Is Anthropic workload identity federation configured for this run: both the rule and the
 * organisation named? That is what Claude Code needs to exchange a token, so it counts as an
 * Anthropic credential wherever the run decides whether it has one.
 */
export function hasAnthropicFederation(): boolean {
  return isSet(FEDERATION_RULE_ID_ENV) && isSet(FEDERATION_ORGANIZATION_ID_ENV);
}

/** Has the workflow named its own token file (so the action has nothing to mint)? */
export function hasFederationTokenFile(): boolean {
  return isSet(FEDERATION_TOKEN_FILE_ENV);
}

/** Exactly one of the rule and the organisation is set: the run would not authenticate. */
export function hasPartialFederation(): boolean {
  return isSet(FEDERATION_RULE_ID_ENV) !== isSet(FEDERATION_ORGANIZATION_ID_ENV);
}
