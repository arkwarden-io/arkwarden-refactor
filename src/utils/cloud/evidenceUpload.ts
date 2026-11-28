/**
 * Upload the run's signed evidence bundle (see `utils/evidence/signedEvidence.ts`) to the
 * Infraweaver Cloud, with the RUN TOKEN of this job:
 *
 *   1. `POST /api/v1/evidence` with `{ sums, bundle, manifest }`, gzipped, under the
 *      `Idempotency-Key` `<run_id>:evidence:<GITHUB_RUN_ID>:<GITHUB_RUN_ATTEMPT>`. The
 *      Cloud verifies the Sigstore signature over the exact text of `sums` and answers
 *      one signed PUT URL per listed file (manifest included).
 *   2. `PUT` each file's bytes to its URL with the content type the answer names.
 *      A signed URL is a credential of its own: the run token never goes to it, and
 *      neither the URL nor anything derived from it is logged (it is masked at once).
 *   3. `POST <complete_path>`, which re-reads what was stored and compares it with
 *      the signed `SHA256SUMS`.
 *
 * SIGNED URLs ARE THE CLOUD'S WORD, NOT OURS. A URL is followed only if its host is a
 * storage host (`EVIDENCE_STORAGE_HOSTS`, comma-separated exact hosts or `.suffix`es; by default
 * the Cloud's own host, `*.infraweaver.io` and `*.supabase.co`), it is https (plain http only
 * to this machine, and only when the Cloud itself is local), it carries no user info, and the
 * content type is the one the file's extension calls for. Each file is re-hashed against
 * `SHA256SUMS` just before it is sent.
 *
 * NEVER FAILS THE RUN. A plan that keeps no hosted evidence (402 `evidence_requires_plan`)
 * is a notice, any other refusal a warning, and the function returns an outcome rather than
 * throwing. Only a 5xx, a 429 or a dropped connection is retried: the key makes the POST safe
 * to repeat, a 409 on a PUT means the object is there from an earlier try, and every other 4xx
 * is the Cloud's considered answer.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import * as core from "@actions/core";
import { errorMessage } from "@infraweaver-io/core/errors";
import { isTransientServerError, parseRetryAfter, retry } from "@infraweaver-io/core/retry";
import { PRIMARY_DOMAIN } from "#app/brand";
import { log } from "#app/utils/cli";
import { cloudRequest } from "#app/utils/cloud/cloudClient";
import { resolveApiUrl } from "#app/utils/cloud/cloudFetchCore";
import { BUNDLE_FILE, MANIFEST_FILE, SUMS_FILE } from "#app/utils/evidence/signedEvidence";
import { cloudEnv, runnerEnv } from "#app/utils/processEnv";
import { redactSecrets, registerSecret } from "#app/utils/redact";

const EVIDENCE_PATH = "/api/v1/evidence";
/** The Cloud takes a request body of at most 2 MB, and the upload is gzipped. */
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;

const COMPLETE_PATH = /^\/api\/v1\/evidence\/[A-Za-z0-9_-]{1,64}\/complete$/;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const PUT_TIMEOUT_MS = 120_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** All of one upload, retries included. */
const DEADLINE_MS = 5 * 60_000;

/** The content types the evidence bucket takes, by the extension that calls for each. */
const CONTENT_TYPES: Record<string, readonly string[]> = {
  json: ["application/json", "application/sarif+json"],
  md: ["text/markdown"],
  txt: ["text/plain"],
  png: ["image/png"],
  pdf: ["application/pdf"],
};

export type EvidenceUploadOutcome =
  /** stored, and the Cloud re-hashed it against the signed SHA256SUMS */
  | "complete"
  /** the Cloud already held this bundle complete (a replay) */
  | "already-complete"
  /** the plan keeps no hosted evidence */
  | "requires-plan"
  /** the Cloud answered no, or the bundle could not be sent */
  | "refused";

export interface EvidenceUploadOptions {
  /** the flat directory `writeEvidenceDir` and the signing wrote */
  dir: string;
  /** the run token of this job */
  token: string;
  /** waits before each retry, in ms (one entry per retry) */
  retryDelaysMs?: readonly number[];
  /** the longest the whole upload may take, in ms (default 5 minutes) */
  deadlineMs?: number;
}

