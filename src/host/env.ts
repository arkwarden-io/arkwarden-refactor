// SPDX-License-Identifier: AGPL-3.0-or-later

import { CiContextError } from "#app/host/types";

/** An environment as the context readers take it: `liveEnv()` in production, a literal in a test. */
export type Env = Readonly<Record<string, string | undefined>>;

/** The value of a variable the host always sets; a missing or empty one is a setup error, named. */
export function required(env: Env, name: string): string {
  const value = env[name];
  if (value === undefined || value === "") {
    throw new CiContextError(`${name} is not set; this does not look like a ${hostOf(name)} job`);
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

function hostOf(name: string): string {
  return name.startsWith("GITHUB_") ? "GitHub Actions" : "Azure Pipelines";
}
