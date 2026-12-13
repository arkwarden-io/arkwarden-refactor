// Credential files a workflow step left in the workspace or the runner's temp dir, hidden from
// the sandboxed shell the same way `homeSealCommands` hides the ones under the runner's home.
//
// WHY. The shell may reach github.com (git module sources need it), and the allow-list limits
// destinations, not what is sent there: a steered shell that can read a credential file could
// `git push` it to a repository of the attacker's, with a token of the attacker's own. The
// shell's environment carries no token (`shellEnv`), but earlier steps leave files behind:
// `google-github-actions/auth` writes `gha-creds-<random>.json` into the workspace and points
// `GOOGLE_APPLICATION_CREDENTIALS` at it, `aws-actions/configure-aws-credentials` and
// `azure/login` leave web-identity token files and config directories, `actions/setup-node`
// writes an `.npmrc` with its token under the temp dir. Two sources are covered:
//
//   1. files and directories the environment points at (`CREDENTIAL_POINTER_VARS`), and
//   2. files in the workspaces that carry a credential's well-known name
//      (`CREDENTIAL_FILE_NAMES`), looked for a few levels down.
//
// A file is covered with `/dev/null`, a directory with an empty read-only tmpfs, both in the
// shell's mount namespace only: the action and the next step still see the real ones. A path
// that exists and cannot be covered ends the launch (status 125), as for the home. The
// pointer variables are dropped from the shell's environment too (`shellEnv`).
//
// A COVERED FILE CANNOT BE MOVED. Looking for a name a few levels down would let a steered
// shell move a file deeper (or into `node_modules`) between two launches and so out of the
// next one's sight. Three things close that: the names are looked for at any depth (only
// `.git`, which is sealed read-only, is not entered); the credential files that exist at the
// FIRST launch, before any command the agent ran, are recorded with their device and inode
// and every later launch covers them again and fails when one is gone or was replaced; and
// every directory above a covered path is bound onto itself, which makes a mount point of
// it, so neither the covered file nor a directory holding it can be renamed or removed from
// inside the namespace (EBUSY), the same way `sealCommands` keeps its assets in place.
//
// Not covered: `.git/config` and `git-credentials-*.config`, which `actions/checkout` fills
// with the job token. Setup removes the header and the include before the shell exists
// (`setup.ts`), and wipes the runner's credential files from the temp dir.
import { type Dirent, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import { ancestorsOf, SEAL_FAILED_STATUS, shSingleQuote, within } from "#app/mcp/sandboxSeal";

/**
 * Environment variables that hold the path of a credential file or directory. A host adds the
 * ones its own tools read (`credentialCover`).
 */
export const CREDENTIAL_POINTER_VARS: readonly string[] = [
  // Google: the file `google-github-actions/auth` writes, and gcloud's own overrides
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GHA_CREDS_PATH",
  "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
  "CLOUDSDK_CONFIG",
  // AWS
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_CONFIG_FILE",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  // Azure and the azurerm provider's federated token
  "AZURE_CONFIG_DIR",
  "AZURE_FEDERATED_TOKEN_FILE",
  "ARM_OIDC_TOKEN_FILE_PATH",
  // cluster, container, GitHub CLI, npm and Terraform client configs
  "KUBECONFIG",
  "DOCKER_CONFIG",
  "GH_CONFIG_DIR",
  "NPM_CONFIG_USERCONFIG",
  "NPM_CONFIG_GLOBALCONFIG",
  "TF_CLI_CONFIG_FILE",
];

/** Base names of credential files, wherever in a workspace they sit. */
const CREDENTIAL_FILE_NAMES: readonly RegExp[] = [
  // google-github-actions/auth, `create_credentials_file`
  /^gha-creds-.+\.json$/,
  // gcloud's application default credentials
  /^application_default_credentials\.json$/,
  /^\.git-credentials$/,
  // actions/checkout@v6, when one was left outside the temp dir sweep
  /^git-credentials-.+\.config$/,
];

/** The one directory never entered: git's own store, which the sandbox makes read-only. */
const SKIPPED_DIRS = new Set([".git"]);

/** The file system calls the scan makes, as arguments so a test need not touch the disk. */
interface Probe {
  readdir: (path: string) => Dirent[];
}

const diskProbe: Probe = {
  readdir: (path) => readdirSync(path, { withFileTypes: true }),
};

/**
 * Files under `roots`, at any depth and with no symlink followed, whose name is one of
 * `CREDENTIAL_FILE_NAMES`. Only names are looked at, so a tree with a large `node_modules`
 * costs a directory listing per directory. A directory that exists but cannot be listed
 * throws: a credential file in it could not be hidden, so the shell is not started.
 */
export function findCredentialFiles(roots: readonly string[], probe: Probe = diskProbe): string[] {
  const found = new Set<string>();
  const pending = [...new Set(roots.filter((r) => r && isAbsolute(r)).map(normalize))];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    let entries: Dirent[];
    try {
      entries = probe.readdir(dir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw new Error(
        `cannot list ${dir} to hide credential files from the shell (${(error as Error).message}); refusing to start it`,
      );
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) pending.push(path);
      } else if (CREDENTIAL_FILE_NAMES.some((re) => re.test(entry.name))) {
        found.add(path);
      }
    }
  }
  return [...found];
}

/** The paths the environment points at: each variable's value, `KUBECONFIG` as a `:` list. */
function pointerPaths(env: NodeJS.ProcessEnv, pointers: readonly string[]): string[] {
  const out = new Set<string>();
  for (const name of pointers) {
    const value = env[name];
    if (!value) continue;
    for (const part of name === "KUBECONFIG" ? value.split(":") : [value]) {
      if (isAbsolute(part) && normalize(part) !== "/") out.add(normalize(part));
    }
  }
  return [...out];
}

