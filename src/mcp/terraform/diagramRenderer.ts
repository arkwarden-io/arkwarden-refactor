/**
 * The program that turns a review's graph into a diagram, fetched when the `diagram` input
 * is on. It is AGPL software of its own: the engine never imports or bundles it, it only
 * downloads one pinned file, checks it against its sha256 and runs it as a separate `node`
 * process (see `reviewDiagram.ts`). The checked bytes stay in this process's memory and reach
 * that process on its stdin: nothing is written to disk, so nothing another process on the
 * runner can write to (the model's shell among them) stands between the check and the run.
 *
 * The URL and the hash live in `diagramRenderer.json`, the one place they are written, and
 * `test/dockerfileToolPins.test.ts` checks that no other file repeats them.
 */
import { createHash } from "node:crypto";
import pin from "./diagramRenderer.json" with { type: "json" };

export const DIAGRAM_RENDERER_URL: string = pin.url;
export const DIAGRAM_RENDERER_SHA256: string = pin.sha256;

/** The whole download, connection and body, is given this long: a review is not held up for a picture. */
export const DIAGRAM_FETCH_TIMEOUT_MS = 15_000;

/** The pinned file is about 1.2 MB; anything near this is not it. */
const MAX_RENDERER_BYTES = 8 * 1024 * 1024;

export interface RendererFetchDeps {
  fetch: typeof fetch;
  timeoutMs: number;
}

const defaultFetchDeps: RendererFetchDeps = {
  fetch: (input, init) => fetch(input, init),
  timeoutMs: DIAGRAM_FETCH_TIMEOUT_MS,
};

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Download the pinned renderer and return its bytes, once their sha256 matches the pin. Throws, with a message safe for the log, on a failed or slow
 * download, a body too large, or a hash that is not the pin.
 */
export async function fetchDiagramRenderer(
  deps: RendererFetchDeps = defaultFetchDeps,
): Promise<Uint8Array> {
  let bytes: Uint8Array;
  try {
    const response = await deps.fetch(DIAGRAM_RENDERER_URL, {
      signal: AbortSignal.timeout(deps.timeoutMs),
    });
    if (!response.ok) throw new Error(`the download answered ${response.status}`);
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > MAX_RENDERER_BYTES) throw new Error("the download is too large");
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (err) {
    const timedOut =
      err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    throw new Error(
      timedOut
        ? `the download took longer than ${Math.round(deps.timeoutMs / 1000)}s`
        : `the download failed (${err instanceof Error ? err.message : "unknown error"})`,
    );
  }
  if (bytes.length > MAX_RENDERER_BYTES) throw new Error("the download is too large");
  if (sha256Hex(bytes) !== DIAGRAM_RENDERER_SHA256) {
    throw new Error("the download does not match its pinned sha256, so it is not used");
  }
  return bytes;
}
