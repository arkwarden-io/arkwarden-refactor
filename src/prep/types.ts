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
  /** directory the corepack shim is installed into (see `packageManagerBinDir`) */
  binDir: string;
};

/** the longest an install may run in all; a quiet but progressing install is not killed for silence. */
export const INSTALL_TIMEOUT_MS = 15 * 60_000;

export interface PrepDefinition {
  name: string;
  shouldRun: () => Promise<boolean> | boolean;
  run: (options: PrepOptions) => Promise<PrepResult>;
}
