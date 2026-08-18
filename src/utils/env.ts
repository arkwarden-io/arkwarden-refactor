/**
 * Typed accessors for process env.
 *
 * Provider API-key names live in `@infraweaver-io/models/catalog`; the Cloud
 * host/allowlist in `cloudFetchCore.ts`.
 */
import { readEnvDir, requireEnvDir } from "@infraweaver-io/core/env";
import { ENV_PREFIX, PRODUCT_SLUG } from "#app/brand";

export type { GitHubContext } from "@infraweaver-io/core/env";
export { githubContext, hasEnvVar, readEnv } from "@infraweaver-io/core/env";

/** The action's shared temp dir env var, created by `createTempDirectory()` in setup.ts. */
export const TEMP_DIR_ENV = `${ENV_PREFIX}TEMP_DIR`;

/** The action's shared temp dir, or undefined outside an Infraweaver action run. */
export function readTempDir(): string | undefined {
  return readEnvDir(TEMP_DIR_ENV);
}

/**
 * The action's shared temp dir, throwing when it isn't set. Pass `context` (a
 * tool name) to keep the "must run in infraweaver action context" hint the
 * checkout/commit tools surface.
 */
export function getTempDir(context?: string): string {
  return requireEnvDir(TEMP_DIR_ENV, {
    context,
    hint: `must run in ${PRODUCT_SLUG} action context`,
  });
}