class HttpStatusError extends Error {
  status?: number;
  retryAfterMs?: number;
}

/** Only a 5xx, a 429 or a dropped or timed-out request: a refusal of our own making (a host
 *  that is not allowed, a bad URL) is deterministic and is said at once. */
const isTransient = (error: unknown): boolean => {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number") return status >= 500 || status === 429;
  const name = (error as { name?: unknown } | null)?.name;
  return name === "AbortError" || name === "TimeoutError" || isTransientServerError(error);
};

/** Text from the Cloud or from an error, made safe to log: no control character, so no line of
 *  it can start a workflow command; masked; shortened. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
const plain = (text: string, max = 400): string =>
  redactSecrets(text.replace(CONTROL, " ")).slice(0, max);

const warn = (why: string) => log.warning(`signed evidence not uploaded: ${plain(why, 600)}`);

/** What a refusal says, shortened and with anything secret-shaped masked: `error: message`. */
async function reasonOf(response: Response): Promise<string> {
  let text = "";
  try {
    text = await response.text();
  } catch {
    // an unreadable body is only a less specific reason
  }
  let error = "";
  let message = "";
  let problems = "";
  try {
    const body = JSON.parse(text) as Record<string, unknown> | null;
    if (typeof body?.error === "string") error = body.error;
    if (typeof body?.message === "string") message = body.message;
    if (Array.isArray(body?.problems)) {
      problems = body.problems
        .filter((p): p is Record<string, unknown> => typeof p === "object" && p !== null)
        .map((p) => `${String(p.name ?? "?")}: ${String(p.reason ?? "?")}`)
        .join(", ");
    }
  } catch {
    // not JSON: only the status is said
  }
  const said = [error, message, problems && `(${problems})`].filter(Boolean).join(" ");
  return plain(`HTTP ${response.status}${said ? `: ${said}` : ""}`);
}

/** Throw a transient status as an error `retry` understands; return any other answer. */
async function retriable(response: Response): Promise<Response> {
  if (response.status < 500 && response.status !== 429) return response;
  const error = new HttpStatusError(`HTTP ${response.status}`);
  error.status = response.status;
  const hint = parseRetryAfter(response.headers.get("retry-after"));
  if (hint !== undefined) error.retryAfterMs = hint;
  await response.body?.cancel();
  throw error;
}

const isLocalHost = (host: string): boolean =>
  host === "localhost" || host === "127.0.0.1" || host === "[::1]";

/** The hosts a signed URL may name: exact hosts, or `.suffix`es that match any subdomain. */
function storageHostPatterns(apiHost: string): string[] {
  const configured = (cloudEnv.EVIDENCE_STORAGE_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  // by default: the Cloud's own host and the storage its deployment uses
  return configured.length > 0 ? configured : [apiHost, `.${PRIMARY_DOMAIN}`, ".supabase.co"];
}

/** The URL if it is one a signed upload may go to, else undefined. */
function storageUrl(value: string, apiUrl: URL): URL | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  const host = url.hostname.toLowerCase();
  if (url.protocol === "http:") {
    // plain http only to this machine, and only for a Cloud that is this machine too
    return isLocalHost(host) && isLocalHost(apiUrl.hostname) ? url : undefined;
  }
  if (url.protocol !== "https:") return undefined;
  const allowed = storageHostPatterns(apiUrl.hostname.toLowerCase()).some((pattern) =>
    pattern.startsWith(".") ? host.endsWith(pattern) : host === pattern,
  );
  return allowed ? url : undefined;
}

interface PlannedUpload {
  name: string;
  contentType: string;
  url: URL;
}

