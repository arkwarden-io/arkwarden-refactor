/**
 * The environment variables Claude Code reads to authenticate with Anthropic's workload
 * identity federation: it swaps a CI job's OIDC token (read from a file) for a short-lived
 * Anthropic access token, so no `ANTHROPIC_API_KEY` is stored.
 * https://platform.claude.com/docs/en/manage-claude/wif-reference
 *
 * Names only, with no imports: the sandbox's credential lists (`sandboxHost.ts`), the plan
 * env filter, the read denies, the credential detection and the session that mints the token
 * all name these variables. What the run makes of them is `utils/agent/federationEnv.ts`.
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
