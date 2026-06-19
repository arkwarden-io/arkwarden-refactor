import { spawnSync } from "node:child_process";
import { resolveEnv } from "#app/utils/secrets";

export type RunResult = { status: number; stdout: string; stderr: string; missing: boolean };

/**
 * Hard wall-clock cap on any single scanner/terraform invocation. Bounds a hung
 * subprocess (e.g. `terraform init`/`plan` stalling on a private registry, a
 * tflint plugin fetch that never returns) so it can't block the run forever.
 * Generous (5 min) so it only ever fires on a genuine hang, never a slow-but-
 * progressing plan. A timeout surfaces as a non-zero/`-1` status the caller
 * already treats as "this scanner did not produce results".
 */
export const SUBPROCESS_TIMEOUT_MS = 300_000;

/**
 * Run a scanner without throwing. Terraform tools exit non-zero when they FIND
 * issues, so a non-zero status is normal, not an error. `missing` is set when
 * the binary isn't on PATH (ENOENT) — the scanner then degrades to "skipped"
 * rather than failing the run (a tool being absent must not block).
 *
 * `extraEnv` opts a specific command back into a needed credential: the scanners
 * run with a restricted env that strips every `*_KEY`/secret, but infracost
 * legitimately needs its `INFRACOST_API_KEY`. resolveEnv(object) merges the
 * restricted base with the explicit vars, so only the named keys get through.
 */
export function run(
  cmd: string,
  args: string[],
  cwd: string,
  extraEnv?: Record<string, string>,
): RunResult {
  const result = spawnSync(cmd, args, {
    cwd,
    encoding: "utf-8",
    // restricted env: keeps PATH/HOME, strips secrets so a scanner (or a tflint
    // plugin) can't exfiltrate credentials. `extraEnv` re-admits only the named vars.
    env: resolveEnv(extraEnv ?? "restricted") as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
    timeout: SUBPROCESS_TIMEOUT_MS,
  });
  if (result.error) {
    // ENOENT = binary absent (degrade to "skipped"); a timeout (ETIMEDOUT, or a
    // SIGTERM kill on timeout) is a real failure surfaced as status -1, which the
    // scanner callers already treat as "no results from this tool".
    const missing = (result.error as NodeJS.ErrnoException).code === "ENOENT";
    return { status: -1, stdout: "", stderr: result.error.message, missing };
  }
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    missing: false,
  };
}
