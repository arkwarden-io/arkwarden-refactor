import { PRODUCT_NAME } from "#app/brand";
import { type ApiFetchOptions, apiFetch } from "#app/utils/cloud/apiFetch";
import { DEFAULT_CLOUD_TIMEOUT_MS } from "#app/utils/cloud/cloudFetchCore";
import { isWithheldFromCloud } from "#app/utils/cloud/withheldCredentials";

/**
 * Thin typed seam over `apiFetch` for the ArkWarden Cloud routes.
 *
 * Consumers previously hand-built each request: the `Authorization: Bearer`
 * header (with `Authorization`/`authorization` casing drift), JSON serialization
 * + content-type, and the timeout were re-inlined at every call site. This owns
 * those three pieces once and returns the raw `Response`, so each caller keeps
 * its own status/JSON/retry handling.
 *
 * The stdlib-only post hook (`entryPost.ts`) intentionally does NOT use this —
 * it calls `cloudFetchCore` directly to stay free of node_modules imports.
 */

/** The one home for the bearer header — the org JWT (`apiToken`), a GitHub App
 *  installation token, or an OIDC id-token, depending on the route. */
export function bearer(credential: string): { Authorization: string } {
  return { Authorization: `Bearer ${credential}` };
}

export type CloudRequest = {
  path: string;
  method?: string | undefined;
  /** bearer token for the `Authorization` header; omit for an unauthenticated call. */
  credential?: string | undefined;
  /** extra headers beyond `Authorization` (e.g. `X-GitHub-OIDC-Token`). */
  headers?: Record<string, string> | undefined;
  /** a JSON body — serialized here, with `content-type: application/json` set. */
  json?: unknown;
  /** a pre-serialized body (used when the body is not JSON), e.g. a gzipped one. */
  body?: string | Uint8Array | undefined;
  /** request timeout in ms; defaults to the shared cloud ceiling. */
  timeoutMs?: number | undefined;
  /** how a redirect is handled (fetch's default, `follow`, when omitted). */
  redirect?: RequestInit["redirect"] | undefined;
};

/** Issue an authenticated Cloud API request; returns the raw `Response`.
 *  Throws, before any network I/O, when the credential is one that must not leave the
 *  runner (the workflow's job token or an external `GH_TOKEN`; see withheldCredentials). */
export async function cloudRequest(req: CloudRequest): Promise<Response> {
  if (req.credential && isWithheldFromCloud(req.credential)) {
    throw new Error(
      `refusing to send the workflow's GitHub token or GH_TOKEN to ${PRODUCT_NAME} Cloud; only a run token or an installation token minted for this run may be sent`,
    );
  }
  const headers: Record<string, string> = { ...req.headers };
  if (req.credential) Object.assign(headers, bearer(req.credential));

  let body: string | Uint8Array | undefined = req.body;
  if (req.json !== undefined) {
    body = JSON.stringify(req.json);
    headers["content-type"] = "application/json";
  }

  const options: ApiFetchOptions = {
    path: req.path,
    method: req.method,
    headers,
    body,
    signal: AbortSignal.timeout(req.timeoutMs ?? DEFAULT_CLOUD_TIMEOUT_MS),
    redirect: req.redirect,
  };
  return apiFetch(options);
}
