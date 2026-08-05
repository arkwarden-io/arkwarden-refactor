import { log } from "#app/utils/cli";
import { type CloudFetchOptions, cloudFetch } from "#app/utils/cloudFetchCore";

export type ApiFetchOptions = CloudFetchOptions;

/**
 * fetch wrapper for hitting the Infraweaver API. the transport concerns —
 * default host, host allowlist, Vercel bypass secret, default timeout —
 * live in cloudFetchCore.ts, shared with the stdlib-only post hook.
 *
 * requests without an explicit `signal` get the core's default timeout, so a
 * stalled backend can't hang the action.
 */
export async function apiFetch(options: ApiFetchOptions): Promise<Response> {
  log.debug(
    `api fetch: ${options.method ?? "GET"} ${new URL(options.path, "https://x").pathname}`,
  );
  return cloudFetch(options);
}
