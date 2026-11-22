/**
 * Keeps the GitHub Actions OIDC request variables out of the environment of every process
 * that outlives startup, and hands them on in memory instead.
 *
 * WHY. `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN` let whoever holds
 * them mint an OIDC token for any audience, and so for the workflow's cloud roles. Dropping
 * them from `process.env` (`unsetenv`) does not touch `/proc/<pid>/environ`, which keeps
 * showing the environment block the process was started with. The model's shell is a process
 * of the same user, so on a runner without the Docker sandbox it can read the `environ` of
 * every process above it, and of any other process of that user, and mint tokens from it.
 *
 * WHAT. The first thing `entry.ts` does is call {@link reexecWithoutOidc}. When the variables
 * are present it replaces the running process with a fresh `node` (`process.execve`, so the
 * same pid, parent, stdio, exit code and signals) whose environment lacks them. The kernel
 * builds the new `environ` from what is passed, so nothing above the model (this process, the
 * `npx` wrapper, the CLI) ever shows them again. A spawned child would not do: its parent
 * would stay alive with the original block.
 *
 * HOW THEY CROSS. The new process needs them for the token exchange, the run-token claim and
 * keyless signing, so the old one writes them to a 0600 file in a fresh 0700 directory and
 * names the file in `INFRAWEAVER_OIDC_HANDOFF`. That variable is only a path, and it is also the
 * marker that tells the new process it is the re-exec. The process that runs the engine calls
 * {@link adoptHandedOffOidc} first thing: it reads the file, deletes it and the directory,
 * unsets the variable and keeps the credentials in memory only. They are never in an
 * environment or an argv again.
 *
 * FAIL CLOSED. When the variables are present and the process cannot be replaced, this throws:
 * the run never goes on with them in its environment. The one exception is Windows, which has
 * no `/proc` and no `execve`; there the in-process scrub ({@link dropOidcCreds}) is all there is.
 *
 * This module sits in the entrypoint graph: stdlib and `#app/utils/processEnv` only.
 */

import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { actionEnv, envWithout, readRawEnv, runnerEnv, unsetEnvVar } from "#app/utils/processEnv";

/** GitHub Actions OIDC request credentials: the endpoint and the bearer token that mints. */
export type OidcCreds = { requestUrl: string; requestToken: string };

const URL_VAR = "ACTIONS_ID_TOKEN_REQUEST_URL";
const TOKEN_VAR = "ACTIONS_ID_TOKEN_REQUEST_TOKEN";
const OIDC_VARS = [URL_VAR, TOKEN_VAR] as const;

/** Names the handoff file; present only in the process a re-exec started. */
export const HANDOFF_VAR = "INFRAWEAVER_OIDC_HANDOFF";
const HANDOFF_DIR_PREFIX = "iw-oidc-";
const HANDOFF_FILE = "creds.json";

// ---------------------------------------------------------------------------
// the credentials this process holds
// ---------------------------------------------------------------------------

let held: OidcCreds | undefined;

/** The credentials a re-exec handed this process, if it has not dropped them. */
export function heldOidcCreds(): OidcCreds | undefined {
  return held;
}

/**
 * Stop holding the OIDC request credentials: forget the handed-off copy and remove the
 * variables from this process's environment. On Windows, and wherever the process was not
 * started by {@link reexecWithoutOidc}, this is the whole defence; elsewhere the environment
 * already lacks them and this only forgets the in-memory copy.
 */
export function dropOidcCreds(): void {
  held = undefined;
  for (const name of OIDC_VARS) unsetEnvVar(name);
}

// ---------------------------------------------------------------------------
// the re-exec (entry.ts)
// ---------------------------------------------------------------------------

export type ReexecOutcome =
  /** the variables are not present: nothing to protect, nothing done */
  | "clean"
  /** Windows: no `/proc`, no `execve`; the in-process scrub applies */
  | "unsupported-platform";

/** The process facts the re-exec uses, injectable so a test needs no real `execve`. */
export interface ReexecDeps {
  execve: ((file: string, args: string[], env: NodeJS.ProcessEnv) => never) | undefined;
  execPath: string;
  execArgv: string[];
  argv: string[];
  platform: NodeJS.Platform;
  env: { url: string | undefined; token: string | undefined; handoff: string | undefined };
  /** where the handoff directory is made: the runner's temp dir, else the OS one */
  tempRoot: () => string;
}

function defaultDeps(): ReexecDeps {
  const runnerTemp = runnerEnv.RUNNER_TEMP;
  return {
    execve: (process as { execve?: ReexecDeps["execve"] }).execve?.bind(process),
    execPath: process.execPath,
    execArgv: process.execArgv,
    argv: process.argv,
    platform: process.platform,
    env: {
      url: runnerEnv.ACTIONS_ID_TOKEN_REQUEST_URL,
      token: runnerEnv.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
      handoff: actionEnv.INFRAWEAVER_OIDC_HANDOFF,
    },
    tempRoot: () => (runnerTemp && isAbsolute(runnerTemp) ? runnerTemp : tmpdir()),
  };
}

