import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isPathAllowed } from "@arkwarden/sandbox/glob";
import { type } from "arktype";
import { resolveAllowedPaths } from "#app/mcp/guardrails";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk, toolSkip } from "#app/mcp/shared";
import { run as runSubprocess, SUBPROCESS_TIMEOUT_MS } from "#app/mcp/terraform/subprocess";
import { assertToolchainIntegrity } from "#app/mcp/terraform/toolchainIntegrity";
import {
  runTreeToolSandboxedSync,
  treeToolRefusal,
  treeToolRoute,
} from "#app/mcp/terraform/treeTools";
import { notRunReason, untrustedTreeReason } from "#app/mcp/terraform/treeTrust";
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

/**
 * terratag reads the provider schema of the initialised tree, which starts the tree's own
 * provider binaries, and rewrites the files in place. It runs in the sandbox, with no route
 * out (the tree is already initialised), or not at all where CI has no sandbox to give.
 */
const routedRun: typeof runSubprocess = (cmd, args, cwd, extraEnv) => {
  const route = treeToolRoute();
  if (route === "sandbox") return runTreeToolSandboxedSync(cmd, args, cwd, SUBPROCESS_TIMEOUT_MS);
  if (route === "refused") {
    return {
      status: -1,
      stdout: "",
      stderr: treeToolRefusal("terratag"),
      missing: false,
      refused: true,
    };
  }
  return runSubprocess(cmd, args, cwd, extraEnv);
};

const realRunners: TagRunners = { run: routedRun };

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

/**
 * The files terratag will actually rewrite, as real paths — its own selection,
 * not a recursive walk. terratag takes `<dir>/*.tf` plus `*.tf` in every module
 * directory `terraform init` recorded in `.terraform/modules/modules.json`, and
 * resolves symlinks before writing. A check over any other set validates files
 * it will not touch and misses ones it will: a module call to `../shared` or a
 * symlinked `.tf` writes outside the directory the caller named.
 */