type Kind = "file" | "dir";

/** What `path` is, once symlinks are followed; `undefined` when it does not exist. */
function inspect(path: string): { real: string; kind: Kind; id: string } | undefined {
  try {
    const real = realpathSync(path);
    const stat = statSync(real);
    return { real, kind: stat.isDirectory() ? "dir" : "file", id: `${stat.dev}:${stat.ino}` };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw new Error(
      `cannot tell what ${path} is to hide it from the shell (${(error as Error).message}); refusing to start it`,
    );
  }
}

/** The credential files and directories that existed at the first launch: real path to `dev:ino`. */
let recorded: Map<string, string> | undefined;

/** Forget the record (a test's, or a new run in the same process). */
export function resetCredentialRecord(): void {
  recorded = undefined;
}

/** `CredentialCover.credentialHideCommands` over `pointers`. */
function hideCommands(
  pointers: readonly string[],
  env: NodeJS.ProcessEnv,
  workspaces: readonly string[],
  mount: string,
  probe: Probe,
): string {
  const roots = [...workspaces, ...(env.RUNNER_TEMP ? [env.RUNNER_TEMP] : [])];
  const spaces = workspaces.filter((ws) => ws && isAbsolute(ws)).map(normalize);
  const targets = new Map<string, { kind: Kind; id: string }>();
  for (const path of [...pointerPaths(env, pointers), ...findCredentialFiles(roots, probe)]) {
    const found = inspect(path);
    if (!found) continue;
    if (found.kind === "dir" && spaces.some((ws) => within(ws, found.real))) continue;
    targets.set(found.real, { kind: found.kind, id: found.id });
  }
  if (recorded === undefined) {
    // the first launch: nothing the agent ran has existed yet
    recorded = new Map([...targets].map(([path, { id }]) => [path, id]));
  } else {
    // a recorded file is accounted for where it is now (found by name, covered above) or
    // where it was; a rename to another name, or out of the roots, is neither
    const covered = new Set([...targets.values()].map((t) => t.id));
    for (const [path, id] of recorded) {
      if (covered.has(id)) continue;
      const found = inspect(path);
      if (found?.id !== id) {
        throw new Error(
          `the credential file ${path} is ${found ? "no longer the file it was" : "gone"}; refusing to start the shell with it unaccounted for`,
        );
      }
      targets.set(found.real, { kind: found.kind, id: found.id });
    }
  }
  const m = shSingleQuote(mount);
  const paths = [...targets.keys()].sort();
  // every directory above a covered path becomes a mount point, so none can be renamed away
  const lineage = [...new Set(paths.flatMap(ancestorsOf))]
    .sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : a > b ? 1 : 0))
    .map((dir) => {
      const q = shSingleQuote(dir);
      return `[ -d ${q} ] && ${m} --rbind ${q} ${q} 2>/dev/null;`;
    });
  const covers = paths.map((path) => {
    const p = shSingleQuote(path);
    const failed = shSingleQuote(
      `the sandbox could not hide ${path} from the shell, so the shell was not started`,
    );
    const cover =
      targets.get(path)?.kind === "dir"
        ? `${m} -t tmpfs -o ro tmpfs ${p} 2>/dev/null`
        : `${m} --bind /dev/null ${p} 2>/dev/null`;
    return `[ ! -e ${p} ] || ${cover} || { echo ${failed} >&2; exit ${SEAL_FAILED_STATUS}; };`;
  });
  return [...lineage, ...covers].join(" ");
}

/** The credential files of one sandbox: `CREDENTIAL_POINTER_VARS` and the host's own pointers. */
export interface CredentialCover {
  /** Is `name` a variable that points at a credential file the shell must not see? Matched whole and case-insensitively. */
  isCredentialPointerName(name: string): boolean;
  /** The paths the environment points at: each variable's value, `KUBECONFIG` as a `:` list. */
  credentialPointerPaths(env: NodeJS.ProcessEnv): string[];
  /**
   * The commands, run as root inside the shell's namespace before the privilege drop, that
   * cover every credential file and directory (see the top of this file) so the shell reads an
   * empty file or directory instead. Run it after `homeSealCommands`, so the covers sit on top
   * of the home's own mounts. A path that does not exist is skipped, except one recorded at the
   * first launch: that one must still be where it was or be found elsewhere by its name, or
   * this throws, because the shell could have moved it.
   * One that exists and cannot be covered ends the launch with status 125. A directory that
   * holds or is a workspace is left alone (covering it would hide the checkout), like the
   * home's. `mount` is the absolute path of the mount program.
   */
  credentialHideCommands(
    env: NodeJS.ProcessEnv,
    workspaces: readonly string[],
    mount: string,
    probe?: Probe,
  ): string;
}

/**
 * The credential cover of a sandbox whose host adds `hostPointers`: the variables its own tools
 * read a credential file's path from, which no generic list can know. They are read and hidden
 * like `CREDENTIAL_POINTER_VARS`, after them. Required, so a host cannot leave them out by
 * omission; the list is copied, so a later change to the caller's array changes nothing.
 */
export function credentialCover(hostPointers: readonly string[]): CredentialCover {
  const pointers = [...CREDENTIAL_POINTER_VARS, ...hostPointers];
  const pointerNames = new Set(pointers.map((name) => name.toUpperCase()));
  return {
    isCredentialPointerName: (name) => pointerNames.has(name.toUpperCase()),
    credentialPointerPaths: (env) => pointerPaths(env, pointers),
    credentialHideCommands: (env, workspaces, mount, probe = diskProbe) =>
      hideCommands(pointers, env, workspaces, mount, probe),
  };
}
