import { spawnSync } from "node:child_process";
import { type EnvMode, resolveEnv } from "#app/utils/secrets";

interface ShellOptions {
  cwd?: string;
  encoding?:
    | "utf-8"
    | "utf8"
    | "ascii"
    | "base64"
    | "base64url"
    | "hex"
    | "latin1"
    | "ucs-2"
    | "ucs2"
    | "utf16le";
  log?: boolean;
  /**
   * env mode: "restricted" (default) filters secrets, "inherit" passes full env,
   * or provide a custom env object (merged with restricted base)
   */
  env?: EnvMode;
  onError?: (result: { status: number; stdout: string; stderr: string }) => void;
  /** wall-clock cap in ms; defaults to DEFAULT_TIMEOUT_MS. a stalled remote or
   * wedged repo hook would otherwise hang until the run-level idle watchdog. */
  timeoutMs?: number;
  /** stdout/stderr cap in bytes; defaults to DEFAULT_MAX_BUFFER. node's 1 MiB
   * spawnSync default silently truncates large `git diff` output into a
   * generic failure. */
  maxBuffer?: number;
}

/** every `$` caller is a git invocation; the longest legitimate one is a
 * clone/fetch of a large repo, well under this. */
export const DEFAULT_TIMEOUT_MS = 10 * 60_000;
/** big-PR `git diff` output can far exceed node's 1 MiB default. */
export const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Execute a shell command safely using spawnSync with argument arrays.
 * Prevents shell injection by avoiding string interpolation in shell commands.
 *
 * SECURITY: by default, env vars are filtered to remove secrets (tokens, keys, passwords).
 * this prevents malicious code (git hooks, npm scripts, etc.) from exfiltrating credentials.
 * use env: "inherit" only when absolutely necessary.
 *
 * @param cmd - The command to execute
 * @param args - Array of arguments to pass to the command
 * @param options - Optional configuration (cwd, encoding, onError)
 * @returns The trimmed stdout output
 * @throws Error if command fails and no onError handler is provided
 */
export function $(cmd: string, args: string[], options?: ShellOptions): string {
  const encoding = options?.encoding ?? "utf-8";
  const env = resolveEnv(options?.env);

  // CRITICAL: use "ignore" for stdin instead of "inherit" to avoid breaking MCP transport
  // when running inside an MCP server, stdin is used for JSON-RPC protocol
  const timeout = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const result = spawnSync(cmd, args, {
    stdio: ["ignore", "pipe", "pipe"],
    encoding,
    cwd: options?.cwd,
    env,
    timeout,
    maxBuffer: options?.maxBuffer ?? DEFAULT_MAX_BUFFER,
  });

  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";

  // Write output to process streams so it behaves like stdio: "inherit"
  // CRITICAL: when running inside an MCP server, stdout is used for JSON-RPC protocol
  // so we must write to stderr instead to avoid corrupting the protocol
  // Only log if log option is not explicitly set to false
  if (options?.log !== false) {
    // if stdout is a TTY, it's safe to write to it; otherwise it's likely a pipe used for JSON-RPC
    const canWriteToStdout = process.stdout.isTTY === true;
    if (stdout) {
      if (canWriteToStdout) {
        process.stdout.write(stdout);
      } else {
        // stdout is a pipe (MCP context) - write to stderr instead
        process.stderr.write(stdout);
      }
    }
    if (stderr) {
      process.stderr.write(stderr);
    }
  }

  // Handle errors
  if (result.status !== 0) {
    const errorResult = {
      status: result.status ?? -1,
      stdout,
      stderr,
    };

    if (options?.onError) {
      options.onError(errorResult);
      return stdout.trim();
    }

    // spawn-level failures (timeout, output-cap overflow, missing binary)
    // report through result.error with status null — name the cause instead
    // of a generic failure so the agent can react (narrow the diff, retry).
    const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ETIMEDOUT") {
      throw new Error(`Command timed out after ${timeout}ms: ${cmd} ${args.join(" ")}`);
    }
    if (code === "ENOBUFS") {
      throw new Error(
        `Command output exceeded the ${options?.maxBuffer ?? DEFAULT_MAX_BUFFER}-byte cap: ${cmd} ${args.join(" ")} — narrow the invocation (e.g. path-limit the diff)`,
      );
    }

    // many git subcommands write context-bearing diagnostics to stdout, not
    // stderr (merge conflicts, cherry-pick rejections, diff --exit-code,
    // ls-files --error-unmatch). Falling back to "Unknown error" robbed the
    // agent of any signal and forced an extra MCP round-trip. see #766.
    const detail = [stderr, stdout, result.error?.message]
      .map((s) => s?.trim())
      .filter(Boolean)
      .join("\n");
    throw new Error(
      `Command failed with exit code ${errorResult.status}: ${detail || "Unknown error"}`,
    );
  }

  return stdout.trim();
}