function terratagFiles(dir: string): string[] {
  const dirs = [dir];
  const manifest = join(dir, ".terraform", "modules", "modules.json");
  if (existsSync(manifest)) {
    let modules: unknown;
    try {
      modules = (JSON.parse(readFileSync(manifest, "utf8")) as { Modules?: unknown }).Modules;
    } catch {
      throw new Error(`terraform_tag refused: cannot read ${manifest} (re-run terraform init)`);
    }
    for (const m of Array.isArray(modules) ? modules : []) {
      const moduleDir = (m as { Dir?: unknown } | null)?.Dir;
      if (typeof moduleDir !== "string") continue;
      // terratag skips a recorded module whose directory is gone.
      try {
        dirs.push(realpathSync(join(dir, moduleDir)));
      } catch {}
    }
  }
  const files = new Set<string>();
  for (const d of dirs) {
    for (const name of readdirSync(d)) {
      if (name.endsWith(".tf")) files.add(realpathSync(join(d, name)));
    }
  }
  return [...files];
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

  // terratag reads the provider schema of an initialised tree, which starts its providers
  if (untrustedTreeReason() !== undefined) {
    return toolSkip("tree_untrusted", notRunReason("`terratag`"));
  }

  const entries = Object.entries(params.tags).filter(([k]) => k.trim().length > 0);
  if (entries.length === 0) {
    throw new Error("terraform_tag: `tags` must carry at least one non-empty key");
  }
  const tags = Object.fromEntries(entries);

  // real paths on both sides: a symlinked `dir` would otherwise pass a string
  // containment check while terratag writes wherever it points.
  const cwd = realpathSync(resolve(ctx.payload.cwd ?? process.cwd()));
  const inside = (abs: string) => {
    const rel = relative(cwd, abs);
    return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  };
  const requested = resolve(cwd, params.dir ?? ".");
  const target = existsSync(requested) ? realpathSync(requested) : requested;
  if (!inside(target)) {
    throw new Error(`terraform_tag: \`dir\` must stay inside the workspace (got ${params.dir})`);
  }
  const relDir = toPosix(relative(cwd, target)) || ".";
  if (!existsSync(target)) {
    return toolSkip("no_terraform_files", `no .tf files under ${relDir}`);
  }

  // terratag rewrites files itself, outside the agent's edit tools — so the
  // allowed-paths policy that push_branch enforces after the fact is checked
  // HERE, before a byte is written. Fail closed on the first file the run
  // could not have touched by hand. A file outside the workspace, or inside
  // `.terraform/` (a downloaded module, never part of the PR), is refused
  // outright: no allowed_paths entry makes that write reviewable.
  const absFiles = terratagFiles(target);
  const escapes = absFiles.filter(
    (f) => !inside(f) || toPosix(relative(cwd, f)).split("/").includes(".terraform"),
  );
  if (escapes.length > 0) {
    throw new Error(
      "terraform_tag refused: terratag would rewrite files outside the workspace or inside " +
        ".terraform/ (a symlinked .tf, or a module directory recorded in modules.json):\n" +
        escapes.map((v) => `  - ${v}`).join("\n"),
    );
  }
  const files = absFiles.map((f) => toPosix(relative(cwd, f)));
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
    // rewrite in place: no `<file>.terratag.tf` twins. terratag still renames
    // every file it rewrites to `<file>.bak` first, whatever this flag says —
    // those are removed after the run so the PR diff is the tag change alone.
    "-rename=false",
    `-keep-existing-tags=${keepExisting}`,
  ];
  if (params.filter) args.push(`-filter=${params.filter}`);
  if (params.skip) args.push(`-skip=${params.skip}`);

  const before = snapshot(cwd, files);
  const priorBackups = new Set(files.filter((f) => existsSync(join(cwd, `${f}.bak`))));
  const r = runners.run("terratag", args, cwd);
  if (r.refused) return toolSkip("sandbox_unavailable", r.stderr);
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

  for (const f of files) {
    if (!priorBackups.has(f)) rmSync(join(cwd, `${f}.bak`), { force: true });
  }

  // terratag logs a file it could not process and carries on, exiting 0 — so a
  // zero status alone would report a partly-tagged tree as done.
  const failed = [
    ...`${r.stderr}\n${r.stdout}`.matchAll(
      /\[ERROR\] failed to process (.+?) due to an? (?:error|exception)/g,
    ),
  ].map((m) => m[1]);
  const filesAfter = terratagFiles(target).map((f) => toPosix(relative(cwd, f)));
  const after = snapshot(cwd, filesAfter);
  const changed_files = files.filter((f) => before.get(f) !== after.get(f));
  // anything terratag created that was not there before (a stray `.terratag.tf`
  // would mean the in-place flag was not honoured) — surfaced, never hidden.
  const new_files = filesAfter.filter((f) => !before.has(f));
  if (failed.length > 0) {
    throw new Error(
      `terratag failed on ${failed.length} file(s) and exited 0 with the rest tagged — revert ` +
        `or finish by hand:\n${failed.map((f) => `  - failed: ${f}`).join("\n")}` +
        changed_files.map((f) => `\n  - changed: ${f}`).join(""),
    );
  }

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
      "files; terratag's `.bak` copies are removed), keeping any value the resource already carries " +
      "unless `keep_existing` is false. Bounded by the run's allowed_paths BEFORE it writes: refuses if " +
      "any `.tf` terratag would rewrite (`dir`'s own `.tf` files plus every module directory " +
      "`terraform init` recorded) is outside them, outside the workspace, or under `.terraform/`. " +
      "Needs the directory `terraform init`-ed (call terraform_validate or terraform_plan first) " +
      "because terratag reads the installed provider schema to know which types take tags. Returns the " +
      "files it changed — verify with terraform_validate before opening the PR.",
    parameters: TerraformTagParams,
    mutates: true,
    reach: "local",
    execute: execute(async (params: TerraformTagInput) => runTag(ctx, params)),
  });
}
