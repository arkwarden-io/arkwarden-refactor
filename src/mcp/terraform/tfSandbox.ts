import { accessSync, constants, mkdirSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { errorMessage } from "@arkwarden/core/errors";
import { shellHomeEnv } from "@arkwarden/sandbox/home";
import { shellNetworkPolicy } from "@arkwarden/sandbox/network";
import { runSandboxed, runSandboxedOfflineSync, sandboxMode } from "@arkwarden/sandbox/runner";
import { SEAL_FAILED_STATUS, shSingleQuote } from "@arkwarden/sandbox/seal";
import { DEFAULT_MAX_BUFFER } from "@arkwarden/sandbox/shell";
import { shellEnv } from "#app/mcp/sandboxHost";
import { terraformEgressHosts } from "#app/mcp/terraform/egressHosts";
import { egressPolicyFor, type ToolsNetworkDirective } from "#app/mcp/terraform/scannerEgress";
import type { RunResult } from "#app/mcp/terraform/subprocess";
import {
  isolatedToolEnv,
  isolationRefusal,
  type ToolIsolation,
} from "#app/mcp/terraform/toolIsolation";
import { executesTree } from "#app/mcp/terraform/treeTrust";

/**
 * Terraform and OpenTofu run in the shell's sandbox.
 *
 * `terraform init` downloads provider binaries named by the tree's `required_providers`
 * (any author can publish one) and `validate`, `plan`, `show` and `providers schema`
 * start them; `init` also resolves module sources (`git::https://...`) and `plan`
 * evaluates `data "external"`. The agent writes `*.tf` files, so on the engine's own host
 * that is agent-chosen code running as the runner user, with the job's environment one
 * `/proc/<pid>/environ` read away and an open network to send it over.
 *
 * So the engine runs them where the agent's shell runs: its own PID and mount
 * namespaces, the read-only seals over `.git`, the hook scripts and the runner's home, a
 * throwaway home, and a network namespace whose only way out is the shell's egress proxy
 * and its allow-list (the registries by default, `shell_network_allow` for more), narrowed
 * for Terraform: `init` reaches GitHub only at the hosts the tree's own `git::` module sources
 * and providers name, and `api.github.com` never, and `plan` reaches no GitHub host at all (see
 * `egressHosts.ts`: they run code the agent wrote, `plan` with cloud credentials in the
 * environment, and GitHub is where an attacker's own token can write). The commands that need no network at all (`validate`, `show`, `providers schema`) get a
 * namespace with no route. The environment is the restricted one plus what the caller named
 * (a registry token, module credentials, the cloud credentials of a plan), never the
 * runner's secrets and never a GitHub or registry publish token it did not name.
 *
 * Where a CI runner cannot give the sandbox (no `unshare`), the shell refuses to start and
 * so does this: a result that says why, never a run on the host. Outside CI there is no
 * sandbox for the shell either (see `sandboxMode`), and a developer's own machine runs
 * the command directly.
 *
 * `tools_network: terraform=open` (or `open` for everything) turns it off for the run.
 */

let sandboxOn = true;

/** set from the run's `tools_network` input, before any Terraform runs. */
export function configureTerraformSandbox(directive: ToolsNetworkDirective | undefined): void {
  sandboxOn = directive === undefined ? true : egressPolicyFor("terraform", directive) !== "open";
}

/** is the engine's Terraform to run in the sandbox for this run? */
export function terraformSandboxed(): boolean {
  return sandboxOn;
}

/** subcommands that fetch from the network: providers, modules, backends, cloud APIs. */
const ONLINE_SUBCOMMANDS = new Set([
  "init",
  "get",
  "plan",
  "apply",
  "refresh",
  "import",
  "destroy",
  "test",
  "console",
  "login",
]);

/**
 * The network a Terraform argv needs in the sandbox: `shell` (the shell's allow-list), `none`
 * (a namespace with no route), or undefined for a subcommand that never executes the tree
 * (`fmt`, `version`), which runs on the host as before.
 *
 * @public Reached by tfSandbox.test.ts through a dynamic import, which knip cannot follow.
 */
export function sandboxNetworkFor(args: readonly string[]): "shell" | "none" | undefined {
  if (!executesTree(args)) return undefined;
  const positional = args.filter((a) => !a.startsWith("-"));
  const [sub, second] = positional;
  if (sub === "providers") return second === "lock" || second === "mirror" ? "shell" : "none";
  return sub !== undefined && ONLINE_SUBCOMMANDS.has(sub) ? "shell" : "none";
}

/** why a command was not started where no sandbox exists; the same words everywhere. */
function sandboxUnavailableReason(args: readonly string[]): string {
  const sub = args.find((a) => !a.startsWith("-")) ?? "";
  return (
    `not run: \`terraform ${sub}\` executes provider plugins and module code the agent can write, and this ` +
    "runner cannot sandbox it (it needs `unshare` and `setpriv`, or passwordless `sudo` for them), so it was not run " +
    "on the host. Set `tools_network: terraform=open` to run it unsandboxed. This is neither a pass nor a failure."
  );
}

/** the result of a command that was not started because no sandbox exists. */
export function sandboxUnavailableRun(args: readonly string[]): RunResult {
  return {
    status: -1,
    stdout: "",
    stderr: sandboxUnavailableReason(args),
    missing: false,
    refused: true,
  };
}

function onPath(cmd: string, path: string | undefined): boolean {
  // a command given as a path (the engine's own node) is that file, wherever PATH points
  const candidates = isAbsolute(cmd)
    ? [cmd]
    : (path ?? "")
        .split(delimiter)
        .filter(Boolean)
        .map((dir) => join(dir, cmd));
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK);
        return true;
      }
    } catch {
      // not there
    }
  }
  return false;
}

