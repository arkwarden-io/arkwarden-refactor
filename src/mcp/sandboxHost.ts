// What this Action adds to the sandbox, and the one place it does.
//
// The sandbox's environment filter (`shellEnv.ts`) and its credential-file cover
// (`workspaceCredentials.ts`) know the credentials any CI job may carry: GitHub and registry
// tokens, cloud credential files. They take what only the host knows as a parameter
// (`HostCredentialEnv`): here, the variables of Anthropic's workload identity federation,
// which Claude Code reads and the Action sets up, and the token file one of them names. This
// module binds them once, so every command the sandbox starts, the agent's shell, the
// lifecycle hooks, Terraform and the scanners, gets the same lists, as before the split.

import { createShellEnv, type HostCredentialEnv } from "#app/mcp/shellEnv";
import { type CredentialCover, credentialCover } from "#app/mcp/workspaceCredentials";
import { FEDERATION_ENV_NAMES, FEDERATION_TOKEN_FILE_ENV } from "#app/utils/federationEnvNames";

const HOST_CREDENTIAL_ENV: HostCredentialEnv = {
  // the token file's path, and the rule and organisation ids that name what the file's token
  // can be exchanged for
  names: FEDERATION_ENV_NAMES,
  // the job's OIDC token the action keeps fresh
  pointers: [FEDERATION_TOKEN_FILE_ENV],
};

/** The env for the sandboxed shell and everything run in its sandbox (`createShellEnv`). */
export const shellEnv = createShellEnv(HOST_CREDENTIAL_ENV);

const cover = credentialCover(HOST_CREDENTIAL_ENV.pointers);

/** Is `name` a variable naming a credential file the sandbox hides (`CredentialCover`)? */
export const isCredentialPointerName: CredentialCover["isCredentialPointerName"] =
  cover.isCredentialPointerName;
/** The credential files the environment points at (`CredentialCover`). */
export const credentialPointerPaths: CredentialCover["credentialPointerPaths"] =
  cover.credentialPointerPaths;
/** The commands that hide every credential file from a sandboxed command (`CredentialCover`). */
export const credentialHideCommands: CredentialCover["credentialHideCommands"] =
  cover.credentialHideCommands;
