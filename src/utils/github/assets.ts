import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { log } from "#app/utils/cli";
import { mapWithConcurrency } from "#app/utils/concurrency";

// github image hosts that appear in issue/PR/review/comment markdown.
//  - github.com/user-attachments/assets/... and github.com/<owner>/<repo>/assets/...
//    are the raw urls present in *unrendered* bodies (the MCP tools return these);
//    fetching them needs the installation token.
//  - {private-user-images,user-images,camo}.githubusercontent.com/... are the signed
//    urls produced by body_html→turndown (see resolveBody); they self-authenticate via
//    a jwt/signature in the query string and must be fetched WITHOUT an Authorization
//    header (sending the token to the CDN would leak it).
const ASSET_HOST = String.raw`(?:github\.com\/(?:user-attachments\/assets|[^/\s]+\/[^/\s]+\/assets)\/|(?:private-user-images|user-images|camo)\.githubusercontent\.com\/)`;
const MARKDOWN_IMAGE = new RegExp(String.raw`!\[[^\]]*\]\((https:\/\/${ASSET_HOST}[^\s"')]+)`, "g");
const HTML_IMAGE = new RegExp(String.raw`<img[^>]+src=["'](https:\/\/${ASSET_HOST}[^"'\s]+)`, "g");

// Bound the download of an attacker-controlled (PR/issue/comment-sourced) asset
// url: a hung or oversized response must not stall the run or exhaust memory.
const ASSET_FETCH_TIMEOUT_MS = 20_000;
const MAX_ASSET_BYTES = 50 * 1024 * 1024;
// Budgets for the whole run, since the bodies are outsider-authored: how many assets one
// body may pull, and how many assets / bytes every body in this process may pull together.
const MAX_ASSETS_PER_BODY = 20;
const MAX_ASSETS_PER_RUN = 60;
const MAX_ASSET_BYTES_PER_RUN = 200 * 1024 * 1024;
const budget = { assets: 0, bytes: 0 };

/** Resets the per-run asset budget. Test seam; a run is one process. */
export function resetAssetBudget(): void {
  budget.assets = 0;
  budget.bytes = 0;
}

// Only this host path takes the installation token. `github.com/<owner>/<repo>/assets/` is
// attacker-nameable (any repo), so it is fetched anonymously like the signed CDN hosts.
const TOKEN_PATH_PREFIX = "/user-attachments/assets/";

/** A dot segment (`..`, `%2e`, in any case or mix) that the fetch URL parser would resolve. */
const DOT_SEGMENT = /\.\.|%2e/i;

/** True only for the exact https://github.com/user-attachments/assets/ path the token may ride to. */
function takesInstallationToken(parsed: URL): boolean {
  return (
    parsed.protocol === "https:" &&
    parsed.hostname === "github.com" &&
    parsed.port === "" &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.pathname.startsWith(TOKEN_PATH_PREFIX)
  );
}

const ALLOWED_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".gif",
  ".webp",
  ".svg",
  ".mp4",
  ".mov",
  ".webm",
]);

/**
 * downloads any github-hosted image/video assets referenced in `markdown` to
 * `<tmpdir>/assets` and rewrites the urls to the local file paths, so the agent can
 * read screenshots directly instead of relying on remote (often short-lived, signed)
 * urls. unique urls are downloaded once and every occurrence is rewritten. assets that
 * fail to download are left untouched.
 */
export async function downloadAssetsInMarkdown(
  markdown: string,
  tmpdir: string,
  githubToken: string,
): Promise<string> {
  const urls = new Set<string>();
  for (const match of markdown.matchAll(MARKDOWN_IMAGE)) urls.add(match[1]!);
  for (const match of markdown.matchAll(HTML_IMAGE)) urls.add(match[1]!);

  if (urls.size === 0) return markdown;

  let ordered = [...urls];
  if (ordered.length > MAX_ASSETS_PER_BODY) {
    log.warning(
      `[assets] ${ordered.length} assets in one body; downloading the first ${MAX_ASSETS_PER_BODY}`,
    );
    ordered = ordered.slice(0, MAX_ASSETS_PER_BODY);
  }
  const runRoom = Math.max(0, MAX_ASSETS_PER_RUN - budget.assets);
  if (ordered.length > runRoom) {
    log.warning(`[assets] per-run asset budget (${MAX_ASSETS_PER_RUN}) reached; skipping the rest`);
    ordered = ordered.slice(0, runRoom);
  }
  budget.assets += ordered.length;
  if (ordered.length === 0) return markdown;

  const assetsDir = path.join(tmpdir, "assets");
  fs.mkdirSync(assetsDir, { recursive: true });

  log.debug(`[assets] found ${urls.size} asset(s), downloading ${ordered.length}`);

  // Downloads run concurrently, bounded. Serially, a PR body with a dozen
  // screenshots cost the SUM of a dozen fetches before the agent could start, and
  // each of those fetches is allowed 20s — so a handful of slow-but-not-timing-out
  // assets could hold the whole run at the starting line for minutes. The
  // downloads are independent (distinct urls, content-addressed filenames), so
  // nothing about the result depends on their order.
  const downloaded = await mapWithConcurrency(ordered, ASSET_DOWNLOAD_CONCURRENCY, (url) =>
    downloadAsset(url, assetsDir, githubToken),
  );

  // One pass over the markdown instead of one `replaceAll` per asset. The old
  // loop re-scanned and rebuilt the entire body for every url, which on a long
  // issue thread with many attachments is quadratic in body length for no reason.
  const replacements = new Map<string, string>();
  for (const [index, localPath] of downloaded.entries()) {
    // A failed download leaves its url untouched, exactly as before.
    if (localPath) replacements.set(ordered[index]!, localPath);
  }
  return replaceAll(markdown, replacements);
}

