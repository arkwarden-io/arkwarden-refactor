// SPDX-License-Identifier: AGPL-3.0-or-later

import { GitHubClient } from "#app/host/github/client";
import type { GitHostWriter } from "#app/host/types";
import type { OctokitWithPlugins } from "#app/utils/github/github";

/**
 * The writer for the repository a tool context addresses. The tool contexts carry an Octokit, so
 * this is the GitHub writer; when a context can address another host it picks the adapter here and
 * the call sites do not change. Building one is free (no request), so callers do not keep it.
 */
export function writerOf(target: {
  octokit: OctokitWithPlugins;
  repo: { owner: string; name: string };
}): GitHostWriter {
  return new GitHubClient(target.octokit, target.repo);
}
