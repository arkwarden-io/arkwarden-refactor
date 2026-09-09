import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { isPathAllowed } from "@infraweaver-io/sandbox/glob";
import { type } from "arktype";
import { resolveAllowedPaths } from "#app/mcp/guardrails";
import type { LocalToolContext } from "#app/mcp/localContext";
import { walkTfFiles } from "#app/mcp/modules";
import { execute, tool, toolOk, toolSkip } from "#app/mcp/shared";
import { run as runSubprocess } from "#app/mcp/terraform/subprocess";
import { assertToolchainIntegrity } from "#app/mcp/terraform/toolchainIntegrity";
import { resolveToolSelection } from "#app/utils/prompt/toolSelection";

const TerraformTagParams = type({
  tags: type({ "[string]": "string" }).describe(
    'the tag set to apply, key → value (e.g. {"Owner":"platform","CostCentre":"1234"}); merged into every taggable resource\'s `tags`',
  ),
  "dir?": type.string.describe(
    "directory to tag, relative to the workspace root; omit for the whole workspace. Must already be `terraform init`-ed (terratag reads the provider schema)",
  ),
  "filter?": type.string.describe(
    "regex of resource TYPES to tag (e.g. `aws_s3_bucket|aws_dynamodb_table`); omit for every taggable type",
  ),
  "skip?": type.string.describe(
    "regex of resource TYPES to leave alone (applied after `filter`, e.g. `^aws_iam_`)",
  ),
  "keep_existing?": type.boolean.describe(
    "when a resource already carries one of the tags, keep its value (default true); false lets the new value win",
  ),
});

export type TerraformTagInput = typeof TerraformTagParams.infer;

/** the one subprocess seam, so the tool is testable without a terratag binary. */
export interface TagRunners {
  run: typeof runSubprocess;
}

const realRunners: TagRunners = { run: runSubprocess };

/** the guardrail helper wants the run-level context; the local tool context
 *  carries exactly the fields it reads (allowedPaths, docs, toolsEnabled,
 *  selectedMode), so the narrowing is by shape, not by lying. */
type PathPolicyContext = Parameters<typeof resolveAllowedPaths>[0];

function sha(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

function snapshot(cwd: string, files: string[]): Map<string, string | null> {
  return new Map(files.map((f) => [f, sha(join(cwd, f))]));
}

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

export function runTag(
  ctx: LocalToolContext,
  params: TerraformTagInput,
  runners: TagRunners = realRunners,
) {
  // licence gate first: terratag is MPL-2.0, so like tflint it runs only when
  // the operator named it in tools_enabled.
  const selection = resolveToolSelection(ctx.payload);
  if (!selection.enabled("terratag")) {
    return toolSkip(
      "terratag_not_enabled",
      selection.offReason("terratag") ?? "terratag is disabled by tools_enabled",
    );
  }

  const entries = Object.entries(params.tags).filter(([k]) => k.trim().length > 0);
  if (entries.length === 0) {
    throw new Error("terraform_tag: `tags` must carry at least one non-empty key");
  }
  const tags = Object.fromEntries(entries);

  const cwd = resolve(ctx.payload.cwd ?? process.cwd());
  const target = resolve(cwd, params.dir ?? ".");
  if (target !== cwd && !target.startsWith(cwd + sep)) {
    throw new Error(`terraform_tag: \`dir\` must stay inside the workspace (got ${params.dir})`);
  }
  const relDir = toPosix(relative(cwd, target)) || ".";

  // terratag rewrites files itself, outside the agent's edit tools — so the
  // allowed-paths policy that push_branch enforces after the fact is checked
  // HERE, before a byte is written. Fail closed on the first file the run
  // could not have touched by hand.
  const files = walkTfFiles(target).map((f) => toPosix(relDir === "." ? f : join(relDir, f)));
  if (files.length === 0) {
    return toolSkip("no_terraform_files", `no .tf files under ${relDir}`);
  }
  const allowed = resolveAllowedPaths(ctx as unknown as PathPolicyContext);
  const violations = files.filter((f) => !isPathAllowed(f, allowed));
  if (violations.length > 0) {
    throw new Error(
      `terraform_tag refused: terratag would rewrite files outside the allowed paths [${allowed.join(", ")}]. ` +
        "Narrow `dir` or widen allowed_paths for this run:\n" +
        violations.map((v) => `  - ${v}`).join("\n"),
    );
  }

  assertToolchainIntegrity("terratag", cwd);

  const keepExisting = params.keep_existing ?? true;
  const args = [
    `-dir=${target}`,
    `-tags=${JSON.stringify(tags)}`,
    // rewrite in place: no `<file>.terratag.tf` twins and no `.tf.bak` copies,
    // so the PR diff is the tag change and nothing else.
    "-rename=false",
    `-keep-existing-tags=${keepExisting}`,
  ];
  if (params.filter) args.push(`-filter=${params.filter}`);
  if (params.skip) args.push(`-skip=${params.skip}`);

  const before = snapshot(cwd, files);
  const r = runners.run("terratag", args, cwd);
  if (r.missing) {
    return toolSkip(
      "terratag_not_installed",
      "terratag is not on PATH — install it in the workflow first",
    );
  }
  if (r.status !== 0) {
    const tail = (r.stderr || r.stdout).trim().split(/\r?\n/).slice(-8).join("\n");
    throw new Error(`terratag exited ${r.status}${tail ? `:\n${tail}` : ""}`);
  }

  const filesAfter = walkTfFiles(target).map((f) => toPosix(relDir === "." ? f : join(relDir, f)));
  const after = snapshot(cwd, filesAfter);
  const changed_files = files.filter((f) => before.get(f) !== after.get(f));
  // anything terratag created that was not there before (a stray `.terratag.tf`
  // would mean the in-place flag was not honoured) — surfaced, never hidden.
  const new_files = filesAfter.filter((f) => !before.has(f));

  return toolOk({
    ran: true,
    dir: relDir,
    tags,
    keep_existing: keepExisting,
    files_considered: files.length,
    changed_files,
    new_files,
    next: "run terraform_validate, then read the diff: terratag adds/merges a `tags` argument per resource and nothing else should have moved",
  });
}

export function TerraformTagTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_tag",
    description:
      "Apply a tag set to every taggable resource under a directory with env0's terratag (MPL-2.0 — " +
      "runs only when `terratag` is named in tools_enabled). The mechanical fix for a 'missing required " +
      "tags' finding: merges the given tags into each resource's `tags` argument IN PLACE (no renamed " +
      "files, no backups), keeping any value the resource already carries unless `keep_existing` is false. " +
      "Bounded by the run's allowed_paths BEFORE it writes: refuses if any `.tf` under `dir` is outside " +
      "them. Needs the directory `terraform init`-ed (call terraform_validate or terraform_plan first) " +
      "because terratag reads the installed provider schema to know which types take tags. Returns the " +
      "files it changed — verify with terraform_validate before opening the PR.",
    parameters: TerraformTagParams,
    mutates: true,
    execute: execute(async (params: TerraformTagInput) => runTag(ctx, params)),
  });
}
