// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The sandbox runner lives in `@arkwarden/sandbox`. These are the files this repository used to
 * keep a copy of; none of them may come back under `src/`. A second copy would be a runner that
 * ships without the package's fixes, and one a change to the package no longer reaches.
 *
 * Matched by file name, in any directory under `src/`, tests and fixtures included
 * (`shell.test.ts`, `sandboxSeal.namespace.test.ts`): `shell`, `sandboxSeal`, `shellNetwork*`,
 * `shellEgressProxy`, `shellEnv`, `shellHome` and `workspaceCredentials`. What this Action adds
 * to the sandbox has other names (`sandboxHost.ts`, `harnessSeal.ts`, `allowListDefaults.ts`,
 * `networkSummary.ts`) and the agent's tools over it are `shellTool.ts`.
 */
const MOVED_SANDBOX_FILE =
  /^(shell|sandboxSeal|shellNetwork[A-Za-z]*|shellEgressProxy|shellEnv|shellHome|workspaceCredentials)(\..+)?\.ts$/;

/** The files among `paths` (any separator) that carry the name of a file that moved to the package. */
export function movedSandboxFiles(paths: readonly string[]): string[] {
  return paths.filter((path) => MOVED_SANDBOX_FILE.test(path.split(/[\\/]/).pop() ?? path));
}
