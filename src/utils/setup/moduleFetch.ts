/**
 * Org-private cross-repo module fetch.
 *
 * Referencing a private module from another repo in your org works today
 * (`git::https://github.com/acme/tf-modules.git//aws/s3?ref=…`), but FETCHING it
 * at `terraform init` does not: the action's own git is locked down (ASKPASS,
 * `credential.helper=`) and the job token is single-repo, so terraform's child
 * `git clone` of the module repo has no credential. This module supplies a
 * scoped one — a PAT / GitHub App token / fine-grained token the operator passes
 * as `module_fetch_token`.
 *
 * Mechanism: Git's `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`
 * env injection (Git ≥ 2.31). We add an `http.https://<host>/.extraheader`
 * carrying a Basic auth header (the same pattern actions/checkout uses), scoped
 * to the terraform subprocess only — no global/file config is mutated and the
 * token never lands on disk.
 *
 * SSH / deploy-key sources (`git::ssh://…` / `git::git@host:…`) are a separate
 * transport: `module_fetch_ssh_key` supplies a private key, which — unlike the
 * token — MUST exist as a file for `ssh -i`. We write it 0600 into a directory
 * the agent's shell cannot read (the engine data dir; removed at exit), never the
 * home dir or a committed path, and point a scoped `GIT_SSH_COMMAND` at it. Only a
 * runner that has no such directory falls back to the run's tmpdir. Both credentials can apply in one run (HTTPS
 * token for `git::https`, SSH key for `git::ssh`); they're independent env.
 */
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { log } from "#app/utils/cli";
import { runnerEnv } from "#app/utils/processEnv";
import { fencedScratchDir } from "#app/utils/setup/fencedScratch";

/**
 * Dedicated subdirectory (relative to the run's tmpdir) that holds module-fetch
 * credentials — currently the `module_fetch_ssh_key` private key. It is a named,
 * enumerable segment on purpose: `upload_file` (which yields a permanent PUBLIC
 * URL) denies reads of any path traversing this segment, so a prompt-injected
 * agent cannot exfiltrate the operator's key even though it lives under the
 * agent-readable OS temp root. Keep this in sync with the deny check in
 * `src/mcp/upload.ts`.
 */
export const MODULE_FETCH_CRED_SUBDIR = ".arkwarden-credentials";

/** the `x-access-token:<token>` Basic header value Git sends per request. */
function basicAuthHeader(token: string): string {
  const encoded = Buffer.from(`x-access-token:${token}`).toString("base64");
  return `Authorization: Basic ${encoded}`;
}

/**
 * Build the `GIT_CONFIG_*` env that authorises `git clone` of a private module
 * over HTTPS for each host. Pure (token + hosts in, env out) so it is unit-
 * testable without a real git. Empty/whitespace hosts are dropped; hosts are
 * de-duplicated case-insensitively. Returns an empty object only when no usable
 * host remains (the caller treats that as "no module-fetch credential").
 */
export function buildModuleFetchGitEnv(token: string, hosts: string[]): Record<string, string> {
  const seen = new Set<string>();
  const uniqueHosts: string[] = [];
  for (const h of hosts) {
    const host = h.trim().toLowerCase();
    if (!host || seen.has(host)) continue;
    seen.add(host);
    uniqueHosts.push(host);
  }
  if (uniqueHosts.length === 0) return {};

  const header = basicAuthHeader(token);
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(uniqueHosts.length) };
  uniqueHosts.forEach((host, i) => {
    env[`GIT_CONFIG_KEY_${i}`] = `http.https://${host}/.extraheader`;
    env[`GIT_CONFIG_VALUE_${i}`] = header;
  });
  return env;
}

/**
 * The hosts a module-fetch credential should authorise: always github.com, plus
 * the GitHub host the run executes against (a GitHub Enterprise Server instance
 * via `GITHUB_SERVER_URL`) when it differs. Reads the env; pure given it.
 */
export function moduleFetchHosts(serverUrl = runnerEnv.GITHUB_SERVER_URL): string[] {
  const hosts = ["github.com"];
  if (serverUrl) {
    try {
      const host = new URL(serverUrl).hostname;
      // de-dupe case-insensitively: on github.com-hosted runs GITHUB_SERVER_URL
      // is https://github.com, so the seeded host would otherwise repeat.
      if (host && !hosts.some((h) => h.toLowerCase() === host.toLowerCase())) hosts.push(host);
    } catch {
      /* malformed GITHUB_SERVER_URL — fall back to github.com only */
    }
  }
  return hosts;
}

