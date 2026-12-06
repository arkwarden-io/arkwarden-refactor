import { realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { FEDERATION_TOKEN_FILE_ENV } from "#app/utils/agent/federationEnv";

/**
 * Paths the agent's NATIVE file tools (Read, Grep, Glob, Edit, Write) must not
 * touch, beyond the ones the sandbox package already fences (`.git`, `/proc`, the
 * data dir): the runner's own files and Terraform state.
 *
 * WHY. The MCP shell hides `$RUNNER_TEMP/_runner_file_commands` behind a tmpfs,
 * but the native tools run in the engine's own process tree and see the real
 * directory. `$GITHUB_STATE` there holds what this action saved for its `post:`
 * step, including the Cloud run token (repo-bound, `report:write`, and the key to
 * the repository's stored module credentials). `$GITHUB_ENV` and `$GITHUB_PATH`
 * are WRITE targets that reconfigure every later step of the job, `Edit` included.
 * A `*.tfstate` is a plaintext record of every attribute Terraform read back from
 * the provider, passwords and keys among them, and nothing in this engine opens
 * one: it only lists the tracked ones by path (stateFiles.ts).
 */

/** The native tools a path rule is written for. */
const NATIVE_FS_TOOLS = ["Read", "Grep", "Glob", "Edit", "Write"] as const;

/** Gitignore-style globs for Terraform state, wherever in the tree it sits. */
const TFSTATE_GLOBS = [
  "**/*.tfstate",
  "**/*.tfstate.backup",
  // the copy `terraform state mv|rm|…` writes beside the state it changes
  "**/*.tfstate.*.backup",
] as const;

/** The runner-owned files that carry state between a job's steps. */
const RUNNER_FILE_VARS = [
  "GITHUB_STATE",
  "GITHUB_ENV",
  "GITHUB_PATH",
  "GITHUB_OUTPUT",
  "GITHUB_STEP_SUMMARY",
] as const;

/** What the runner keeps under `$RUNNER_TEMP`, for when the agent's own temp dir shares it. */
const RUNNER_TEMP_SUBDIRS = ["_runner_file_commands", "_github_workflow", "_github_home"] as const;

const isInside = (parent: string, child: string): boolean => {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

interface RunnerDenyPaths {
  /** single files, absolute */
  files: string[];
  /** directories, absolute: everything beneath is denied */
  dirs: string[];
}

/**
 * The runner's files and directories the native tools are fenced out of.
 *
 * `$RUNNER_TEMP` is denied whole unless the agent's own temp dir (`agentTmp`,
 * which holds the diff files it reads) lives beneath it, in which case only the
 * subtrees the runner owns are. The real `$HOME/.config` (gh, git and cloud CLI
 * credentials; the agent's own HOME is its temp dir) and the runner install under
 * `$HOME/runners` (`.credentials`, `.runner`) are denied too. Pure: the
 * environment is an argument.
 */
export function runnerDenyPaths(env: NodeJS.ProcessEnv, agentTmp?: string): RunnerDenyPaths {
  const files = new Set<string>();
  const dirs = new Set<string>();

  for (const name of RUNNER_FILE_VARS) {
    const value = env[name];
    if (value && isAbsolute(value)) files.add(value);
  }

  // the job's OIDC token for Anthropic, wherever the workflow or the action put it
  const federationToken = env[FEDERATION_TOKEN_FILE_ENV];
  if (federationToken && isAbsolute(federationToken)) files.add(federationToken);

  const runnerTemp = env.RUNNER_TEMP;
  if (runnerTemp && isAbsolute(runnerTemp)) {
    if (agentTmp && (agentTmp === runnerTemp || isInside(runnerTemp, agentTmp))) {
      for (const sub of RUNNER_TEMP_SUBDIRS) dirs.add(join(runnerTemp, sub));
    } else {
      dirs.add(runnerTemp);
    }
  }

  const home = env.HOME;
  if (home && isAbsolute(home) && home !== "/") {
    dirs.add(join(home, ".config"));
    dirs.add(join(home, "runners"));
  }
  // GitHub-hosted runners: the install is here whatever HOME says
  dirs.add("/home/runner/runners");

  return { files: [...files], dirs: [...dirs] };
}

/**
 * Claude Code permission rules for {@link runnerDenyPaths} and {@link TFSTATE_GLOBS}.
 * An absolute path is written `//path`, as the `//proc` rules are.
 */
export function nativeReadDenyClaude(env: NodeJS.ProcessEnv, agentTmp?: string): string[] {
  const { files, dirs } = runnerDenyPaths(env, agentTmp);
  const rules: string[] = [];
  for (const tool of NATIVE_FS_TOOLS) {
    for (const file of files) rules.push(`${tool}(/${file})`);
    for (const dir of dirs) rules.push(`${tool}(/${dir}/**)`);
    for (const glob of TFSTATE_GLOBS) rules.push(`${tool}(${glob})`);
  }
  return rules;
}

/**
 * OpenCode `read` and `edit` permission entries for the same surfaces (`edit` is
 * the one permission behind opencode's edit, write, patch and multiedit tools). OpenCode's wildcard
 * `*` crosses `/`, and `external_directory` already denies everything outside the
 * project except `/tmp`, so this covers state inside the checkout and the runner
 * files when the runner's temp dir is under `/tmp`.
 */
export function nativeFileDenyOpencode(
  env: NodeJS.ProcessEnv,
  agentTmp?: string,
): Record<string, "deny"> {
  const { files, dirs } = runnerDenyPaths(env, agentTmp);
  const rules: Record<string, "deny"> = {};
  for (const file of files) rules[file] = "deny";
  for (const dir of dirs) rules[`${dir}/*`] = "deny";
  for (const suffix of ["*.tfstate", "*.tfstate.backup", "*.tfstate.*.backup"]) {
    rules[suffix] = "deny";
  }
  return rules;
}

/** Basenames of Terraform state files: the same set as {@link TFSTATE_GLOBS}. */
const TFSTATE_NAME = /\.tfstate(?:\.backup|\..*\.backup)?$/;

/** The path itself, and where it really points when it exists. */
function pathForms(p: string): string[] {
  try {
    const real = realpathSync(p);
    return real === p ? [p] : [p, real];
  } catch {
    return [p];
  }
}

/**
 * Whether a file the agent names is one its NATIVE tools are fenced out of
 * ({@link runnerDenyPaths} and Terraform state). For the other tools that read a
 * file by path on the agent's behalf and send it somewhere (`upload_file`): they
 * must not be a way round the same fence. `real` is the resolved path of the file;
 * returns the reason it is denied, or `undefined`.
 */
export function nativeReadDenyReason(
  real: string,
  env: NodeJS.ProcessEnv,
  agentTmp?: string,
): "terraform state" | "runner file" | undefined {
  if (TFSTATE_NAME.test(basename(real))) return "terraform state";
  const { files, dirs } = runnerDenyPaths(env, agentTmp);
  for (const file of files) {
    if (pathForms(file).includes(real)) return "runner file";
  }
  for (const dir of dirs) {
    if (pathForms(dir).some((d) => real === d || isInside(d, real))) return "runner file";
  }
  return undefined;
}
