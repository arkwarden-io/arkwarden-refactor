/**
 * Small typed accessors for process env — read once, in one place, instead of
 * re-implementing the same `process.env.X` guard at every call site. Provider
 * API-key names live in `models.ts`; the Cloud host/allowlist in
 * `cloudFetchCore.ts`; this module holds the generic presence/read helpers plus
 * the shared-temp-dir accessor.
 */

/** True when `name` is set to a non-empty string. Folds the copy that lived
 *  privately in agent.ts / apiKeys.ts / byokFallback.ts / vertex.ts. */
export function hasEnvVar(name: string): boolean {
  const value = process.env[name];
  return typeof value === "string" && value.length > 0;
}

/** The trimmed value of `name`, or undefined when unset/blank. */
export function readEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value && value.length > 0 ? value : undefined;
}

/** The action's shared temp dir, or undefined outside a Infraweaver action run
 *  (created by `createTempDirectory()` in setup.ts, which sets INFRAWEAVER_TEMP_DIR). */
export function readTempDir(): string | undefined {
  return process.env.INFRAWEAVER_TEMP_DIR || undefined;
}

/**
 * The GitHub Actions run context (the `GITHUB_*` env the runner injects), read
 * through one typed accessor instead of `process.env.GITHUB_*` at ~30 sites.
 * Every field is optional — the vars are absent outside a GHA runner (local dev,
 * the stdio server), and callers already treat them as best-effort metadata.
 */
export type GitHubContext = {
  /** `owner/repo`. */
  repository: string | undefined;
  /** the commit SHA under test. */
  sha: string | undefined;
  /** the short branch/tag name (`GITHUB_REF_NAME`). */
  refName: string | undefined;
  /** the full ref (`refs/heads/…`). */
  ref: string | undefined;
  runId: string | undefined;
  runNumber: string | undefined;
  eventName: string | undefined;
  actor: string | undefined;
  workflow: string | undefined;
  serverUrl: string | undefined;
  workspace: string | undefined;
};

export function githubContext(): GitHubContext {
  return {
    repository: readEnv("GITHUB_REPOSITORY"),
    sha: readEnv("GITHUB_SHA"),
    refName: readEnv("GITHUB_REF_NAME"),
    ref: readEnv("GITHUB_REF"),
    runId: readEnv("GITHUB_RUN_ID"),
    runNumber: readEnv("GITHUB_RUN_NUMBER"),
    eventName: readEnv("GITHUB_EVENT_NAME"),
    actor: readEnv("GITHUB_ACTOR"),
    workflow: readEnv("GITHUB_WORKFLOW"),
    serverUrl: readEnv("GITHUB_SERVER_URL"),
    workspace: readEnv("GITHUB_WORKSPACE"),
  };
}

/**
 * The action's shared temp dir, throwing when it isn't set — the single home for
 * the guard that ~9 call sites previously re-implemented with drifting messages.
 * Pass `context` (a tool name) to keep the "must run in infraweaver action context"
 * hint the checkout/commit tools surfaced.
 */
export function getTempDir(context?: string): string {
  const tempDir = readTempDir();
  if (!tempDir) {
    throw new Error(
      context
        ? `INFRAWEAVER_TEMP_DIR not set - ${context} must run in infraweaver action context`
        : "INFRAWEAVER_TEMP_DIR not set",
    );
  }
  return tempDir;
}