/** The uploads of an answer, or why they are not safe to follow. */
function planUploads(
  answer: unknown,
  listed: ReadonlyMap<string, string>,
  apiUrl: URL,
): PlannedUpload[] | string {
  const uploads = (answer as { uploads?: unknown } | null)?.uploads;
  if (!Array.isArray(uploads) || uploads.length === 0) return "the answer lists no file to send";
  const planned: PlannedUpload[] = [];
  for (const item of uploads) {
    const entry = (typeof item === "object" && item !== null ? item : {}) as Record<
      string,
      unknown
    >;
    // the URL is a credential: masked before anything else is done with it
    if (typeof entry.url === "string") {
      registerSecret(entry.url);
      core.setSecret(entry.url);
    }
    const name = typeof entry.name === "string" ? entry.name : "";
    const contentType = typeof entry.content_type === "string" ? entry.content_type : "";
    if (
      entry.method !== "PUT" ||
      !FILE_NAME.test(name) ||
      name.includes("..") ||
      !listed.has(name) ||
      !CONTENT_TYPES[name.slice(name.lastIndexOf(".") + 1).toLowerCase()]?.includes(contentType)
    ) {
      return "the answer has an upload that is not a PUT of a file in the bundle with its own content type; stopping before the files are sent";
    }
    const url = typeof entry.url === "string" ? storageUrl(entry.url, apiUrl) : undefined;
    if (!url) {
      return "the answer has an upload URL that is not a storage host over https; stopping before the files are sent";
    }
    planned.push({ name, contentType, url });
  }
  return planned;
}

/** PUT one file to its signed URL. The run token is never sent here. */
async function putFile(
  upload: PlannedUpload,
  content: Buffer,
  delays: readonly number[],
  deadline: number,
): Promise<"stored" | number> {
  try {
    return await retry(
      async () => {
        const response = await fetch(upload.url, {
          method: "PUT",
          headers: { "content-type": upload.contentType },
          body: new Uint8Array(content),
          // a redirect would be an answer, never a hop to another host
          redirect: "manual",
          signal: AbortSignal.timeout(Math.max(1, Math.min(PUT_TIMEOUT_MS, deadline - Date.now()))),
        });
        // write-once: a 409 is the object from an earlier try
        if (response.ok || response.status === 409) {
          await response.body?.cancel();
          return "stored" as const;
        }
        await response.body?.cancel();
        if (response.status >= 500 || response.status === 429) {
          const error = new HttpStatusError(`HTTP ${response.status}`);
          error.status = response.status;
          throw error;
        }
        return response.status;
      },
      {
        delaysMs: delays,
        label: "evidence file upload",
        shouldRetry: (error) => isTransient(error) && Date.now() < deadline,
      },
    );
  } catch (error) {
    // not the message: a failed fetch can quote the address it went to
    const status = (error as { status?: number } | null)?.status;
    return status ?? 0;
  }
}

/** `sha256sum` output as name -> digest. */
function parseSums(sums: string): Map<string, string> {
  const listed = new Map<string, string>();
  for (const line of sums.split("\n").filter(Boolean)) {
    listed.set(line.slice(line.indexOf("  ") + 2), line.slice(0, 64));
  }
  return listed;
}

/** What went wrong with a request, in a line that is safe to log. */
function causeOf(error: unknown): string {
  const status = (error as { status?: number } | null)?.status;
  if (status) return `HTTP ${status}`;
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  const code = typeof cause?.code === "string" ? ` (${cause.code})` : "";
  return `${errorMessage(error)}${code}`;
}

/**
 * Upload the bundle in `options.dir`. Resolves to what became of it; never rejects.
 */
