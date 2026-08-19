import { spawnSync } from "node:child_process";
import { resolveEnv } from "@infraweaver-io/core/secrets";
import { DEFAULT_MAX_BUFFER } from "@infraweaver-io/sandbox/shell";
import { log } from "#app/utils/cli";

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
    // one shared definition of the output cap: big `terraform show -json` /
    // scanner SARIF output far exceeds node's 1 MiB spawnSync default.
    maxBuffer: DEFAULT_MAX_BUFFER,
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

// which Terraform-compatible CLI answered, resolved lazily from the first real
// invocation (not a separate probe) and memoised so the fallback is attempted at
// most once per process. `undefined` = not yet resolved.
let resolvedTfCli: "terraform" | "tofu" | undefined;

/** test seam — forget the resolved CLI so a test can exercise both branches. */
export function resetTerraformCliCache(): void {
  resolvedTfCli = undefined;
}

/**
 * Run a Terraform CLI command, preferring `terraform` and transparently falling
 * back to OpenTofu (`tofu`) when `terraform` is ABSENT from PATH (ENOENT). The two
 * share the exact surface the engine uses (fmt / validate / init / plan / show),
 * and the licence posture already prefers OpenTofu (Terraform is BUSL) — so an
 * OpenTofu-only runner keeps full fmt/validate/plan coverage instead of reporting
 * everything skipped. The fallback is probed via the FIRST real command (no
 * separate `version` call, so a mocked runner that answers `fmt`/`init`/`plan`
 * needs no extra stubbing) and the chosen binary is memoised for the rest of the
 * process — the one-time resolution to `tofu` is logged so the operator sees which
 * CLI ran. When BOTH are absent the terraform result (missing) is returned so the
 * caller degrades to "skipped" exactly as before. `runner` is injectable for tests.
 */
export function runTf(
  args: string[],
  cwd: string,
  extraEnv?: Record<string, string>,
  runner: typeof run = run,
): RunResult {
  if (resolvedTfCli) return runner(resolvedTfCli, args, cwd, extraEnv);
  const tf = runner("terraform", args, cwd, extraEnv);
  if (!tf.missing) {
    resolvedTfCli = "terraform";
    return tf;
  }
  const tofu = runner("tofu", args, cwd, extraEnv);
  if (!tofu.missing) {
    resolvedTfCli = "tofu";
    log.info("» terraform not found on PATH — using OpenTofu (tofu) for fmt/validate/plan");
    return tofu;
  }
  // neither installed — return terraform's missing result (caller skips).
  return tf;
}
