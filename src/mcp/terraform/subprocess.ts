import { type ChildProcess, spawn as spawnChild, spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";
import { resolveEnv } from "@infraweaver-io/core/secrets";
import { DEFAULT_MAX_BUFFER } from "@infraweaver-io/sandbox/shell";
import {
  runTerraformSandboxed,
  sandboxUnavailableRun,
  terraformRoute,
} from "#app/mcp/terraform/tfSandbox";
import { executesTree, notRunReason, untrustedTreeReason } from "#app/mcp/terraform/treeTrust";
import { log } from "#app/utils/cli";
import { isolatedGitEnv } from "#app/utils/gitExec";

export type RunResult = {
  status: number;
  stdout: string;
  stderr: string;
  missing: boolean;
  /** set when the command was never started because the tree is untrusted (see treeTrust.ts). */
  refused?: true;
};

/**
 * The result of a Terraform command the engine declined to start because it
 * would execute an untrusted tree's providers. A distinct, never-zero status:
 * a caller that only checks `status !== 0` already treats it as a failure to
 * produce results, and one that checks `refused` can say "not run".
 */
function refusedRun(args: string[]): RunResult {
  return {
    status: -1,
    stdout: "",
    stderr: notRunReason(`\`terraform ${args.find((a) => !a.startsWith("-")) ?? ""}\``),
    missing: false,
    refused: true,
  };
}

/** The refusal for `args`, when the tree is untrusted and the command would execute it. */
function refusal(args: string[]): RunResult | undefined {
  return untrustedTreeReason() !== undefined && executesTree(args) ? refusedRun(args) : undefined;
}

/**
 * The environment a scanner or git child runs with: the restricted one, `extraEnv` over it
 * when given. A `git` child also reads no user or system git configuration (see
 * utils/gitExec.ts): the engine spawns it outside the sandbox.
 */
function childEnv(cmd: string, extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const env = cmd === "git" ? isolatedGitEnv(extraEnv ? { env: extraEnv } : {}) : extraEnv;
  return resolveEnv(env ?? "restricted") as NodeJS.ProcessEnv;
}

/**
 * Hard wall-clock cap on any single scanner/terraform invocation. Bounds a hung
 * subprocess (e.g. `terraform init`/`plan` stalling on a private registry, a
 * tflint plugin fetch that never returns) so it can't block the run forever.
 * Generous (5 min) so it only ever fires on a genuine hang, never a slow-but-
 * progressing plan. A timeout surfaces as a non-zero/`-1` status the caller
 * already treats as "this scanner did not produce results".
 */
export const SUBPROCESS_TIMEOUT_MS = 300_000;

/**
 * Run a scanner without throwing. Terraform tools exit non-zero when they FIND
 * issues, so a non-zero status is normal, not an error. `missing` is set when
 * the binary isn't on PATH (ENOENT) — the scanner then degrades to "skipped"
 * rather than failing the run (a tool being absent must not block).
 *
 * `extraEnv` opts a specific command back into a needed credential: the scanners
 * run with a restricted env that strips every `*_KEY`/secret, but infracost
 * legitimately needs its `INFRACOST_API_KEY`. resolveEnv(object) merges the
 * restricted base with the explicit vars, so only the named keys get through.
 */
export function run(
  cmd: string,
  args: string[],
  cwd: string,
  extraEnv?: Record<string, string>,
  /** fed to the command on stdin; without it stdin is closed */
  input?: Uint8Array,
): RunResult {
  const result = spawnSync(cmd, args, {
    ...(input ? { input } : {}),
    cwd,
    encoding: "utf-8",
    // restricted env: keeps PATH/HOME, strips secrets so a scanner (or a tflint
    // plugin) can't exfiltrate credentials. `extraEnv` re-admits only the named vars.
    env: childEnv(cmd, extraEnv),
    stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
    // one shared definition of the output cap: big `terraform show -json` /
    // scanner SARIF output far exceeds node's 1 MiB spawnSync default.
    maxBuffer: DEFAULT_MAX_BUFFER,
    timeout: SUBPROCESS_TIMEOUT_MS,
  });
  if (result.error) {
    // ENOENT = binary absent (degrade to "skipped"); a timeout (ETIMEDOUT, or a
    // SIGTERM kill on timeout) is a real failure surfaced as status -1, which the
    // scanner callers already treat as "no results from this tool".
    const missing = (result.error as NodeJS.ErrnoException).code === "ENOENT";
    return { status: -1, stdout: "", stderr: result.error.message, missing };
  }
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    missing: false,
  };
}

