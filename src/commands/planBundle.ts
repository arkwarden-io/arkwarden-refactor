import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import * as core from "@actions/core";
import { errorMessage } from "@arkwarden/core/errors";
import arg from "arg";
import { buildPlanBundle, serializePlanBundle } from "#app/mcp/terraform/planBundle";
import { collectCloudCredentials, planOneRoot } from "#app/mcp/terraform/tools/plan";
import { isUnfingerprintable, planTreeFingerprint } from "#app/mcp/terraform/treeFingerprint";
import { configureTerraformSandbox, parseToolsNetwork, resolveRoots, run } from "#app/scan/index";
import { runnerEnv } from "#app/utils/processEnv";

/**
 * `arkwarden-refactor plan-bundle <dir> --trust-tree --out <bundle.json>` — the plan
 * job of a split workflow: the one job that holds the cloud role and runs no model.
 *
 * It plans EVERY Terraform root under `<dir>` exactly as the `terraform_plan` tool
 * does (init, a saved plan, a stability re-plan, the egress allow-list the shell's
 * Terraform runs under), redacts each root's `terraform show -json`, and writes one
 * document `{ sha, fingerprint, roots: [{ dir, stable, plan }] }` bound to the commit
 * and the tree it read ([[planBundle]]). The agent job and the `plan-verdict` job
 * read it; neither needs a credential.
 *
 * FAIL CLOSED, WRITE NOTHING. Any root that cannot be planned or read back, a tree
 * that is not a git checkout, a plan run that changed the files it was planning: the
 * command exits non-zero and leaves no output file (an earlier one is removed first,
 * so a failed run cannot be mistaken for a fresh one). The raw plan files live in a
 * temporary directory that is removed on every path and never reach `--out`.
 *
 * `--trust-tree` is required because this runs the tree's providers and data sources
 * with the job's credentials in the environment: the workflow that calls it is the
 * one deciding the tree may be run (an `environment` with required reviewers, and the
 * `plan-preflight` command, are the gates the examples put in front of it).
 */

const USAGE = `usage: <prog> plan-bundle [dir] --trust-tree --out <bundle.json>

Plan every Terraform root under dir (default: the current directory) and write one
redacted bundle bound to the commit and tree it read. Runs terraform with the cloud
credentials in this job's environment: only for a tree you trust.

options:
  --trust-tree           the tree may be executed (required)
  --out <file>           where to write the bundle (required)
  --env-allow <names>    of the cloud variables Terraform is given (AWS_*, ARM_*, AZURE_*,
                         GOOGLE_*, TF_VAR_*, TF_TOKEN_*, TF_CLI_*), pass only these exact names,
                         separated by commas (default: all of them)
  --tools-network <spec> the egress policy for terraform (same syntax as the tools_network input)
  -h, --help             show help`;

export async function runPlanBundleCli(params: {
  args: string[];
  prog: string;
  showHelp?: boolean;
}): Promise<void> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(params.args);
  } catch (error) {
    console.error(`plan-bundle: ${errorMessage(error)}\n`);
    console.error(USAGE.replace("<prog>", params.prog));
    process.exitCode = 2;
    return;
  }
  if (params.showHelp || parsed["--help"]) {
    console.log(USAGE.replace("<prog>", params.prog));
    return;
  }
  const outRaw = parsed["--out"];
  if (outRaw === undefined || parsed._.length > 1) {
    console.error(`plan-bundle: --out and at most one directory are required\n`);
    console.error(USAGE.replace("<prog>", params.prog));
    process.exitCode = 2;
    return;
  }
  if (parsed["--trust-tree"] !== true) {
    console.error(
      "plan-bundle: refused. It runs `terraform init` and `plan` on the directory with this job's " +
        "cloud credentials in the environment, which executes whatever providers and data sources the " +
        "tree names. Pass --trust-tree only for a tree this workflow has decided may be run.",
    );
    process.exitCode = 2;
    return;
  }
  const dir = resolve(parsed._[0] ?? ".");
  const out = isAbsolute(outRaw) ? outRaw : resolve(outRaw);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    console.error(`plan-bundle: not a directory: ${dir}`);
    process.exitCode = 1;
    return;
  }
  // a stale bundle must not outlive a failed run
  rmSync(out, { force: true });

  let scratch: string | undefined;
  try {
    const sha = headCommit(dir);
    const fingerprint = planTreeFingerprint(dir);
    if (isUnfingerprintable(fingerprint)) {
      throw new Error(
        "the tree could not be read in full, so it has no fingerprint to bind a plan to",
      );
    }
    configureTerraformSandbox(parseToolsNetwork(parsed["--tools-network"]));
    // the saved plans hold attribute values: they go to a directory of their own, never the repository
    scratch = mkdtempSync(join(tmpdir(), "arkwarden-plan-bundle-"));
    const allow = parsed["--env-allow"];
    const creds = collectCloudCredentials(
      allow === undefined ? undefined : new Set(allow.split(/[\s,]+/).filter(Boolean)),
    );
    const roots: Parameters<typeof buildPlanBundle>[0]["roots"] = [];
    // one root at a time: each init writes its root's `.terraform`, and providers share plugin directories
    for (const root of resolveRoots(dir)) {
      const label = root.relDir || ".";
      const outcome = await planOneRoot(root.absDir, creds, scratch, false, true);
      if (!outcome.ran) {
        throw new Error(`root ${label} was not planned: ${outcome.skipReason ?? "unknown reason"}`);
      }
      if (outcome.planJson === undefined) {
        throw new Error(`root ${label} was planned but its plan could not be read back as JSON`);
      }
      roots.push({
        dir: label,
        stable: outcome.stable ?? false,
        stabilityReason: outcome.stabilityReason,
        showJson: outcome.planJson,
      });
    }
    // a provider or data source ran code in this tree: if it left the files different, the plan
    // describes something that is no longer there
    if (planTreeFingerprint(dir) !== fingerprint || headCommit(dir) !== sha) {
      throw new Error(
        "the tree changed while it was being planned, so the plan does not describe it",
      );
    }
    const bundle = buildPlanBundle({ sha, fingerprint, roots, credentials: creds });
    mkdirSync(dirname(out), { recursive: true });
    const text = serializePlanBundle(bundle);
    writeFileSync(out, text);
    // the agent job verifies the bundle against this digest (ARKWARDEN_PLAN_BUNDLE_SHA256), so the
    // workflow must carry it from this job's output, not from the artifact it travels in
    const digest = createHash("sha256").update(text).digest("hex");
    console.log(
      `plan-bundle: ${bundle.roots.length} root(s) planned at ${sha.slice(0, 12)}, written to ${out}`,
    );
    console.log(`plan-bundle: sha256 ${digest}`);
    if (runnerEnv.GITHUB_ACTIONS === "true") core.setOutput("bundle-sha256", digest);
  } catch (error) {
    rmSync(out, { force: true });
    console.error(`plan-bundle: ${errorMessage(error)}`);
    process.exitCode = 1;
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

function headCommit(dir: string): string {
  const head = run("git", ["rev-parse", "HEAD"], dir);
  const sha = head.stdout.trim();
  if (head.status !== 0 || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha)) {
    throw new Error(
      "the directory is not a git checkout with a commit, so a plan cannot be bound to one",
    );
  }
  return sha;
}

function parseArgs(argv: string[]) {
  return arg(
    {
      "--out": String,
      "--trust-tree": Boolean,
      "--tools-network": String,
      "--env-allow": String,
      "--help": Boolean,
      "-h": "--help",
    },
    { argv, permissive: false },
  );
}
