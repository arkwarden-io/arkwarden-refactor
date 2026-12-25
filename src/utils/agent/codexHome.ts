// Codex-to-OpenCode auth bridging for the action runtime.
//
// `CODEX_AUTH_JSON` (a Codex CLI `auth.json` blob) is read from the environment
// — supplied directly as a GitHub Actions secret or workflow `env:` value — and
// used as it is. The OAuth refresh chain rotates on use, and nothing saves a
// refreshed sign-in: a static secret can stop working after a long run.
// `OPENAI_API_KEY` has no such limit.
//
// This utility then:
//   1. parses + validates the env value
//   2. decodes the access_token JWT's `exp` claim so opencode knows how
//      long to trust the token before its CodexAuthPlugin attempts its
//      own mid-run refresh
//   3. converts Codex's shape `{ auth_mode, tokens: { access_token,
//      refresh_token, id_token?, account_id? } }` into OpenCode's shape
//      `{ openai: { type: "oauth", refresh, access, expires, accountId } }`
//   4. materializes it to disk under a path the MCP-shell mount-namespace
//      sandbox can hide from bash: `/var/lib/arkwarden/opencode/auth.json` in
//      CI (sudo-bootstrapped, fail-closed if sudo unavailable),
//      `$HOME/.local/share/opencode/auth.json` locally (sandbox is no-op
//      locally so the path is irrelevant to security)
//   5. returns the path and XDG_DATA_HOME for the OpenCode subprocess
//
// Why `/var/lib/arkwarden/` and not `$HOME` in CI: bash via MCP runs inside a
// mount namespace that overlays tmpfs on `/var/lib/arkwarden/` (see FS_MOUNTS
// in `@arkwarden/sandbox/runner`), so bash sees an empty dir while opencode's
// internal auth module — which runs in the agent process outside that
// namespace — reads/writes the real file. `$HOME` can't be tmpfs-overlaid
// without breaking the agent's legitimate need to access ~/.npm, ~/.cache,
// etc.

import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { bootstrapArkwardenDataDir } from "#app/scan/index";
import { decodeJwtExpMs, parseCodexAuthBody } from "#app/utils/agent/codexOAuth";
import { log } from "#app/utils/cli";
import { isCiRun, readRawEnv, setEnvVar } from "#app/utils/processEnv";
import { ARKWARDEN_DATA_DIR } from "#app/utils/setup/stateGuard";

const CODEX_AUTH_ENV = "CODEX_AUTH_JSON";

/** sandbox-hidden home for arkwarden-managed on-disk secrets in CI. bash via
 * MCP shell tmpfs-overlays this path; opencode's internal auth module
 * bypasses external_directory and reaches the real file. mirrors the
 * pattern in src/agents/claude.ts installManagedSettings.
 *
 * not used for codex auth in local dev — the sandbox is no-op there, so
 * the path doesn't matter. local dev keeps the existing $HOME path. */
export { ARKWARDEN_DATA_DIR };

interface OpenCodeAuthFile {
  openai: {
    type: "oauth";
    refresh: string;
    access: string;
    expires: number;
    accountId?: string;
  };
}

export interface InstalledCodexAuth {
  /** absolute path of the auth.json we wrote. */
  authPath: string;
  /** value to set as XDG_DATA_HOME for the OpenCode subprocess. */
  xdgDataHome: string;
}

/** materialize CODEX_AUTH_JSON from env into a disk path OpenCode reads from.
 * returns null when the env var is absent, malformed, or wrong auth mode —
 * caller treats null as "no codex auth, fall through to API key flow".
 *
 * The env value is read as-is — we parse + write it here and set
 * `process.env.XDG_DATA_HOME` so every opencode subprocess discovers the
 * auth.json; no refresh and no DB interaction. Freshness is the supplier's
 * responsibility (see the header caveat on static-secret expiry). */
export function installCodexAuth(): InstalledCodexAuth | null {
  const raw = readRawEnv(CODEX_AUTH_ENV);
  if (!raw) return null;

  const body = parseCodexAuthBody(raw);
  if (!body) {
    log.warning(`» ${CODEX_AUTH_ENV} present but malformed; ignoring`);
    return null;
  }

  // decode the access_token's JWT exp so opencode trusts the token until
  // its real expiry (no need to refresh on first request). null exp ->
  // fall back to "expires: 0" so opencode refreshes immediately on first
  // request (the old behavior).
  const expiresMs = decodeJwtExpMs(body.tokens.access_token) ?? 0;

  const xdgDataHome = resolveDataHome();
  const opencodeDir = join(xdgDataHome, "opencode");
  const authPath = join(opencodeDir, "auth.json");

  const opencodeAuth: OpenCodeAuthFile = {
    openai: {
      type: "oauth",
      refresh: body.tokens.refresh_token,
      access: body.tokens.access_token,
      expires: expiresMs,
      ...(body.tokens.account_id ? { accountId: body.tokens.account_id } : {}),
    },
  };

  mkdirSync(opencodeDir, { recursive: true });
  writeFileSync(authPath, `${JSON.stringify(opencodeAuth, null, 2)}\n`, {
    mode: 0o600,
  });

  // point every opencode subprocess in this run (agent spawn + `opencode
  // models` introspection) at this auth.json. only opencode reads
  // XDG_DATA_HOME and this only fires on codex runs, so the blast radius is
  // exactly the subprocesses that must discover the OAuth-routed openai/* models.
  setEnvVar("XDG_DATA_HOME", xdgDataHome);

  log.info(`» installed Codex auth at ${authPath}`);
  log.info(
    `» ${CODEX_AUTH_ENV}: a sign-in refreshed during this run is not saved. If a later run cannot sign in, sign in again and update the secret, or remove it and set OPENAI_API_KEY.`,
  );

  return { authPath, xdgDataHome };
}

/** pick the XDG_DATA_HOME for codex auth.
 *
 * - **local dev (CI != true)**: use $HOME. mount-namespace sandbox is no-op
 *   locally so the file isn't protected from bash either way; codex auth on
 *   a developer's machine is the developer's responsibility.
 * - **CI**: bootstrap /var/lib/arkwarden via sudo. MCP shell's mount namespace
 *   tmpfs-overlays this path, and claude managed-settings + opencode
 *   external_directory both deny it — three independent layers.
 *
 * **fail closed in CI** when the sudo bootstrap fails. falling back to
 * $HOME silently strips two of the three protection layers — the wiki
 * claims three layers; degrading to one without a hard error contradicts
 * that claim and is exactly the kind of silent security regression the
 * reviewer should never have to catch. operators on locked-down runners
 * that can't passwordless-sudo should re-provision sudo or remove
 * `CODEX_AUTH_JSON` from the run entirely. */
function resolveDataHome(): string {
  if (!isCiRun()) return join(homedir(), ".local", "share");
  bootstrapArkwardenDataDir();
  return ARKWARDEN_DATA_DIR;
}
