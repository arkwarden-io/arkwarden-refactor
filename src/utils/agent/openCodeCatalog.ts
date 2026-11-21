// OpenCode's model catalogue, put in its cache before OpenCode starts.
//
// OpenCode reads `<cache>/opencode/models.json` first, then the snapshot compiled into
// its own binary, and refreshes from the network in the background. Every run gives the
// agent a fresh HOME, so every run starts with no cache file: on the snapshot, and on
// whichever finishes first, the refresh or the first request. A model released after
// that build then fails with "Model not found" whenever the refresh loses the race.
// Writing the live catalogue into the cache beforehand takes the race away.

import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { errorMessage } from "@infraweaver-io/core/errors";
import { log } from "#app/utils/cli";
import { liveEnv } from "#app/utils/processEnv";

/** The catalogue OpenCode reads when no `OPENCODE_MODELS_URL` says otherwise. */
const CATALOG_URL = "https://models.opencode.ai/api.json";
const DOWNLOAD_TIMEOUT_MS = 15_000;

/** One download per process, whichever cache directories it is then written to. */
let download: Promise<string | undefined> | undefined;

/** Forget the downloaded catalogue. For tests. */
export function resetModelsCatalog(): void {
  download = undefined;
}

/**
 * The catalogue's JSON text, or undefined when it could not be fetched or is not a
 * catalogue. A body that does not parse to a non-empty object is refused, so a captive
 * portal or an error page never replaces OpenCode's own snapshot.
 */
async function fetchModelsCatalog(fetchImpl: typeof fetch): Promise<string | undefined> {
  try {
    const response = await fetchImpl(CATALOG_URL, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = await response.text();
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Object.keys(parsed).length === 0) {
      throw new Error("the response is not a model catalogue");
    }
    return text;
  } catch (err) {
    log.warning(
      `» could not download OpenCode's model catalogue (${errorMessage(err)}); a model released after this OpenCode build may fail with "Model not found"`,
    );
    return undefined;
  }
}

/** Where OpenCode keeps its cache for a process with this environment. */
export function openCodeCacheHome(env: NodeJS.ProcessEnv, home: string = homedir()): string {
  const xdg = env.XDG_CACHE_HOME?.trim();
  return xdg ? xdg : join(home, ".cache");
}

/**
 * Write the live model catalogue to `<cacheHome>/opencode/models.json`. Best-effort: it
 * returns whether the file is in place and never throws, since a run without it is the
 * run that existed before.
 *
 * Left alone when the operator points OpenCode at a catalogue of their own
 * (`OPENCODE_MODELS_URL` names a different file in the cache, `OPENCODE_MODELS_PATH`
 * bypasses it).
 */
export async function seedModelsCatalog(
  cacheHome: string,
  options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  const env = options.env ?? liveEnv();
  if (env.OPENCODE_MODELS_URL || env.OPENCODE_MODELS_PATH) {
    log.debug("» OpenCode's model catalogue is operator-supplied; not seeding the cache");
    return false;
  }
  download ??= fetchModelsCatalog(options.fetchImpl ?? fetch);
  const catalog = await download;
  if (catalog === undefined) return false;
  try {
    const dir = join(cacheHome, "opencode");
    mkdirSync(dir, { recursive: true });
    // rename into place: OpenCode must never read a half-written catalogue
    const staged = join(dir, `models.json.${process.pid}.tmp`);
    writeFileSync(staged, catalog);
    renameSync(staged, join(dir, "models.json"));
    log.debug(`» OpenCode model catalogue seeded in ${dir}`);
    return true;
  } catch (err) {
    log.warning(
      `» could not write OpenCode's model catalogue to ${cacheHome}: ${errorMessage(err)}`,
    );
    return false;
  }
}
