// SPDX-License-Identifier: AGPL-3.0-or-later

import { CiContextError } from "#app/host/types";

/** An environment as the context readers take it: `liveEnv()` in production, a literal in a test. */
export type Env = Readonly<Record<string, string | undefined>>;

/** The value of a variable the host always sets; a missing or empty one is a setup error, named. */
export function required(env: Env, name: string): string {
  const value = env[name];
  if (value === undefined || value === "") {
    throw new CiContextError(
      `${name} is not set; this does not look like a job on ${hostOf(name)} (supported hosts: ${HOST_NAMES})`,
    );
  }
  return value;
}

export function optional(env: Env, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === "" ? undefined : value;
}

/** `refs/heads/main` becomes `main`; a name without the prefix is returned as it is. */
export function branchName(ref: string): string {
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
}

/** The CI hosts the engine recognises, as the setup error names them. */
const HOST_NAMES = "GitHub Actions, Azure Pipelines, GitLab CI, Bitbucket Pipelines";

/** Which CI a missing variable belongs to, judged by its prefix. */
function hostOf(name: string): string {
  const own = name.startsWith("GITHUB_")
    ? "GitHub Actions"
    : name.startsWith("CI_") || name.startsWith("GITLAB_")
      ? "GitLab CI"
      : name.startsWith("BITBUCKET_")
        ? "Bitbucket Pipelines"
        : "Azure Pipelines";
  return own;
}