export async function uploadSignedEvidence(
  options: EvidenceUploadOptions,
): Promise<EvidenceUploadOutcome> {
  const delays = options.retryDelaysMs ?? [2000, 4000];
  const deadline = Date.now() + (options.deadlineMs ?? DEADLINE_MS);
  const within = () => {
    if (Date.now() >= deadline) throw new Error("the upload ran past its deadline");
  };
  const shouldRetry = (error: unknown) => isTransient(error) && Date.now() < deadline;
  const timeout = () => Math.max(1, Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now()));
  try {
    const sums = readFileSync(join(options.dir, SUMS_FILE), "utf8");
    const bundle: unknown = JSON.parse(readFileSync(join(options.dir, BUNDLE_FILE), "utf8"));
    const manifest = readFileSync(join(options.dir, MANIFEST_FILE), "utf8");
    const listed = parseSums(sums);

    const runId = (JSON.parse(manifest) as { run_id?: unknown }).run_id;
    // another workflow run, or another attempt of it (signed again), is other evidence
    const attempt = runnerEnv.GITHUB_RUN_ATTEMPT;
    const key = [
      runId,
      "evidence",
      runnerEnv.GITHUB_RUN_ID,
      attempt && runnerEnv.GITHUB_RUN_ID ? attempt : undefined,
    ]
      .filter((part) => typeof part === "string" && part !== "")
      .join(":");
    if (!KEY.test(key)) return refuse("the run has no id an Idempotency-Key can hold");

    const request = gzipSync(JSON.stringify({ sums, bundle, manifest }));
    if (request.length > MAX_REQUEST_BYTES) {
      return refuse(
        `the request is ${request.length} bytes gzipped, against at most ${MAX_REQUEST_BYTES}`,
      );
    }
    const apiUrl = new URL(resolveApiUrl());

    // 1. the bundle, which the Cloud verifies before it keeps anything
    within();
    const first = await retry(
      async () =>
        retriable(
          await cloudRequest({
            path: EVIDENCE_PATH,
            method: "POST",
            credential: options.token,
            headers: {
              "idempotency-key": key,
              "content-type": "application/json",
              "content-encoding": "gzip",
            },
            body: request,
            redirect: "manual",
            timeoutMs: timeout(),
          }),
        ),
      { delaysMs: delays, label: "evidence upload", shouldRetry },
    );
    if (first.status === 402) {
      log.info(
        `» the organisation's plan keeps no hosted evidence (${await reasonOf(first)}): the signed evidence stays in this run only`,
      );
      return "requires-plan";
    }
    if (!first.ok) return refuse(`the evidence upload was refused (${await reasonOf(first)})`);

    const answer: unknown = await first.json().catch(() => undefined);
    const status = (answer as { status?: unknown } | undefined)?.status;
    if (status === "complete") {
      log.info(`» the signed evidence was already complete (HTTP ${first.status})`);
      return "already-complete";
    }
    const completePath = (answer as { complete_path?: unknown } | undefined)?.complete_path;
    if (typeof completePath !== "string" || !COMPLETE_PATH.test(completePath)) {
      return refuse("the answer has no usable complete_path");
    }
    const planned = planUploads(answer, listed, apiUrl);
    if (typeof planned === "string") return refuse(planned);

    // 2. the files, to their signed URLs, each as signed
    for (const upload of planned) {
      within();
      const content = readFileSync(join(options.dir, upload.name));
      if (createHash("sha256").update(content).digest("hex") !== listed.get(upload.name)) {
        return refuse(`${upload.name} is not what SHA256SUMS lists: nothing more is sent`);
      }
      const result = await putFile(upload, content, delays, deadline);
      if (result !== "stored") {
        return refuse(`sending ${upload.name} failed${result ? ` (HTTP ${result})` : ""}`);
      }
    }

    // 3. completion: the Cloud reads each object back and compares it with SHA256SUMS
    within();
    const done = await retry(
      async () =>
        retriable(
          await cloudRequest({
            path: completePath,
            method: "POST",
            credential: options.token,
            redirect: "manual",
            timeoutMs: timeout(),
          }),
        ),
      { delaysMs: delays, label: "evidence completion", shouldRetry },
    );
    if (!done.ok) {
      return refuse(
        done.status === 422
          ? `the Cloud refused the bundle (${await reasonOf(done)})`
          : `completing the bundle failed (${await reasonOf(done)})`,
      );
    }
    const expires = (
      (await done.json().catch(() => undefined)) as { expires_at?: unknown } | undefined
    )?.expires_at;
    log.info(
      `» uploaded the signed evidence (${planned.length} files${
        typeof expires === "string" ? `, kept until ${plain(expires, 64)}` : ""
      })`,
    );
    return "complete";
  } catch (error) {
    // after the retries: the real cause, so a host that is not allowed is not "unreachable"
    return refuse(causeOf(error));
  }
}

function refuse(why: string): EvidenceUploadOutcome {
  warn(why);
  return "refused";
}