/**
 * `run` for a command that is fed on stdin and answers in bytes: the same
 * restricted env, output cap and timeout, but stdout comes back as a Buffer so a
 * caller that reads length-prefixed records (`git cat-file --batch`) can slice by
 * byte count rather than by decoded characters. Never throws; `status` is -1 when
 * the command did not run or did not finish.
 */
function runWithInput(
  cmd: string,
  args: string[],
  cwd: string,
  input: string,
): { status: number; stdout: Buffer; stderr: string } {
  const result = spawnSync(cmd, args, {
    cwd,
    input,
    env: childEnv(cmd),
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: DEFAULT_MAX_BUFFER,
    timeout: SUBPROCESS_TIMEOUT_MS,
  });
  if (result.error) {
    return { status: -1, stdout: Buffer.alloc(0), stderr: result.error.message };
  }
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? Buffer.alloc(0),
    stderr: result.stderr?.toString("utf-8") ?? "",
  };
}

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * The text of each blob, in order, from a single `git cat-file --batch`. `ids` are
 * object ids and nothing else: a name is never sent down the batch, because a reply header
 * that echoes one (`<name> missing`) could be made to read as a blob header and put the
 * parser out of step with the body that follows. Every header must name the id asked for in
 * its turn, and the whole output must be consumed exactly.
 *
 * `undefined` for an object that is missing or is not a blob; `null` when git failed, an
 * id is not an object id, or the output is not what the batch protocol promises (a caller
 * that must fail closed treats null as an error).
 */
export function readGitBlobs(cwd: string, ids: string[]): (string | undefined)[] | null {
  if (ids.length === 0) return [];
  if (!ids.every((id) => OBJECT_ID.test(id))) return null;
  const batch = runWithInput(
    "git",
    ["cat-file", "--batch=%(objectname) %(objecttype) %(objectsize)"],
    cwd,
    `${ids.join("\n")}\n`,
  );
  if (batch.status !== 0) return null;
  const out = batch.stdout;
  const contents: (string | undefined)[] = [];
  let at = 0;
  for (const id of ids) {
    const eol = out.indexOf(0x0a, at);
    if (eol < 0) return null;
    const header = out.toString("utf8", at, eol).split(" ");
    at = eol + 1;
    if (header[0] !== id) return null;
    if (header.length === 2 && header[1] === "missing") {
      contents.push(undefined);
      continue;
    }
    if (header.length !== 3) return null;
    const size = Number(header[2]);
    if (!Number.isInteger(size) || size < 0 || at + size >= out.length) return null;
    // the body is followed by one newline of its own
    if (out[at + size] !== 0x0a) return null;
    contents.push(header[1] === "blob" ? out.toString("utf8", at, at + size) : undefined);
    at += size + 1;
  }
  return at === out.length ? contents : null;
}

/** how many paths one `git ls-tree` is asked about, to stay under the argument limit. */
const LS_TREE_CHUNK = 200;

/**
 * Each of `paths` as it is at `ref` (the repository root is the base, as in
 * `git show <ref>:<path>`): its text, or null when the path is not a file in that commit.
 *
 * A name is only ever an argument to `git ls-tree -z`, which answers with NUL-terminated
 * records; the contents are then asked for by object id (`readGitBlobs`). Nothing a
 * file name can contain reaches the batch protocol. A name with a line break is refused, and
 * so is anything unexpected, with a throw: a gate that compares two refs must fail closed.
 */
export function readGitFilesAtRef(
  cwd: string,
  ref: string,
  paths: readonly string[],
): Map<string, string | null> {
  if (ref.startsWith("-")) throw new Error(`git ref ${JSON.stringify(ref)} is not a revision`);
  const wanted = [...new Set(paths)];
  for (const path of wanted) {
    if (path === "" || /[\r\n\0]/.test(path)) {
      throw new Error(`cannot read ${JSON.stringify(path)} at ${ref}: not a plain file name`);
    }
  }
  const objectOf = new Map<string, string>();
  for (let i = 0; i < wanted.length; i += LS_TREE_CHUNK) {
    const chunk = wanted.slice(i, i + LS_TREE_CHUNK);
    const list = run(
      "git",
      ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", ref, "--", ...chunk],
      cwd,
    );
    if (list.status !== 0) {
      throw new Error(`git ls-tree ${ref} failed (exit ${list.status}): ${list.stderr.trim()}`);
    }
    for (const entry of list.stdout.split("\0")) {
      // `<mode> SP <type> SP <object> TAB <path>`; only the first tab splits
      const tab = entry.indexOf("\t");
      if (tab < 0) continue;
      const [, type, id] = entry.slice(0, tab).split(" ");
      if (type === "blob" && id) objectOf.set(entry.slice(tab + 1), id);
    }
  }
  const found = new Map<string, string | null>();
  const present = wanted.filter((path) => objectOf.has(path));
  for (const path of wanted) if (!objectOf.has(path)) found.set(path, null);
  const contents = readGitBlobs(
    cwd,
    present.map((path) => objectOf.get(path) as string),
  );
  if (contents === null) throw new Error(`git cat-file --batch for ${ref} failed`);
  present.forEach((path, i) => {
    const text = contents[i];
    // listed by ls-tree a moment ago, so a missing object is a broken repository
    if (text === undefined) throw new Error(`${ref}:${path} is listed but cannot be read`);
    found.set(path, text);
  });
  return found;
}

