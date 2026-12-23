import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveEnv } from "@arkwarden/core/secrets";
import { resolveWithinCwd } from "@arkwarden/sandbox/pathSafety";
import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk, toolSkip } from "#app/mcp/shared";
import {
  notRunReason,
  PLAN_JSON_NAMES,
  resolveToolSelection,
  runTreeToolSandboxedSync,
  SUBPROCESS_TIMEOUT_MS,
  treeToolRefusal,
  treeToolRoute,
  untrustedTreeReason,
  workspaceToolBinary,
} from "#app/scan/index";
import { log } from "#app/utils/cli";

/**
 * Policy-as-code gate (OPA/Conftest). An optional, opt-in tool that runs
 * the operator's own Rego policies against the Terraform plan JSON (or the HCL),
 * so an org's policy-as-code can gate a remediation/generation the same way the
 * deterministic scanners do — pairs with prevent recurrence. ArkWarden is
 * an ORCHESTRATOR here, never a redistributor: it invokes the external
 * `conftest` (OPA) binary as a separate process and consumes its normalized
 * output. Degrades green — when conftest isn't installed or no policy dir
 * exists, it returns `ok: false` with a `code` and never fails the run.
 *
 * The parsing is pure + unit-tested; the tool just shells out and parses.
 */

interface PolicyFailure {
  /** the policy rule message (the human-readable violation). */
  msg: string;
  /** the file conftest evaluated (repo-relative when conftest reported it). */
  file: string;
  /** "failure" (a deny) or "warning" (a warn). */
  level: "failure" | "warning";
}

export interface PolicyResult {
  /** true when there were zero failures (warnings don't fail the gate). */
  passed: boolean;
  failures: PolicyFailure[];
  warnings: PolicyFailure[];
  /** total tests conftest ran (across files), for a confidence signal. */
  tested: number;
}

interface ConftestResultEntry {
  filename?: string;
  namespace?: string;
  successes?: number;
  failures?: { msg?: string }[];
  warnings?: { msg?: string }[];
}

/**
 * Parse `conftest test --output json` output into a normalized PolicyResult.
 * Conftest emits an array of per-file result objects, each with `failures` /
 * `warnings` / `successes`. Pure; tolerant of malformed/empty input (returns a
 * clean pass). A non-empty `failures` anywhere means the gate did NOT pass;
 * warnings are surfaced but don't fail it.
 */
export function parseConftestOutput(stdout: string): PolicyResult {
  let parsed: ConftestResultEntry[];
  try {
    const raw = JSON.parse(stdout || "[]");
    parsed = Array.isArray(raw) ? raw : [];
  } catch {
    return { passed: true, failures: [], warnings: [], tested: 0 };
  }
  const failures: PolicyFailure[] = [];
  const warnings: PolicyFailure[] = [];
  let tested = 0;
  for (const entry of parsed) {
    const file = entry.filename || "(plan)";
    const fails = entry.failures ?? [];
    const warns = entry.warnings ?? [];
    tested += (entry.successes ?? 0) + fails.length + warns.length;
    for (const f of fails)
      failures.push({
        msg: f.msg || "policy violation",
        file,
        level: "failure",
      });
    for (const w of warns)
      warnings.push({ msg: w.msg || "policy warning", file, level: "warning" });
  }
  return { passed: failures.length === 0, failures, warnings, tested };
}

/** the default dirs a repo keeps Rego policies in (checked in order). */
export const DEFAULT_POLICY_DIRS = ["policy", "policies", ".conftest"];

/** conftest reads its config from the directory it runs in. */
export const CONFTEST_CONFIG = "conftest.toml";

/**
 * Whether the policy's `conftest.toml` chooses the Rego namespaces itself
 * (a top-level `namespace` or `all-namespaces` key). conftest ranks a flag above
 * its config file, so passing `--all-namespaces` would silently override that
 * choice. A key under a `[table]` header is not conftest's, so it does not count.
 */
