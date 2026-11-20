interface PrepResultBase {
  dependenciesInstalled: boolean;
  issues: string[];
}

export type NodePackageManager = "npm" | "pnpm" | "yarn" | "bun" | "deno";

export interface NodePrepResult extends PrepResultBase {
  language: "node";
  packageManager: NodePackageManager;
}

export type PythonPackageManager = "pip" | "pipenv" | "poetry";

export interface PythonPrepResult extends PrepResultBase {
  language: "python";
  packageManager: PythonPackageManager;
  configFile: string;
}

interface UnknownLanguagePrepResult extends PrepResultBase {
  language: "unknown";
}

export type PrepResult = NodePrepResult | PythonPrepResult | UnknownLanguagePrepResult;

export type PrepOptions = {
  /** when true, lifecycle scripts (postinstall, etc.) are suppressed */
  ignoreScripts: boolean;
  /** when true, npm-style lifecycle scripts are suppressed (the Python step is
   *  unaffected, since pip has no equivalent). Set unless `shell: enabled`: prep
   *  spawns outside the sandbox, so a `preinstall` script would run there with the
   *  engine's own uid and could read its environment. */
  ignoreNodeScripts?: boolean;
  /** when true, Python packages may be built from source (a sdist's `setup.py`, a
   *  build backend, the repository's own project). Set only for `shell: enabled`:
   *  prep spawns outside the sandbox, so a source build would run package or
   *  repository code there with the engine's own uid. Unset or false: wheels only. */
  allowPythonSourceBuilds?: boolean;
  /** where the install commands run (see `installPlan.ts`): the engine's sandbox, or the host
   *  when the runner cannot sandbox and `shell: enabled` already trusts the tree. An install that
   *  must not run at all never reaches a prep step. */
  installIn: "sandbox" | "host";
  /** directory the corepack shim is installed into (see `packageManagerBinDir`) */
  binDir: string;
};

/** the longest an install may run in all; a quiet but progressing install is not killed for silence. */
export const INSTALL_TIMEOUT_MS = 15 * 60_000;

/** the longest a `which` probe may take; it answers at once or something is wrong. */
export const PROBE_TIMEOUT_MS = 30_000;

export interface PrepDefinition {
  name: string;
  shouldRun: () => Promise<boolean> | boolean;
  run: (options: PrepOptions) => Promise<PrepResult>;
}