/**
 * A counting limiter: at most `max` calls to `fn` are in flight, and the rest
 * wait their turn in arrival order. A freed slot is handed straight to the next
 * waiter, so a caller arriving at that moment cannot overtake it.
 */
export function createSlotLimiter(max: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active < max) {
      active++;
    } else {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    try {
      return await fn();
    } finally {
      const next = waiters.shift();
      if (next) next();
      else active--;
    }
  };
}

/**
 * Every scanner and Terraform process goes through this one limiter. A review
 * scans base and head together, each running fmt, tflint, Trivy, Checkov and
 * several `terraform validate` processes (each loading provider plugins), which
 * on a standard runner is enough to run it out of memory — and a process killed
 * for memory reads as a scanner that found nothing. Sized from the cores, with a
 * floor of two so a one-core host still overlaps a slow process with a fast one.
 */
export const processSlot = createSlotLimiter(Math.max(2, availableParallelism()));

/**
 * `run`, without blocking the event loop — the ONLY difference. Same restricted
 * env, same output cap, same timeout, and the same `missing` contract, because
 * every caller's degrade-to-"skipped" path keys on it.
 *
 * Deliberately not `@infraweaver-io/sandbox`'s `spawn`, which is the right tool
 * for agent subprocesses and the wrong one here: it collapses ENOENT into
 * `exitCode: 1` (losing the missing/failed distinction a scanner's "skipped"
 * depends on), logs every absent binary to stderr though a missing scanner is a
 * NORMAL degraded state here, retains the output TAIL (a head-truncated JSON
 * document parses as garbage rather than failing cleanly), and applies an
 * activity timeout that would kill a legitimately quiet `terraform init`.
 */
export function runAsync(
  cmd: string,
  args: string[],
  cwd: string,
  extraEnv?: Record<string, string>,
): Promise<RunResult> {
  return processSlot(() => spawnAsync(cmd, args, cwd, extraEnv));
}

/**
 * Kill `child` and everything it started. A scanner runs plugins and helper
 * processes (tflint plugins, Terraform providers), and killing only the direct
 * child leaves those behind. The child leads its own process group (`detached`),
 * so the group is signalled; when the group cannot be signalled (a root-owned one
 * under `sudo`, where the in-namespace `timeout` does the killing) the direct
 * child is killed instead.
 */
export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid !== undefined && pid > 1) {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // fall through to the direct child
    }
  }
  child.kill("SIGKILL");
}

function spawnAsync(
  cmd: string,
  args: string[],
  cwd: string,
  extraEnv?: Record<string, string>,
): Promise<RunResult> {
  return new Promise<RunResult>((resolve) => {
    const child = spawnChild(cmd, args, {
      cwd,
      env: childEnv(cmd, extraEnv),
      stdio: ["ignore", "pipe", "pipe"],
      // its own process group, so a timeout can kill the whole tree (killProcessTree)
      detached: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (r: RunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    // Match spawnSync's maxBuffer semantics: past the cap the child is killed
    // and the call reports failure, rather than growing the string unbounded.
    const overflow = (stream: string): boolean => stream.length > DEFAULT_MAX_BUFFER;
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish({ status: -1, stdout, stderr: `${cmd} timed out`, missing: false });
    }, SUBPROCESS_TIMEOUT_MS);
    child.stdout?.setEncoding("utf-8");
    child.stderr?.setEncoding("utf-8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      if (overflow(stdout)) {
        killProcessTree(child);
        finish({
          status: -1,
          stdout: "",
          stderr: `${cmd} exceeded the output cap`,
          missing: false,
        });
      }
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      if (overflow(stderr)) {
        killProcessTree(child);
        finish({
          status: -1,
          stdout: "",
          stderr: `${cmd} exceeded the output cap`,
          missing: false,
        });
      }
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish({ status: -1, stdout: "", stderr: error.message, missing: error.code === "ENOENT" });
    });
    child.on("close", (code) => {
      finish({ status: code ?? -1, stdout, stderr, missing: false });
    });
  });
}

