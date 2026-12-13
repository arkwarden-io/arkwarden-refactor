import {
  FEDERATION_ORGANIZATION_ID_ENV,
  FEDERATION_RULE_ID_ENV,
  FEDERATION_TOKEN_FILE_ENV,
} from "#app/utils/federationEnvNames";
import { readRawEnv } from "#app/utils/processEnv";

// Whether Anthropic's workload identity federation is set up for this run. The variable names
// are `federationEnvNames.ts`; this module reads them.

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