/** Bound on concurrent asset fetches. Enough to hide per-request latency on a
 *  body with several screenshots, low enough not to look like abuse to the
 *  attachment CDN or to spike memory (each response is buffered whole, capped at
 *  {@link MAX_ASSET_BYTES}). */
const ASSET_DOWNLOAD_CONCURRENCY = 5;

/**
 * Substitute every key of `replacements` in `text` in ONE pass, via a single
 * alternation.
 *
 * Longest-key-first ordering is load-bearing, not a micro-optimisation. GitHub
 * attachment urls routinely share a prefix, and a `.replaceAll` loop that happened
 * to process the shorter url first would rewrite the middle of the longer one,
 * producing a mangled path that points at nothing. Alternation is first-match-wins,
 * so ordering the branches longest-first makes the longer url always win. One pass
 * also means a substituted local path is never itself rewritten by a later key.
 */
function replaceAll(text: string, replacements: Map<string, string>): string {
  if (replacements.size === 0) return text;
  const pattern = [...replacements.keys()]
    .sort((a, b) => b.length - a.length)
    .map((key) => RegExp.escape(key))
    .join("|");
  return text.replace(new RegExp(pattern, "g"), (match) => replacements.get(match) ?? match);
}

async function downloadAsset(
  url: string,
  assetsDir: string,
  githubToken: string,
): Promise<string | null> {
  // only user-attachments needs the installation token; the githubusercontent CDN urls
  // carry their own signature and `github.com/<owner>/<repo>/assets/` is not ours to
  // authenticate. The decision is made on the PARSED url and exactly that href is fetched,
  // so a dot-segment path cannot pass a string check and then resolve elsewhere. A raw url
  // with a dot segment is never fetched. `redirect: "follow"` (undici default) strips the
  // Authorization header on cross-origin hops, so the token never reaches S3/the CDN.
  const parsed = new URL(url);
  if (DOT_SEGMENT.test(parsed.pathname) || DOT_SEGMENT.test(url.split(/[?#]/, 1)[0]!)) {
    log.warning(`[assets] skipping ${url}: dot segment in path`);
    return null;
  }
  const needsAuth = takesInstallationToken(parsed);

  try {
    const res = await fetch(parsed.href, {
      headers: needsAuth ? { Authorization: `Bearer ${githubToken}` } : {},
      signal: AbortSignal.timeout(ASSET_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      log.warning(`[assets] failed to download ${url}: ${res.status}`);
      return null;
    }

    const remaining = MAX_ASSET_BYTES_PER_RUN - budget.bytes;
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > Math.min(MAX_ASSET_BYTES, remaining)) {
      log.warning(`[assets] skipping ${url}: ${declared} bytes exceeds ${MAX_ASSET_BYTES} cap`);
      return null;
    }

    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > Math.min(MAX_ASSET_BYTES, MAX_ASSET_BYTES_PER_RUN - budget.bytes)) {
      log.warning(`[assets] skipping ${url}: body exceeds the asset byte budget`);
      return null;
    }
    budget.bytes += buffer.length;
    const ext = resolveExtension(url, res.headers.get("content-type"));
    const filename = `${crypto.createHash("sha256").update(url).digest("hex").slice(0, 16)}${ext}`;
    const localPath = path.join(assetsDir, filename);
    fs.writeFileSync(localPath, buffer);
    log.debug(`[assets] downloaded ${url} to ${localPath}`);
    return localPath;
  } catch (e) {
    log.warning(`[assets] error downloading ${url}: ${e}`);
    return null;
  }
}

/** picks a safe, whitelisted file extension from the url path or response content-type. */
function resolveExtension(url: string, contentType: string | null): string {
  const fromPath = path.extname(new URL(url).pathname).toLowerCase();
  if (ALLOWED_EXTENSIONS.has(fromPath)) return fromPath;
  if (fromPath === ".jpeg") return ".jpg";

  const ct = contentType?.toLowerCase() ?? "";
  if (ct.includes("jpeg") || ct.includes("jpg")) return ".jpg";
  if (ct.includes("gif")) return ".gif";
  if (ct.includes("webp")) return ".webp";
  if (ct.includes("svg")) return ".svg";
  if (ct.includes("mp4")) return ".mp4";
  if (ct.includes("quicktime") || ct.includes("mov")) return ".mov";
  if (ct.includes("webm")) return ".webm";
  return ".png";
}