// which Terraform-compatible CLI answered, resolved lazily from the first real
// invocation (not a separate probe) and memoised so the fallback is attempted at
// most once per process. `undefined` = not yet resolved.
let resolvedTfCli: "terraform" | "tofu" | undefined;

/** test seam — forget the resolved CLI so a test can exercise both branches. */
export function resetTerraformCliCache(): void {
  resolvedTfCli = undefined;
}

/**
 * Run a Terraform CLI command, preferring `terraform` and transparently falling
 * back to OpenTofu (`tofu`) when `terraform` is ABSENT from PATH (ENOENT). The two
 * share the exact surface the engine uses (fmt / validate / init / plan / show),
 * and the licence posture already prefers OpenTofu (Terraform is BUSL) — so an
 * OpenTofu-only runner keeps full fmt/validate/plan coverage instead of reporting
 * everything skipped. The fallback is probed via the FIRST real command (no
 * separate `version` call, so a mocked runner that answers `fmt`/`init`/`plan`
 * needs no extra stubbing) and the chosen binary is memoised for the rest of the
 * process — the one-time resolution to `tofu` is logged so the operator sees which
 * CLI ran. When BOTH are absent the terraform result (missing) is returned so the
 * caller degrades to "skipped" exactly as before. `runner` is injectable for tests.
 */
export function runTf(
  args: string[],
  cwd: string,
  extraEnv?: Record<string, string>,
  runner: typeof run = run,
): RunResult {
  const refused = refusal(args);
  if (refused) return refused;
  // a blocking call cannot wait for the sandbox's proxy: code that executes the tree
  // goes through `runTfAsync`
  if (runner === run && terraformRoute(args).kind !== "host") return sandboxUnavailableRun(args);
  if (resolvedTfCli) return runner(resolvedTfCli, args, cwd, extraEnv);
  const tf = runner("terraform", args, cwd, extraEnv);
  if (!tf.missing) {
    resolvedTfCli = "terraform";
    return tf;
  }
  const tofu = runner("tofu", args, cwd, extraEnv);
  if (!tofu.missing) {
    resolvedTfCli = "tofu";
    log.info("» terraform not found on PATH — using OpenTofu (tofu) for fmt/validate/plan");
    return tofu;
  }
  // neither installed — return terraform's missing result (caller skips).
  return tf;
}

/**
 * The runner `runTfAsync` uses unless a test injects one: the command goes through the
 * sandbox when it executes the tree's code (see tfSandbox.ts), on the host when it does
 * not (`fmt`, a version probe) or the run set `tools_network: terraform=open`, and is
 * not started where a CI runner has no sandbox to give.
 */
const sandboxedRunAsync: typeof runAsync = (cmd, args, cwd, extraEnv) => {
  const route = terraformRoute(args);
  if (route.kind === "host") return runAsync(cmd, args, cwd, extraEnv);
  if (route.kind === "refused") return Promise.resolve(sandboxUnavailableRun(args));
  return processSlot(() =>
    runTerraformSandboxed(cmd, args, cwd, extraEnv, route.network, SUBPROCESS_TIMEOUT_MS),
  );
};

/**
 * `runTf`, without blocking the event loop. Shares `resolvedTfCli` with the sync
 * path, so whichever resolves first settles the choice for the process.
 *
 * The CLI probe is not serialised across concurrent callers: two racing to
 * resolve both spend an extra spawn on a tofu-only runner, and then agree —
 * `terraform` either is on PATH or is not, so the probe is idempotent and the
 * memo can only ever be written with the same answer. Serialising it would buy
 * nothing and add a lock to the scan path.
 */
export async function runTfAsync(
  args: string[],
  cwd: string,
  extraEnv?: Record<string, string>,
  runner: typeof runAsync = sandboxedRunAsync,
): Promise<RunResult> {
  const refused = refusal(args);
  if (refused) return refused;
  if (resolvedTfCli) return runner(resolvedTfCli, args, cwd, extraEnv);
  const tf = await runner("terraform", args, cwd, extraEnv);
  if (!tf.missing) {
    resolvedTfCli = "terraform";
    return tf;
  }
  const tofu = await runner("tofu", args, cwd, extraEnv);
  if (!tofu.missing) {
    resolvedTfCli = "tofu";
    log.info("» terraform not found on PATH — using OpenTofu (tofu) for fmt/validate/plan");
    return tofu;
  }
  return tf;
}
