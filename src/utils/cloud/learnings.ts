import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { errorMessage } from "@arkwarden/core/errors";
import { LEARNINGS_FILE } from "#app/brand";
import { readRegularFileBounded } from "#app/mcp/boundedRead";
import { writeHarnessFile } from "#app/mcp/sandboxSeal";
import type { ToolContext } from "#app/mcp/server";
import { untrustedTreeReason } from "#app/mcp/terraform/treeTrust";
import { thirdPartyTextReason } from "#app/mcp/thirdPartyText";
import { log } from "#app/utils/cli";
import { isBackendConfigured } from "#app/utils/cloud/apiUrl";
import { cloudRequest } from "#app/utils/cloud/cloudClient";
import {
  MAX_LEARNINGS_LENGTH,
  truncateAtLineBoundary,
  truncateKeepingNew,
} from "#app/utils/cloud/learningsTruncate";

/**
 * Repo-level learnings — operational facts about a repo (setup steps, test
 * commands, conventions, gotchas) that accumulate across agent runs and feed
 * back into future runs as durable context. Modeled on the PR-summary tmpfile
 * pattern (see src/utils/github/prSummary.ts):
 *
 *   1. server seeds `arkwarden-learnings.md` with the verbatim body of
 *      `Repo.learnings` (or empty for fresh repos), and parses headings
 *      server-side (`utils/learningsToc.ts`) — the parsed TOC is rendered
 *      into the LEARNINGS prompt section, not into the file
 *   2. the agent reads the TOC in the prompt and uses listed line ranges
 *      to read just the sections relevant to the current task — file can
 *      grow large, but only targeted ranges hit the agent's context
 *   3. agent edits the file in place at end-of-run during the reflection
 *      turn (see src/agents/postRun.ts buildLearningsReflectionPrompt)
 *   4. main.ts reads the file back at end-of-run and PATCHes
 *      `/api/repo/[owner]/[repo]/learnings` if the body changed, sending the
 *      seed it started from with the edit so the server merges the two instead
 *      of overwriting a run that saved in the meantime
 *
 * Edit-in-place avoids stuffing the entire learnings list into both the
 * prompt context and an `update_learnings` MCP tool call (which previously
 * required passing the FULL merged list as a string parameter — an
 * output-token tax that grew linearly with the learnings size).
 *
 * Section structure is agent-curated. The reflection prompt teaches
 * hierarchy + a soft 300-line-per-section cap to keep TOC ranges
 * agent-targetable on long-lived repos; there is no fixed taxonomy.
 */

export const LEARNINGS_FILE_NAME = LEARNINGS_FILE;

/** What is read off disk at most, before the length cap applies. */
const MAX_LEARNINGS_FILE_BYTES = 4 * 1024 * 1024;

export function learningsFilePath(tmpdir: string): string {
  return join(tmpdir, LEARNINGS_FILE_NAME);
}

/** seed the rolling learnings tmpfile with the verbatim DB body (or empty
 * string for fresh repos). returns the absolute path. the parsed TOC is
 * carried separately via `RepoSettings.learningsHeadings` and rendered
 * into the prompt by `resolveInstructions`, so the file on disk is just
 * the body — no markers, no scaffold, no in-file TOC. */
export async function seedLearningsFile(params: {
  tmpdir: string;
  current: string | null;
}): Promise<string> {
  const path = learningsFilePath(params.tmpdir);
  await mkdir(dirname(path), { recursive: true });
  // the temp dir is writable by every earlier sandboxed command: never write through a planted link
  writeHarnessFile(path, params.current ?? "", 0o644);
  return path;
}

/** read the agent-edited learnings file. returns null when the file is
 * missing or unreadable (treated as "no change"). caps content at the
 * server's max length to avoid a 400 round-trip. given the run's `seed`, an
 * over-cap body sheds seeded lines first so the run's own additions survive. */
