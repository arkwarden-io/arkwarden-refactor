// Codex credential write-back — the work the GitHub Actions `post:` hook does.
//
// THIS IS WHY `CODEX_AUTH_JSON` HAS TO LIVE IN ARKWARDEN'S OWN SECRET STORE,
// NOT IN GITHUB ACTIONS SECRETS. The refresh chain rotates on every use; this
// PUTs the rotated chain back to ArkWarden Postgres so the next run starts
// from a fresh token. GH Actions secrets are read-only at runtime — there is
// no API to write them back from inside a job — so a token stashed there
// silently goes stale on the first refresh and the next run fails.
//
// The job: detect a Codex auth refresh by diffing the on-disk auth.json against
// the original refresh token (saved to GH Actions state by
// src/agents/opencode.ts), convert OpenCode's auth shape back to Codex CLI
// shape, and PUT it to /api/runtime/secret.
//
// BEST-EFFORT, BY DESIGN. Every failure path logs and returns; none throws. The
// workflow has already finished by the time this runs, so failing it would turn
// a missed credential refresh into a red build — and the user's fallback is
// simply to re-run `arkwarden-refactor auth codex`. The cost of that choice is that a
// bug here is SILENT, which is why the outcome is returned rather than only
// logged: it gives the behaviour a surface a test can hold.
//
// Imports here MUST stay stdlib-only (plus `#app/*` siblings) — GHA runs the
// post-hook directly from the checked-out action repo, which has no
// node_modules for sha-pinned consumers. Enforced by
// `entryPost.stdlibOnly.test.ts`, which walks this module transitively.

import { readFileSync } from "node:fs";
import { PRODUCT_NAME } from "#app/brand";
import { detectCodexRefresh } from "#app/utils/agent/codexRefreshDetect";
import { cloudFetch } from "#app/utils/cloud/cloudFetchCore";
import * as core from "#app/utils/github/ghaCore";

/**
 * What the write-back did. Every value except `persisted` is a no-op — the
 * distinctions exist so a caller (and a test) can tell "nothing needed doing"
 * from "something was wrong and we gave up".
 */
export type CodexWritebackOutcome =
  | "no-state"
  | "malformed-state"
  | "incomplete-state"
  | "auth-file-missing"
  | "auth-file-unreadable"
  | "unchanged"
  | "persisted"
  | "rejected"
  | "request-failed";

/** The GH Actions state `src/agents/opencode.ts` saves for us. */
type WritebackState = {
  apiToken: string;
  authPath: string;
  originalRefresh: string;
};

/**
 * Persist a refreshed Codex auth chain back to the ArkWarden secret store.
 *
 * Never throws: the caller is a `post:` hook running after the job has already
 * reported its result.
 */
export async function runCodexWriteback(): Promise<CodexWritebackOutcome> {
  const raw = core.getState("codex_writeback");
  if (!raw) {
    core.info("codex post-hook: no writeback state — skipping");
    return "no-state";
  }

  let state: WritebackState;
  try {
    state = JSON.parse(raw) as WritebackState;
  } catch (err) {
    core.warning(`codex post-hook: malformed writeback state — ${err}`);
    return "malformed-state";
  }
  if (!state.apiToken || !state.authPath || !state.originalRefresh) {
    core.warning("codex post-hook: incomplete writeback state — skipping");
    return "incomplete-state";
  }

  // ONE read, and only ENOENT means there is nothing to write back. A separate
  // `existsSync` first reads EACCES (a directory another runner user owns, a
  // chmod 700 parent) as "not found" and logs it at info level, so a rotated
  // refresh chain was lost with nothing to say why.
  let authFileContent: string;
  try {
    authFileContent = readFileSync(state.authPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      core.info(`codex post-hook: ${state.authPath} not found — nothing to write back`);
      return "auth-file-missing";
    }
    core.warning(`codex post-hook: cannot read ${state.authPath} — ${err}`);
    return "auth-file-unreadable";
  }

  const refreshedCodexJson = detectCodexRefresh({
    authFileContent,
    originalRefresh: state.originalRefresh,
  });
  if (!refreshedCodexJson) {
    core.info("codex post-hook: refresh chain unchanged — no writeback needed");
    return "unchanged";
  }

  try {
    const response = await cloudFetch({
      path: "/api/runtime/secret",
      method: "PUT",
      headers: {
        authorization: `Bearer ${state.apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "CODEX_AUTH_JSON",
        value: refreshedCodexJson,
      }),
    });
    if (!response.ok) {
      const body = (await response.text().catch(() => "")).slice(0, 200);
      core.warning(`codex post-hook: writeback returned ${response.status}: ${body}`);
      return "rejected";
    }
    core.info(`codex post-hook: refreshed CODEX_AUTH_JSON persisted to ${PRODUCT_NAME}`);
    return "persisted";
  } catch (err) {
    core.warning(`codex post-hook: writeback failed — ${err}`);
    return "request-failed";
  }
}
