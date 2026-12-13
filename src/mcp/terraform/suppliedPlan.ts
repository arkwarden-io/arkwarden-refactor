/**
 * The plan JSON a workflow supplied, read once for the run.
 *
 * The cloud-name rules judge only LITERAL names in source. A name built from
 * variables is a value only a plan knows, so when the workflow already left a
 * `terraform show -json` document in the workspace the scan reads the planned
 * names from it. ArkWarden never runs a plan for this and `terraform_plan` stores
 * none: the document comes from the workflow, which holds the cloud credentials.
 *
 * WHERE IT IS FOUND is the way the policy gate and `detect_plan_drift` find theirs:
 * `$ARKWARDEN_PLAN_JSON_PATH` (an operator-set path, a redacted plan from the job
 * that holds the cloud role) or else a `plan.json` / `tfplan.json` in the workspace
 * that git does not track. A plan committed to the repository is ignored, because a
 * pull request could otherwise supply a plan whose names all pass.
 *
 * READ ONCE, KEPT IN THE SCAN SESSION. The scan, the standards report and the
 * ✗→✓ re-scan must all judge the same plan: a plan finding that vanished because
 * the file was gone by the re-scan would read as fixed. The re-scan therefore gets
 * the plan the scan read, not a fresh read.
 *
 * Nothing is read unless the repository opted in with a `naming:` block, since
 * only the cloud-name rules read a plan.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { toPosixRepoPath } from "#app/mcp/terraform/gitScope";
import { type PlanFile, parseTerraformPlanFile } from "#app/mcp/terraform/plan";
import type { ScanContext, ScanPayload } from "#app/mcp/terraform/scanContext";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { run } from "#app/mcp/terraform/subprocess";
import { log } from "#app/utils/cli";
import { actionEnv } from "#app/utils/processEnv";

/** the plan JSON a workflow step conventionally leaves in the workspace. */
export const PLAN_JSON_NAMES = ["plan.json", "tfplan.json"];

/**
 * A plan JSON a workflow step left in the workspace. One COMMITTED to the
 * repository is refused: a PR could otherwise supply its own "plan" that passes
 * every rule, and the gate would judge that instead of the configuration.
 *
 * Compared case-insensitively, because on a Windows or macOS runner a committed
 * `Plan.json` IS `plan.json`. And when git cannot answer (no `.git`, a dubious-
 * ownership refusal) the file is refused too: "could not tell" is not "untracked".
 */
export function findWorkflowPlanJson(cwd: string, notes: string[]): string | null {
  const present = PLAN_JSON_NAMES.filter((name) => existsSync(join(cwd, name)));
  if (present.length === 0) return null;
  const listing = run("git", ["ls-files", "-z"], cwd);
  if (listing.status !== 0) {
    notes.push(
      `${present.join(", ")} ignored — git could not say whether it is committed, and only a plan the workflow produced is judged`,
    );
    return null;
  }
  const tracked = new Set(listing.stdout.split("\0").map((p) => toPosixRepoPath(p).toLowerCase()));
  for (const name of present) {
    if (tracked.has(name.toLowerCase())) {
      notes.push(
        `${name} is committed to the repository — ignored; only a plan the workflow produced is judged`,
      );
      continue;
    }
    return join(cwd, name);
  }
  return null;
}

/** The largest plan document read: a plan is parsed whole, so one far beyond this is a hole, not a plan. */
const MAX_PLAN_BYTES = 64 * 1024 * 1024;

/** Read and parse the plan at `path`; undefined (with the reason logged) when it is not a plan. */
function readPlan(path: string): PlanFile | undefined {
  try {
    if (statSync(path).size > MAX_PLAN_BYTES) {
      log.warning(
        `» ${path} is larger than ${MAX_PLAN_BYTES} bytes — the supplied plan is ignored`,
      );
      return undefined;
    }
    const plan = parseTerraformPlanFile(readFileSync(path, "utf-8"));
    // `terraform show -json` always states its format version; a state file or any
    // other JSON document would otherwise read as a plan with nothing to judge.
    if (plan.formatVersion === "") {
      log.warning(`» ${path} is not a Terraform plan JSON — the supplied plan is ignored`);
      return undefined;
    }
    return plan;
  } catch (error) {
    // Only the kind of error: a parser message can quote the plan, and a plan can hold secrets.
    const kind = error instanceof SyntaxError ? "not valid JSON" : "unreadable";
    log.warning(
      `» ${path} could not be read as a Terraform plan JSON (${kind}) — the supplied plan is ignored`,
    );
    return undefined;
  }
}

/**
 * The plan the workflow supplied, or undefined when it supplied none (or the
 * repository has not opted in to the rules that read one). The first call reads;
 * every later call in the run returns the same plan, absent or not.
 */
export function suppliedPlanFor(ctx: {
  payload: Pick<ScanPayload, "cwd" | "naming">;
  toolState: ScanContext["toolState"];
}): PlanFile | undefined {
  if (!ctx.payload.naming) return undefined;
  const session = scanSessionOf(ctx.toolState);
  if (session.suppliedPlan) return session.suppliedPlan.plan;
  const cwd = ctx.payload.cwd ?? process.cwd();
  const notes: string[] = [];
  const configured = actionEnv.ARKWARDEN_PLAN_JSON_PATH;
  const path = configured ? resolve(cwd, configured) : findWorkflowPlanJson(cwd, notes);
  for (const note of notes) log.info(`» supplied plan: ${note}`);
  const plan = path ? readPlan(path) : undefined;
  session.suppliedPlan = { plan };
  return plan;
}