function defaultWriteKey(path: string, contents: string): void {
  // the key lives in a dedicated 0700 credentials subdir (see
  // MODULE_FETCH_CRED_SUBDIR) that upload_file refuses to read; create it first.
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // mode on writeFileSync is honoured on POSIX (the GitHub Actions runner); the
  // explicit chmod is belt-and-suspenders for an existing-file overwrite + Windows
  // local dev (where ssh applies its own perms model).
  writeFileSync(path, contents, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* best-effort — ssh still refuses a world-readable key on POSIX */
  }
}

/**
 * Build the SSH env for fetching a private `git::ssh://…` module. The key MUST be
 * a file for `ssh -i`, so it is written 0600 into `keyDir` (the run's tmpdir,
 * wiped at run end) — never the home dir, never committed. `IdentitiesOnly=yes`
 * stops ssh falling back to an agent or other keys; `StrictHostKeyChecking=accept-new`
 * trusts the host on first use rather than the interactive prompt that would hang a
 * headless run. Pure given an injected writer (so it is unit-testable without fs).
 * Returns `{}` for a blank key.
 */
export function buildModuleFetchSshEnv(
  sshKey: string,
  keyDir: string,
  writeKey: (path: string, contents: string) => void = defaultWriteKey,
): Record<string, string> {
  const key = sshKey.trim();
  if (!key) return {};
  const keyPath = join(keyDir, MODULE_FETCH_CRED_SUBDIR, "module_fetch_key");
  // ssh rejects a key without a trailing newline.
  writeKey(keyPath, key.endsWith("\n") ? key : `${key}\n`);
  const sshPath = keyPath.replace(/\\/g, "/"); // GIT_SSH_COMMAND is shell-parsed
  return {
    GIT_SSH_COMMAND: `ssh -i "${sshPath}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`,
  };
}

let keyHome: string | null | undefined;

/** where the key goes: a private directory out of the agent shell's reach, made once and
 *  removed at exit; undefined where there is no such place. The run's tmpdir is never used
 *  instead: the agent's shell can read it. */
function sshKeyHome(): string | undefined {
  if (keyHome === undefined) {
    keyHome = fencedScratchDir("iw-modkey-") ?? null;
    const made = keyHome;
    if (made) process.once("exit", () => rmSync(made, { recursive: true, force: true }));
  }
  return keyHome ?? undefined;
}

/**
 * Resolve the module-fetch git env for a run, or undefined when neither a
 * `module_fetch_token` (HTTPS) nor a `module_fetch_ssh_key` (SSH) was supplied
 * (the common case — public/registry/local modules need no credential). The result
 * is merged into the env of the `terraform init`/`plan` invocations so private
 * cross-repo modules resolve. SSH activates only when `opts.sshKeyDir` is given (a
 * writable scratch dir for the ephemeral key — the run's tmpdir at the real sites).
 */
export function resolveModuleFetchEnv(
  payload: { moduleFetchToken?: string | undefined; moduleFetchSshKey?: string | undefined },
  opts: { sshKeyDir?: string; writeKey?: (path: string, contents: string) => void } = {},
): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  const token = payload.moduleFetchToken?.trim();
  if (token) Object.assign(env, buildModuleFetchGitEnv(token, moduleFetchHosts()));
  const sshKey = payload.moduleFetchSshKey?.trim();
  if (sshKey && opts.sshKeyDir) {
    // an injected writer picks its own place; the real one never writes under `sshKeyDir`
    const keyDir = opts.writeKey ? opts.sshKeyDir : sshKeyHome();
    if (keyDir === undefined) {
      log.warning(
        "» module_fetch_ssh_key not used: there is no directory out of the agent shell's reach to hold it on this runner, so git::ssh:// modules cannot be fetched",
      );
    } else {
      Object.assign(env, buildModuleFetchSshEnv(sshKey, keyDir, opts.writeKey));
    }
  }
  return Object.keys(env).length > 0 ? env : undefined;
}
