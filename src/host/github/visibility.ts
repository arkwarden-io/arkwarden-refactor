// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from "node:fs";
import { parseVisibility, type RepositoryVisibility } from "#app/host/visibility";

/**
 * The visibility a repository object states (an event's `repository`, or the REST answer for
 * the repository): its `visibility`, else its `private` flag. `undefined` when it states neither.
 */
function visibilityOfRepository(repository: unknown): RepositoryVisibility | undefined {
  if (typeof repository !== "object" || repository === null) return undefined;
  const { visibility, private: isPrivate } = repository as {
    visibility?: unknown;
    private?: unknown;
  };
  const stated = parseVisibility(visibility);
  if (stated) return stated;
  if (isPrivate === true) return "private";
  if (isPrivate === false) return "public";
  return undefined;
}

/** The visibility an event payload states for its repository, `undefined` when it does not. */
export function visibilityFromEvent(raw: unknown): RepositoryVisibility | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  return visibilityOfRepository((raw as { repository?: unknown }).repository);
}

/**
 * The repository's visibility on GitHub Actions: from the event payload (`GITHUB_EVENT_PATH`),
 * else from the repository as the run already read it with the job token (`undefined` when it
 * did not), else unknown. Never throws: a visibility nobody could learn is unknown, which counts
 * as public.
 */
export function resolveRepositoryVisibility(input: {
  eventPath: string | undefined;
  repository: unknown;
  readFile?: (path: string) => string;
}): RepositoryVisibility | undefined {
  if (input.eventPath) {
    try {
      const read = input.readFile ?? ((path: string) => readFileSync(path, "utf-8"));
      const stated = visibilityFromEvent(JSON.parse(read(input.eventPath)));
      if (stated) return stated;
    } catch {
      // an unreadable event: the repository decides
    }
  }
  return visibilityOfRepository(input.repository);
}
