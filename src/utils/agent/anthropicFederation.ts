import {
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import * as core from "@actions/core";
import { errorMessage } from "@arkwarden/core/errors";
import { retry } from "@arkwarden/core/retry";
import { getModelProvider } from "@arkwarden/models/catalog";
import { DOC_LINKS, PRODUCT_NAME, PRODUCT_SLUG } from "#app/brand";
import type { AgentId } from "#app/external";
import {
  FEDERATION_SETUP_MARKER,
  hasAnthropicFederation,
  hasFederationTokenFile,
  hasPartialFederation,
} from "#app/utils/agent/federationEnv";
import { log } from "#app/utils/cli";
import {
  FEDERATION_ORGANIZATION_ID_ENV,
  FEDERATION_RULE_ID_ENV,
  FEDERATION_TOKEN_FILE_ENV,
} from "#app/utils/federationEnvNames";
import { fetchOidcIdToken, isRetryableOidcFailure, type OidcCreds } from "#app/utils/github/github";
import { readRawEnv, runnerEnv, setEnvVar, unsetEnvVar } from "#app/utils/processEnv";
import { registerSecret } from "#app/utils/redact";

/** The audience Anthropic's GitHub Actions federation guide asks the job's OIDC token for. */
export const ANTHROPIC_FEDERATION_AUDIENCE = "https://api.anthropic.com";

/**
 * How often the token file is replaced. A GitHub OIDC token lives about five minutes and
 * Claude Code reads the file again each time it exchanges (once at start, then shortly
 * before the Anthropic token it got lapses), so the file must hold a live token whenever
 * that happens. Two minutes leaves room for one failed mint and still a valid file.
 */
export const FEDERATION_REFRESH_MS = 120_000;

const TOKEN_FILE_NAME = "identity-token";
const TOKEN_DIR_PREFIX = `${PRODUCT_SLUG}-anthropic-federation-`;

type Session = {
  creds: OidcCreds;
  dir: string;
  file: string;
  timer: NodeJS.Timeout | undefined;
  inflight: Promise<boolean> | undefined;
  failing: boolean;
};

let session: Session | undefined;
let exitHooked = false;

/** A crash that skips the disposal must not leave the token on the runner. */
function hookExitCleanup(): void {
  if (exitHooked) return;
  exitHooked = true;
  process.once("exit", () => {
    if (session && existsSync(session.dir)) rmSync(session.dir, { recursive: true, force: true });
  });
}

/** True while this run holds a federation token file it keeps fresh. */
export function hasAnthropicFederationSession(): boolean {
  return session !== undefined;
}

function setupError(problem: string): Error {
  return new Error(`${FEDERATION_SETUP_MARKER} ${problem}`);
}

/** Mint the job's OIDC token for Anthropic. Masked in the log the moment it exists. */
async function mintFederationToken(creds: OidcCreds): Promise<string> {
  const token = await retry(() => fetchOidcIdToken(creds, ANTHROPIC_FEDERATION_AUDIENCE), {
    delaysMs: [500, 2000],
    shouldRetry: isRetryableOidcFailure,
    label: "Anthropic federation OIDC token",
  });
  core.setSecret(token);
  registerSecret(token);
  return token;
}

/**
 * Replace the token in the file, in place: the sandbox pins the file by inode, so a rename
 * would break it. Claude Code may read the file at any moment, so it must never hold less than
 * a whole token: the new bytes are laid over the old ones from offset 0 and the file is cut to
 * the new length afterwards, never emptied first (`writeFileSync` with `w` truncates, then
 * writes, and a read in between sees an empty or half-written token).
 *
 * One window remains, because an in-place update cannot be atomic. A read that lands between
 * the write and the cut sees the new token followed by the tail of the old one, when the new
 * one is shorter. Two OIDC tokens for one job normally have the same length (the same claims,
 * fixed-width timestamps and ids), so this is rare, and the file is never empty or truncated.
 * A write that fails partway (a full disk) leaves the same mixture until the next refresh.
 */
function writeToken(file: string, token: string): void {
  const bytes = Buffer.from(token, "utf8");
  const fd = openSync(file, "r+");
  try {
    for (let written = 0; written < bytes.length; ) {
      written += writeSync(fd, bytes, written, bytes.length - written, written);
    }
    ftruncateSync(fd, bytes.length);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Mint a fresh token into the file. Never throws: a failed mint keeps the last token, which
 * is still good for the rest of its five minutes, and the next tick tries again. Concurrent
 * callers share one mint. Resolves true when the file now holds a new token.
 */
export async function refreshAnthropicFederationToken(): Promise<boolean> {
  const current = session;
  if (!current) return false;
  if (current.inflight) return current.inflight;
  current.inflight = (async () => {
    try {
      writeToken(current.file, await mintFederationToken(current.creds));
      if (current.failing) log.info("» Anthropic federation token refreshed again");
      current.failing = false;
      return true;
    } catch (error) {
      if (!current.failing) {
        log.warning(
          `» could not refresh the Anthropic federation token (${errorMessage(error)}); keeping the last one and retrying`,
        );
      }
      current.failing = true;
      return false;
    } finally {
      current.inflight = undefined;
    }
  })();
  return current.inflight;
}

/** Stop refreshing, delete the token file and unset the variable that named it. Safe to call twice. */
export function stopAnthropicFederation(): void {
  const current = session;
  if (!current) return;
  session = undefined;
  if (current.timer) clearInterval(current.timer);
  rmSync(current.dir, { recursive: true, force: true });
  if (readRawEnv(FEDERATION_TOKEN_FILE_ENV) === current.file) {
    unsetEnvVar(FEDERATION_TOKEN_FILE_ENV);
  }
}

/** How the run was routed: what `resolveModelAndAuth` decided, which decides whether federation can matter. */
export interface FederationRoute {
  agent: AgentId;
  /** The concrete model, or undefined when the harness auto-selects. */
  model: string | undefined;
  /** The managed proxy engaged: the run authenticates with the `ANTHROPIC_AUTH_TOKEN` it minted. */
  managedProxy: boolean;
}

/**
 * Will this run send a request to Anthropic through Claude Code, the one client that exchanges
 * the token? Not on another harness (opencode cannot exchange it), not on a model that is not
 * Anthropic's own (OpenAI, Bedrock, Vertex use their own credentials), and not through the
 * managed proxy, which authenticates with its own `ANTHROPIC_AUTH_TOKEN`.
 */
function usesAnthropicThroughClaudeCode(route: FederationRoute): boolean {
  if (route.agent !== "claude" || route.managedProxy) return false;
  if (route.model === undefined) return true; // Claude Code auto-selects an Anthropic model
  try {
    return getModelProvider(route.model) === "anthropic";
  } catch {
    return true; // not a catalogue slug: Claude Code takes it to Anthropic, so keep federation
  }
}

export interface AnthropicFederationHandle extends AsyncDisposable {
  /** The file `ANTHROPIC_IDENTITY_TOKEN_FILE` now names. */
  readonly tokenFile: string;
}

function missingPermissionMessage(): string {
  if (runnerEnv.GITHUB_ACTIONS !== "true") {
    return setupError(
      `${FEDERATION_RULE_ID_ENV} is set but there is no OIDC token to exchange. ` +
        `Outside GitHub Actions, write a token to a file and point ${FEDERATION_TOKEN_FILE_ENV} at it.`,
    ).message;
  }
  return setupError(
    `the job has no OIDC request credentials, so ${PRODUCT_NAME} cannot mint the token Anthropic exchanges.\n` +
      "\n" +
      "add `id-token: write` to the permissions of the workflow job:\n" +
      "\n" +
      "  jobs:\n" +
      `    ${PRODUCT_SLUG}:\n` +
      "      permissions:\n" +
      "        id-token: write   # mint the OIDC token Anthropic exchanges\n" +
      "        contents: read\n" +
      "\n" +
      `see ${DOC_LINKS.workflowPermissions} for the full template.`,
  ).message;
}

/**
 * Keyless Anthropic: when the workflow names a federation rule and organisation, mint the
 * job's GitHub OIDC token (audience `https://api.anthropic.com`) into a private file, keep
 * it fresh for the whole run, and point `ANTHROPIC_IDENTITY_TOKEN_FILE` at it. Claude Code
 * and the SDK then exchange it for an Anthropic access token themselves.
 *
 * Returns undefined when there is nothing to do: federation is not configured, the run does
 * not use Anthropic through Claude Code (see {@link FederationRoute}), or the workflow supplied
 * its own token file. Throws, before any model call, when federation could not work: an API
 * key, gateway token or Claude Code OAuth token is also set (Claude Code uses those first and
 * would ignore federation without a word), or the job lacks `id-token: write`.
 *
 * Call it AFTER model routing: the route says whether federation applies at all, and the
 * managed proxy sets its own `ANTHROPIC_AUTH_TOKEN` there, which is not the user's conflict.
 *
 * `creds` are the job's OIDC request credentials, read BEFORE the engine drops them from the
 * environment. They stay in this process's memory only, as for keyless evidence signing.
 * The token file is created in the runner's temp dir under a 0700 directory, never in the
 * workspace, and removed when the handle is disposed.
 */
export async function startAnthropicFederation(opts: {
  creds: OidcCreds | undefined;
  route: FederationRoute;
  refreshMs?: number;
}): Promise<AnthropicFederationHandle | undefined> {
  if (hasPartialFederation()) {
    log.warning(
      `» ${FEDERATION_RULE_ID_ENV} and ${FEDERATION_ORGANIZATION_ID_ENV} must both be set for Anthropic federation; one is missing, so it is not used`,
    );
  }
  if (!hasAnthropicFederation()) return undefined;
  if (!usesAnthropicThroughClaudeCode(opts.route)) {
    log.info(
      `» Anthropic federation: not used, this run does not call Anthropic through Claude Code (${opts.route.managedProxy ? "managed model proxy" : `${opts.route.agent}, ${opts.route.model ?? "auto-selected model"}`})`,
    );
    return undefined;
  }

  // every credential Claude Code ranks above federation, per its published precedence:
  // https://code.claude.com/docs/en/authentication#authentication-precedence lists
  // ANTHROPIC_AUTH_TOKEN (2), ANTHROPIC_API_KEY (3), apiKeyHelper (4) and
  // CLAUDE_CODE_OAUTH_TOKEN (5) ahead of "Anthropic profile and federation credentials" (6)
  for (const winner of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    if ((readRawEnv(winner)?.trim() ?? "") !== "") {
      throw setupError(
        `${winner} is set together with ${FEDERATION_RULE_ID_ENV}. Claude Code uses ${winner} first and would ignore federation, so the run would not be keyless. ` +
          `Remove ${winner} from the workflow's env (and the secret behind it), or remove the federation variables to keep using it.`,
      );
    }
  }

  if (hasFederationTokenFile()) {
    log.info(`» Anthropic federation: using the token file named by ${FEDERATION_TOKEN_FILE_ENV}`);
    return undefined;
  }

  if (!opts.creds) throw new Error(missingPermissionMessage());
  if (session) stopAnthropicFederation();

  const root = runnerEnv.RUNNER_TEMP;
  const dir = mkdtempSync(join(root && isAbsolute(root) ? root : tmpdir(), TOKEN_DIR_PREFIX)); // 0700
  const file = join(dir, TOKEN_FILE_NAME);
  try {
    const first = await mintFederationToken(opts.creds);
    writeFileSync(file, first, { mode: 0o600, flag: "wx" });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw setupError(`could not mint the job's OIDC token for Anthropic (${errorMessage(error)})`);
  }

  const timer = setInterval(
    () => void refreshAnthropicFederationToken(),
    opts.refreshMs ?? FEDERATION_REFRESH_MS,
  );
  timer.unref();
  session = { creds: opts.creds, dir, file, timer, inflight: undefined, failing: false };
  setEnvVar(FEDERATION_TOKEN_FILE_ENV, file);
  hookExitCleanup();
  log.info(
    `» Anthropic federation: minted a job OIDC token (audience ${ANTHROPIC_FEDERATION_AUDIENCE}); refreshing it every ${Math.round((opts.refreshMs ?? FEDERATION_REFRESH_MS) / 1000)}s`,
  );
  return {
    tokenFile: file,
    async [Symbol.asyncDispose]() {
      stopAnthropicFederation();
    },
  };
}