/**
 * The environment a sandboxed Terraform gets: the shell's (restricted, no publish
 * credentials), then `extraEnv` over it, then a plugin cache of its own. The runner's
 * `TF_PLUGIN_CACHE_DIR` is dropped: it lives in the runner's home, which the sandbox
 * mounts read-only, and a provider an agent wrote must not be left in a cache a later
 * step trusts.
 */
function sandboxEnv(
  extraEnv: Record<string, string> | undefined,
  terraform = true,
  isolation?: ToolIsolation,
): Record<string, string> {
  const merged: Record<string, string | undefined> = { ...shellEnv("restricted"), ...extraEnv };
  if (terraform) {
    const home = shellHomeEnv();
    const cache = join(home.XDG_CACHE_HOME ?? home.HOME ?? "", "terraform-plugins");
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    merged.TF_PLUGIN_CACHE_DIR = cache;
    merged.TF_IN_AUTOMATION = "1";
  }
  const env = Object.fromEntries(
    Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  return isolation === undefined ? env : isolatedToolEnv(env, isolation);
}

/**
 * Run one Terraform/OpenTofu command in the sandbox, with the `RunResult` contract of the
 * unsandboxed runner: `missing` for a binary that is not installed, status -1 for a command
 * that timed out, overran the output cap or never started.
 */
export function runTerraformSandboxed(
  cmd: string,
  args: string[],
  cwd: string,
  extraEnv: Record<string, string> | undefined,
  network: "shell" | "none",
  timeoutMs: number,
): Promise<RunResult> {
  return runToolSandboxed(cmd, args, cwd, extraEnv, network, timeoutMs, true);
}

/**
 * `runTerraformSandboxed` for any other tool that reads code or configuration out of the
 * checked-out tree (a scanner, a policy engine): the same sandbox, the same env rules,
 * the same `RunResult` contract. `terraform` adds the plugin-cache variables. `hosts`, for a
 * tool that is given a route, is the allow-list it gets in place of the shell's. `isolation`, for a
 * tool that holds a credential, is its own home and PATH and a git that reads no configuration
 * (see `toolIsolation.ts`): the tool is not started without them.
 */
export async function runToolSandboxed(
  cmd: string,
  args: string[],
  cwd: string,
  extraEnv: Record<string, string> | undefined,
  network: "shell" | "none",
  timeoutMs: number,
  terraform = false,
  input?: Uint8Array,
  hosts?: readonly string[],
  isolation?: ToolIsolation,
): Promise<RunResult> {
  if (isolation !== undefined && sandboxMode() !== "sandboxed") {
    return isolationRefusal(cmd, "this runner cannot sandbox it");
  }
  const env = sandboxEnv(extraEnv, terraform, isolation);
  if (!onPath(cmd, env.PATH)) {
    return { status: -1, stdout: "", stderr: `${cmd}: not found on PATH`, missing: true };
  }
  const command = [cmd, ...args].map(shSingleQuote).join(" ");
  try {
    // Terraform's own allow-list, or the one a caller names (infracost: its pricing API); `shell_network: open`
    // stays open, and any other tool keeps the shell's
    const policy = shellNetworkPolicy();
    const egressHosts =
      network === "shell" && policy.mode === "allowlist"
        ? (hosts ?? (terraform ? terraformEgressHosts(policy, cwd, cmd, args) : undefined))
        : undefined;
    const result = await runSandboxed({
      command,
      env,
      cwd,
      timeout: timeoutMs,
      network,
      ...(egressHosts === undefined ? {} : { egressHosts }),
      ...(input === undefined ? {} : { input }),
      ...(isolation === undefined ? {} : { privateHome: isolation.home }),
      captureLimit: DEFAULT_MAX_BUFFER,
    });
    if (isolation !== undefined && result.exitCode === SEAL_FAILED_STATUS) {
      return isolationRefusal(cmd, "the sandbox could not give it a home of its own");
    }
    if (result.spawnError !== undefined) {
      return { status: -1, stdout: "", stderr: result.spawnError, missing: false };
    }
    if (result.timedOut) {
      return {
        status: -1,
        stdout: result.stdout ?? "",
        stderr: `${cmd} timed out`,
        missing: false,
      };
    }
    if ((result.droppedChars ?? 0) > 0) {
      return {
        status: -1,
        stdout: "",
        stderr: `${cmd} exceeded the output cap`,
        missing: false,
      };
    }
    return {
      status: result.exitCode,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      missing: false,
    };
  } catch (error) {
    // the sandbox itself could not be built or started: not run, never a run on the host
    return { status: -1, stdout: "", stderr: errorMessage(error), missing: false, refused: true };
  }
}

/**
 * `runTerraformSandboxed` for the synchronous caller that needs no network
 * (`providers schema`). Same contract; the sandbox failing to start is `refused`.
 */
export function runTerraformSandboxedSync(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  terraform = true,
): RunResult {
  const env = sandboxEnv(undefined, terraform);
  if (!onPath(cmd, env.PATH)) {
    return { status: -1, stdout: "", stderr: `${cmd}: not found on PATH`, missing: true };
  }
  try {
    const result = runSandboxedOfflineSync({
      command: [cmd, ...args].map(shSingleQuote).join(" "),
      env,
      cwd,
      timeout: timeoutMs,
      maxBuffer: 256 * 1024 * 1024,
    });
    if (result.error !== undefined) {
      return { status: -1, stdout: "", stderr: result.error, missing: false };
    }
    return {
      status: result.status ?? -1,
      stdout: result.stdout,
      stderr: result.stderr,
      missing: false,
    };
  } catch (error) {
    return { status: -1, stdout: "", stderr: errorMessage(error), missing: false, refused: true };
  }
}

/** how the engine is to run `args` this run: in the sandbox, on the host, or not at all. */
export function terraformRoute(args: readonly string[]):
  | { kind: "host" }
  | { kind: "refused" }
  | {
      kind: "sandbox";
      network: "shell" | "none";
    } {
  const network = sandboxNetworkFor(args);
  if (network === undefined || !sandboxOn) return { kind: "host" };
  const mode = sandboxMode();
  if (mode === "unsandboxed") return { kind: "host" };
  if (mode === "unavailable") return { kind: "refused" };
  return { kind: "sandbox", network };
}