function failClosed(reason: string): never {
  throw new Error(
    `refusing to run: the job's OIDC request variables (${OIDC_VARS.join(", ")}) are set and ${reason}. ` +
      "A process that keeps them in its startup environment lets the agent read them from /proc and mint OIDC tokens, " +
      "so the action stops here instead of continuing with them present.",
  );
}

/**
 * When the OIDC request variables are present, replace this process with a fresh one that does
 * not have them, handing them over through a 0600 file ({@link adoptHandedOffOidc} picks them
 * up). Returns only when there was nothing to do; otherwise it never returns (the process
 * image is replaced) or throws.
 */
export function reexecWithoutOidc(deps: ReexecDeps = defaultDeps()): ReexecOutcome {
  const requestUrl = deps.env.url;
  const requestToken = deps.env.token;
  if (!requestUrl && !requestToken) return "clean";

  // the marker is set only by a re-exec, whose environment lacks the variables: seeing both
  // means they came back (or the marker was forged), and another round would not end differently.
  if (deps.env.handoff) failClosed("this process is already the re-exec of one that removed them");

  // Windows has no /proc/<pid>/environ to read and no execve to replace the image with.
  if (deps.platform === "win32") return "unsupported-platform";

  if (typeof deps.execve !== "function") {
    failClosed("this Node.js has no process.execve (Node 24 is required) to start without them");
  }
  if (!deps.execPath || !existsSync(deps.execPath)) {
    failClosed(
      `the node executable (${deps.execPath || "process.execPath unset"}) cannot be found`,
    );
  }
  const script = deps.argv[1];
  if (!script) failClosed("the entry script is unknown (process.argv[1] is empty)");

  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(deps.tempRoot(), HANDOFF_DIR_PREFIX)); // 0700
    const file = join(dir, HANDOFF_FILE);
    const creds: OidcCreds = { requestUrl: requestUrl ?? "", requestToken: requestToken ?? "" };
    writeFileSync(file, JSON.stringify(creds), { mode: 0o600, flag: "wx" });

    const env = envWithout(OIDC_VARS);
    env[HANDOFF_VAR] = file;
    deps.execve(
      deps.execPath,
      [deps.execPath, ...deps.execArgv, script, ...deps.argv.slice(2)],
      env,
    );
  } catch (error) {
    // execve returns only by throwing: this process is still the one with the variables
    if (dir) rmSync(dir, { recursive: true, force: true });
    failClosed(
      `it could not be replaced by one without them (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  /* c8 ignore next -- execve does not return */
  return "clean";
}

/** Remove a handoff the engine never picked up (a bootstrap that failed before the CLI ran). */
export function discardOidcHandoff(): void {
  const file = actionEnv.INFRAWEAVER_OIDC_HANDOFF;
  if (file && isHandoffPath(file)) rmSync(dirname(file), { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// picking it up (the process that runs the engine)
// ---------------------------------------------------------------------------

function isHandoffPath(file: string): boolean {
  return (
    isAbsolute(file) &&
    basename(file) === HANDOFF_FILE &&
    basename(dirname(file)).startsWith(HANDOFF_DIR_PREFIX)
  );
}

/**
 * Take the credentials a re-exec handed over: read the file, delete it and its directory,
 * unset the marker and keep them in memory. Does nothing in a process no re-exec started.
 * Throws when the marker names a file that cannot be used: the credentials are then lost, and
 * saying so beats a later "missing id-token permission".
 */
export function adoptHandedOffOidc(): boolean {
  const file = readRawEnv(HANDOFF_VAR);
  if (!file) return false;
  unsetEnvVar(HANDOFF_VAR);
  if (!isHandoffPath(file)) {
    throw new Error(`${HANDOFF_VAR} does not name a handoff file this action wrote`);
  }
  try {
    const stat = lstatSync(file);
    const owner = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (
      !stat.isFile() ||
      (owner !== undefined && stat.uid !== owner) ||
      (stat.mode & 0o077) !== 0
    ) {
      throw new Error("it is not a private file of this user");
    }
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<OidcCreds>;
    held =
      typeof parsed.requestUrl === "string" &&
      parsed.requestUrl &&
      typeof parsed.requestToken === "string" &&
      parsed.requestToken
        ? { requestUrl: parsed.requestUrl, requestToken: parsed.requestToken }
        : undefined;
  } catch (error) {
    throw new Error(
      `the OIDC credentials the re-exec handed over could not be read (${error instanceof Error ? error.message : String(error)})`,
    );
  } finally {
    rmSync(dirname(file), { recursive: true, force: true });
  }
  return true;
}