export function conftestSelectsNamespaces(conftestCwd: string): boolean {
  let raw: string;
  try {
    raw = readFileSync(join(conftestCwd, CONFTEST_CONFIG), "utf-8");
  } catch {
    return false;
  }
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith("[")) return false;
    if (/^(["']?)(namespace|all-namespaces)\1\s*=/.test(t)) return true;
  }
  return false;
}

/**
 * Every Rego namespace, not conftest's default `main` — a policy in another
 * package must not pass by never being evaluated — unless the repo's own
 * `conftest.toml` picks them, in which case that choice is the policy.
 */
export function namespaceArgs(conftestCwd: string): string[] {
  return conftestSelectsNamespaces(conftestCwd) ? [] : ["--all-namespaces"];
}

/**
 * The REAL path of `rel` when it exists inside `cwd`, else null. conftest opens what it is
 * given by name, so every path handed to it, the conventional ones included, is the
 * confined real path: a committed `policy` or `plan.json` link that leaves the workspace is
 * treated as absent, and conftest is not handed a link to follow.
 */
function existingWithinCwd(cwd: string, rel: string): string | null {
  let abs: string;
  try {
    abs = resolveWithinCwd(cwd, rel);
  } catch {
    return null;
  }
  return existsSync(abs) ? abs : null;
}

/** the first conventional plan JSON present in the workspace, or null. */
function findPlanJson(cwd: string): string | null {
  for (const candidate of PLAN_JSON_NAMES) {
    const abs = existingWithinCwd(cwd, candidate);
    if (abs) return abs;
  }
  return null;
}

type ConftestRun =
  | { ok: true; result: PolicyResult }
  | { ok: false; code: "conftest_not_installed" | "conftest_failed"; message: string };

/** conftest in the sandbox, shaped like the `spawnSync` result the host run produces. */
function sandboxedConftest(
  args: string[],
  cwd: string,
): { status: number | null; stdout: string; stderr: string; error?: Error } {
  const r = runTreeToolSandboxedSync("conftest", args, cwd, SUBPROCESS_TIMEOUT_MS);
  if (r.missing) {
    return {
      status: null,
      stdout: "",
      stderr: "",
      error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
    };
  }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Run conftest over `targetFile` with the Rego in `policyDir`. Never throws. */
export function runConftest(
  cwd: string,
  policyDir: string,
  targetFile: string,
  extraArgs: string[] = [],
): ConftestRun {
  const args = ["test", "--output", "json", ...extraArgs, "-p", policyDir, targetFile];
  // the Rego is the tree's own, and OPA can make HTTP requests and read files from it: it
  // runs where the agent's shell runs, with no route out, or not at all (see treeTools.ts)
  const route = treeToolRoute();
  if (route === "refused") {
    return { ok: false, code: "conftest_failed", message: treeToolRefusal("conftest") };
  }
  // on the host, by absolute path from outside the checkout (see workspaceTool.ts)
  const hostConftest = route === "sandbox" ? undefined : workspaceToolBinary("conftest");
  const r =
    route === "sandbox"
      ? sandboxedConftest(args, cwd)
      : hostConftest === undefined
        ? {
            status: null,
            stdout: "",
            stderr: "",
            error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
          }
        : spawnSync(hostConftest, args, {
            cwd,
            encoding: "utf-8",
            env: resolveEnv("restricted") as NodeJS.ProcessEnv,
            stdio: ["ignore", "pipe", "pipe"],
            maxBuffer: 64 * 1024 * 1024,
            // bound a hung conftest (e.g. a policy that pulls a remote bundle).
            timeout: SUBPROCESS_TIMEOUT_MS,
          });
  if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") {
    return {
      ok: false,
      code: "conftest_not_installed",
      message:
        "conftest (OPA) is not installed — policy_check is opt-in and best-effort; install conftest to enable it",
    };
  }
  // conftest exits non-zero when a policy DENY fires — that's a normal
  // denial (JSON on stdout), not a tool error. But it ALSO exits non-zero
  // when it couldn't evaluate at all (bad policy, parse error, no tests) —
  // there it emits nothing parseable. Distinguish: a non-zero exit that
  // yielded no evaluated tests AND no failures/warnings is a real error, so
  // report it as a skip rather than a false PASS. A genuine denial has
  // failures > 0 and flows through to `passed: false`.
  const result = parseConftestOutput(r.stdout);
  const evaluated = result.tested > 0 || result.failures.length > 0 || result.warnings.length > 0;
  if (r.status !== 0 && !evaluated) {
    return {
      ok: false,
      code: "conftest_failed",
      message: `conftest could not evaluate the target: ${r.stderr.trim().slice(0, 300) || "unknown error"}`,
    };
  }
  return { ok: true, result };
}

/** resolve the policy dir to use: the explicit arg, else the first default dir
 * that exists. Returns null when none is found. */
function resolvePolicyDir(cwd: string, explicit: string | undefined): string | null {
  if (explicit) {
    // Confine the agent-supplied dir to the workspace so it can't load Rego from
    // outside the repo; escape degrades to a skip (same doctrine as the siblings).
    return existingWithinCwd(cwd, explicit);
  }
  for (const d of DEFAULT_POLICY_DIRS) {
    const abs = existingWithinCwd(cwd, d);
    if (abs) return abs;
  }
  return null;
}

/** Why `tools_enabled` keeps conftest from running, or undefined when it may run. */
export function conftestOffReason(payload: LocalToolContext["payload"]): string | undefined {
  const selection = resolveToolSelection(payload);
  if (selection.enabled("conftest")) return undefined;
  return selection.offReason("conftest") ?? "disabled by tools_enabled";
}

const PolicyCheckParams = type({
  "target?": type.string.describe(
    "the file conftest evaluates — a terraform plan JSON (preferred; produce it with `terraform show -json plan.tfplan`) or an HCL file. Default: ./plan.json, then ./tfplan.json, in the workspace.",
  ),
  "policy_dir?": type.string.describe(
    "dir holding the Rego policies. Default: the first of ./policy, ./policies, ./.conftest that exists.",
  ),
});

export function PolicyCheckTool(ctx: LocalToolContext) {
  return tool({
    name: "policy_check",
    description:
      "Run the repo's own policy-as-code (Rego) against the Terraform plan/HCL via the external `conftest` " +
      "(OPA) binary, so org policy can gate a fix. Opt-in and degrades green — returns `ok: false` " +
      "(never fails the run) when conftest isn't installed, tools_enabled switches it off or no policy dir is present. On success returns " +
      "`passed` (false when any policy DENY fired), the `failures` and `warnings` (each with msg + file), and " +
      "the count `tested`. When `passed` is false, treat it like a failed validate: fix the violation or " +
      "label the PR needs-human — do NOT push past a policy denial.",
    parameters: PolicyCheckParams,
    execute: execute(async ({ target, policy_dir }) => {
      // the Rego under ./policy is the checked-out tree's, and OPA can make HTTP requests from
      // it (`http.send`): on a tree that must not be executed it is code from the pull request
      if (untrustedTreeReason() !== undefined) {
        return toolSkip("tree_untrusted", notRunReason("`conftest`"));
      }
      const off = conftestOffReason(ctx.payload);
      if (off !== undefined) {
        return toolSkip("conftest_not_enabled", `conftest not run: ${off}`);
      }
      const cwd = ctx.payload.cwd ?? process.cwd();
      const policyDir = resolvePolicyDir(cwd, policy_dir);
      if (!policyDir) {
        return toolSkip(
          "no_policy_dir",
          "no Rego policy dir found (looked for ./policy, ./policies, ./.conftest, or the policy_dir arg) — policy_check is opt-in",
        );
      }
      // resolve the target file: explicit arg, else a conventional plan JSON.
      let targetFile: string | null = null;
      if (target) {
        // Confine the agent-supplied target to the workspace (see resolvePolicyDir).
        targetFile = existingWithinCwd(cwd, target);
        if (!targetFile) {
          return toolSkip(
            "target_not_found",
            `policy target '${target}' not found in the workspace`,
          );
        }
      } else {
        targetFile = findPlanJson(cwd);
        if (!targetFile) {
          return toolSkip(
            "no_target",
            "no plan JSON to evaluate — produce one with `terraform show -json plan.tfplan > plan.json`, or pass `target`",
          );
        }
      }
      // the same namespaces the engine's policy gate evaluates, so this reading
      // and the `policy-gate` verdict cannot disagree on which rules exist.
      const run = runConftest(cwd, policyDir, targetFile, namespaceArgs(cwd));
      if (!run.ok) return toolSkip(run.code, run.message);
      const { result } = run;
      log.info(
        `» policy_check: ${result.passed ? "PASS" : "FAIL"} — ${result.failures.length} failure(s), ${result.warnings.length} warning(s) over ${result.tested} test(s)`,
      );
      return toolOk({
        passed: result.passed,
        policy_dir: policyDir,
        target: targetFile,
        failure_count: result.failures.length,
        warning_count: result.warnings.length,
        failures: result.failures,
        warnings: result.warnings,
        tested: result.tested,
      });
    }),
  });
}