export async function readLearningsFile(path: string, seed?: string): Promise<string | null> {
  // the file is the agent's, in a directory its shell can write: never follow a link planted at it
  const read = readRegularFileBounded(path, MAX_LEARNINGS_FILE_BYTES, { followSymlinks: false });
  if (read.kind !== "text") return null;
  const body = read.text.trim();
  return seed === undefined
    ? truncateAtLineBoundary(body, MAX_LEARNINGS_LENGTH)
    : truncateKeepingNew(body, MAX_LEARNINGS_LENGTH, seed);
}

/**
 * Read the agent-edited repo-level learnings tmpfile and PATCH it, with the seed it
 * started from, to `Repo.learnings`.
 *
 * Best-effort: any failure is logged and does not affect the run's success
 * status. Skips the PATCH when the file is byte-trim-identical to its seed —
 * the agent didn't touch it, so writing the same content back would just
 * burn a `LearningsRevision` row and an API round-trip.
 *
 * `ctx.toolState.model` is forwarded so `LearningsRevision.model` keeps
 * populating; it powers the per-revision attribution badge in the UI
 * history view.
 *
 * `learningsPersistAttempted` guards against double-execution between the
 * normal end-of-run path and the SIGINT/SIGTERM handler.
 */
export async function persistLearnings(ctx: ToolContext): Promise<void> {
  const filePath = ctx.toolState.learningsFilePath;
  if (!filePath) return;
  if (ctx.toolState.learningsPersistAttempted) return;
  ctx.toolState.learningsPersistAttempted = true;
  // dormant open-core seam: with no backend configured (standalone BYOK), there
  // is nowhere to persist repo learnings — no-op silently instead of PATCHing
  // the default marketing host and warning on its 404.
  if (!isBackendConfigured()) {
    log.debug("no backend configured (API_URL unset) — skipping learnings persist");
    return;
  }
  // The agent that edited this file read attacker-controlled text (a fork's pull
  // request, a comment from a non-collaborator), and what it writes is served to
  // later runs of the repository. Nothing from such a run is persisted.
  const untrusted =
    untrustedTreeReason() ??
    ctx.toolState.untrustedTextReason ??
    thirdPartyTextReason(ctx.toolState, ctx.payload?.cwd ?? process.cwd());
  if (untrusted) {
    log.info(`» learnings not saved: ${untrusted}`);
    return;
  }
  const current = await readLearningsFile(filePath, ctx.toolState.learningsSeed ?? "");
  if (current === null) {
    log.debug(`learnings tmpfile missing or unreadable at ${filePath} — skipping persist`);
    return;
  }
  const seed = ctx.toolState.learningsSeed?.trim() ?? "";
  if (current === seed) {
    log.debug("learnings tmpfile unchanged from seed — skipping persist");
    return;
  }
  try {
    const response = await cloudRequest({
      path: `/api/repo/${ctx.repo.owner}/${ctx.repo.name}/learnings`,
      method: "PATCH",
      credential: ctx.apiToken,
      json: {
        learnings: current,
        // the body this run started from: the server replays the run's edit (seed -> learnings)
        // onto whatever is stored now, so a run that finished while this one was editing is not
        // overwritten. an unseeded run sends none and replaces the body whole, as before.
        ...(ctx.toolState.learningsSeed === undefined ? {} : { seed }),
        model: ctx.toolState.model,
      },
      timeoutMs: 10_000,
    });
    if (!response.ok) {
      const error = await response.text().catch(() => "(no body)");
      // promoted from debug → warning: this path means the agent edited the
      // file (we already short-circuited the unchanged-from-seed case above)
      // but the PATCH dropped it on the floor. silently losing real work is
      // worse than the noise of a CI warning.
      log.warning(`learnings persist failed (${response.status}): ${error}`);
      return;
    }
    log.info("» learnings updated");
  } catch (err) {
    log.warning(`learnings persist failed: ${errorMessage(err)}`);
  }
}
