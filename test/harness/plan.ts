/**
 * The plan oracle — real `terraform`, on a real fixture tree.
 *
 * Everything else in this harness is static: string in, structure out. That is
 * the product's floor and it is deliberately cheap, but it is also our own code
 * marking its own homework. This module hands the same trees to Terraform and
 * asks IT what they mean.
 *
 * WHAT IT PROVES, PRECISELY. Planning `before/` and `after/` with no state makes
 * every resource a create, so the two plans are comparable as *configurations*:
 * if a refactor preserved behaviour, the multiset of planned attribute maps is
 * identical on both sides, even though every address changed. That is the
 * attribute-fidelity check (G2) executed against Terraform's own evaluation
 * rather than our parser's reading — it sees through variables, locals, module
 * inputs and defaults, none of which we evaluate.
 *
 * O1, THE STATE-MOVE PROOF, is the other half and is a different question. A
 * clean before/after comparison says the configuration survived; it says nothing
 * about whether `moved {}` blocks cover the relocation, which is the invariant
 * that decides whether an apply destroys anything. That needs prior state, which
 * `state/` now supplies (see `scripts/synthesise-state.ts` for where it comes
 * from and why it is trustworthy). Pass `stateDir` to plan against it: every
 * managed resource must come back `no-op`, and every relocated one must carry
 * `previous_address`.
 *
 * The two are complementary rather than redundant, and they disagree usefully:
 * `ma-04`'s `must_reject-unkeyed-move` tree passes G2 — the configuration is
 * identical — and fails O1, because the single unindexed `moved` block lands on
 * an address that does not exist and every instance is destroyed and recreated.
 *
 * NO CREDENTIALS ARE USED OR NEEDED. The fixtures set the provider's
 * `skip_credentials_validation` / `skip_requesting_account_id` /
 * `skip_metadata_api_check` flags with dummy keys, and `-refresh=false` keeps
 * the plan off the network. Verified: `terraform init` + `plan` complete offline
 * against the AWS provider with no account.
 *
 * RUN THE ORACLE FILES WITHOUT FILE PARALLELISM (`--no-file-parallelism`), which
 * is what CI does. Terraform's plugin cache directory is NOT concurrency-safe:
 * two `terraform init` processes populating the same `TF_PLUGIN_CACHE_DIR` race
 * on the provider binary, and the loser reads a partially-written file —
 * `%1 is not a valid Win32 application` on Windows, an exec format error
 * elsewhere. It surfaces as a plan failure on a random fixture, which is exactly
 * the kind of flake that gets an oracle dismissed as unreliable and then
 * ignored. Measured: running these two files in parallel failed three of
 * nineteen tests, and a different three on the next run.
 */

import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  isNoOpPlan,
  movedAddresses,
  type PlanFile,
  parseTerraformPlanFile,
} from "#app/mcp/terraform/plan";
import { flattenAttributes } from "#app/mcp/terraform/planPairs";
import { withoutCloudCredentials } from "./credentials.ts";

/** true when a `terraform` binary is on PATH. */
export function terraformAvailable(): boolean {
  const r = spawnSync("terraform", ["version"], { encoding: "utf-8" });
  return r.status === 0;
}

/**
 * Every ROOT module in a tree — a directory with a top-level `provider` block.
 * A fixture is frequently multi-root (`env/dev` and `env/prod`), and each root
 * plans separately; `modules/*` are libraries, not roots, and planning one
 * directly would fail on unset variables.
 */
export function findRoots(dir: string): string[] {
  const roots = new Set<string>();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory() || !entry.name.endsWith(".tf")) continue;
    const full = join(entry.parentPath, entry.name);
    if (/(?:^|\n)\s*provider\s+"/.test(readFileSync(full, "utf8"))) {
      roots.add(relative(dir, entry.parentPath).replace(/\\/g, "/") || ".");
    }
  }
  return [...roots].sort();
}

/**
 * The environment every oracle `terraform` runs under.
 *
 * TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE is the expensive line. Since
 * Terraform 1.4 the plugin cache is ignored for any provider the lock file does
 * not already record, and no fixture commits a lock file — so every `init`
 * re-downloaded the provider from the registry, cache or no cache. Measured on
 * the AWS provider: ~18 s per init from the registry, ~3–5 s from the cache, and
 * an oracle run does dozens of inits. The lock file it "may break" is the scratch
 * copy's, written once and deleted with the scratch directory. Version selection
 * still goes to the registry, so the flag changes where the binary comes from
 * and nothing about which one is chosen.
 *
 * O4: every cloud credential is stripped before terraform sees the environment.
 * The fixtures carry fake ones in their own provider blocks, so nothing is
 * missing — what would otherwise happen is a developer with real AWS keys
 * exported running a materially different oracle from CI's. See
 * [[withoutCloudCredentials]].
 */
export function terraformEnv(): NodeJS.ProcessEnv {
  return {
    ...withoutCloudCredentials(process.env),
    // keep provider downloads out of the per-test temp dir so repeated runs
    // (and CI) reuse one cache instead of re-fetching the provider each time.
    TF_PLUGIN_CACHE_DIR: process.env.TF_PLUGIN_CACHE_DIR ?? join(tmpdir(), "tf-plugin-cache"),
    TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE: "1",
    TF_IN_AUTOMATION: "1",
  };
}

/** the `tmpdir()` prefixes of every scratch tree the oracles make — including
 *  `scripts/synthesise-state.ts`'s, which cannot import this module. */
export const SCRATCH_PREFIXES = [
  "infraweaver-plan-",
  "infraweaver-tfautomv-",
  "infraweaver-state-",
];
/**
 * No live tree is this old. A scratch lives for one `planTree`/`crossCheck`
 * call, and each terraform step in it is capped at 300 s (`spawnSync`'s timeout;
 * vitest's own cannot interrupt a synchronous spawn), so even a three-root
 * fixture's worst case — init, plan, show, three times over — is under 45 min.
 */
export const STALE_MS = 60 * 60 * 1000;

/**
 * Remove the scratch trees a dead run left in `dir`; returns what was removed.
 *
 * Each tree's scratch is deleted in a `finally`, but a worker that is killed — a
 * timeout, a crashed vitest fork, a closed terminal — never reaches it, and every
 * abandoned tree keeps a full copy of each provider it initialised. On Windows
 * Terraform copies out of the plugin cache rather than linking, and the AWS
 * provider alone is 700–850 MB, so a handful of dead runs is enough to fill a
 * system drive.
 *
 * Only a real directory with one of our prefixes, untouched for [[STALE_MS]], is
 * removed. A symlink or junction wearing the name is skipped rather than
 * followed — the temp dir is shared, and nothing it points at is ours to delete.
 * Nothing here is allowed to fail an oracle: the sweep is hygiene, not a result.
 */
export function sweepStaleScratch(dir: string, now = Date.now()): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!SCRATCH_PREFIXES.some((p) => name.startsWith(p))) continue;
    const path = join(dir, name);
    try {
      const st = lstatSync(path);
      if (!st.isDirectory() || now - st.mtimeMs <= STALE_MS) continue;
      rmSync(path, { recursive: true, force: true });
      removed.push(path);
    } catch {
      // gone already, or still held open by a live process — leave it.
    }
  }
  return removed;
}

let swept = false;

/** A fresh scratch directory under `dir`; the first one a process makes also
 *  runs [[sweepStaleScratch]] there. */
export function oracleScratch(prefix: string, dir = tmpdir()): string {
  if (!swept) {
    swept = true;
    sweepStaleScratch(dir);
  }
  return mkdtempSync(join(dir, prefix));
}

export interface RootPlanResult {
  root: string;
  plan: PlanFile;
}

/**
 * Copy a tree to a scratch directory and plan every root in it.
 *
 * The copy matters: `terraform init` writes `.terraform/` and a lock file, and
 * a fixture tree that the suite has mutated is no longer the fixture. Planning
 * out-of-tree keeps `test/fixtures/` exactly as committed.
 */
export function planTree(
  dir: string,
  opts: { timeoutMs?: number; stateDir?: string } = {},
): RootPlanResult[] {
  const scratch = oracleScratch("infraweaver-plan-");
  try {
    cpSync(dir, scratch, { recursive: true });
    const results: RootPlanResult[] = [];
    for (const root of findRoots(scratch)) {
      const cwd = root === "." ? scratch : join(scratch, root);
      // prior state, when the fixture has any. Copied into the SCRATCH root, so
      // the committed file is never the one terraform writes to.
      if (opts.stateDir) {
        const state = join(opts.stateDir, root === "." ? "" : root, "terraform.tfstate");
        if (!existsSync(state)) {
          throw new Error(
            `no state fixture for root '${root}' at ${state}. A state-move oracle with no ` +
              `state silently degrades to the no-state one and proves something else entirely.`,
          );
        }
        cpSync(state, join(cwd, "terraform.tfstate"));
      }
      const opt = {
        cwd,
        encoding: "utf-8" as const,
        env: terraformEnv(),
        timeout: opts.timeoutMs ?? 300_000,
      };

      const init = spawnSync("terraform", ["init", "-no-color", "-input=false"], opt);
      if (init.status !== 0) {
        throw new Error(`terraform init failed in ${root}:\n${init.stderr || init.stdout}`);
      }
      const plan = spawnSync(
        "terraform",
        ["plan", "-no-color", "-input=false", "-refresh=false", "-out=tfplan"],
        opt,
      );
      if (plan.status !== 0) {
        throw new Error(`terraform plan failed in ${root}:\n${plan.stderr || plan.stdout}`);
      }
      const show = spawnSync("terraform", ["show", "-json", "tfplan"], { ...opt, maxBuffer: 64e6 });
      if (show.status !== 0) {
        throw new Error(`terraform show failed in ${root}:\n${show.stderr || show.stdout}`);
      }
      results.push({ root, plan: parseTerraformPlanFile(show.stdout) });
    }
    return results;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A resource's planned configuration, reduced to something address-independent.
 *
 * Attributes not known until apply are dropped rather than compared: they are
 * unknown on BOTH sides and carry no information, and keeping them would make
 * every signature differ by the same nothing. Attributes whose value is null are
 * dropped too — an unset optional and an absent one are the same configuration.
 */
export function configSignature(attrs: Record<string, unknown> | null, type: string): string {
  const flat = flattenAttributes(attrs ?? {});
  const parts: string[] = [];
  for (const [path, value] of [...flat.entries()].sort()) {
    if (value === null || value === undefined) continue;
    parts.push(`${path}=${JSON.stringify(value)}`);
  }
  return `${type}{${parts.join(",")}}`;
}

/** Every managed resource's configuration signature across a tree's roots. */
export function configSignatures(results: RootPlanResult[]): string[] {
  return results
    .flatMap((r) => r.plan.resourceChanges)
    .filter((rc) => rc.mode === "managed")
    .map((rc) => configSignature(rc.after, rc.type))
    .sort();
}

/**
 * The O1 verdict for a whole tree: is this plan a PURE STATE MOVE?
 *
 * Two conditions, and the second is the one people forget. Every managed
 * resource must be exactly `no-op` — `isNoOpPlan`, which is deliberately
 * stricter than "0 add / 0 destroy / 0 replace", since adopting a module forces
 * in-place UPDATES that satisfy the counts while plainly not being a no-op. And
 * the relocations must actually be relocations: a resource Terraform recognises
 * as moved carries `previous_address`, and a plan with no `previous_address`
 * anywhere is not a move, it is a coincidence.
 */
export interface MoveSafety {
  /** every managed resource plans as exactly `no-op`. */
  pureMove: boolean;
  /** the relocations Terraform itself recognised, `previous → current`. */
  moves: { address: string; previousAddress: string }[];
  /** what a failure looks like, for the assertion message. */
  offenders: { address: string; actions: string[] }[];
}

export function moveSafety(results: RootPlanResult[]): MoveSafety {
  const changes = results
    .flatMap((r) => r.plan.resourceChanges)
    .filter((c) => c.mode === "managed");
  return {
    pureMove: results.every((r) => isNoOpPlan(r.plan)),
    moves: results.flatMap((r) => movedAddresses(r.plan)),
    offenders: changes
      .filter((c) => !(c.actions.length === 1 && c.actions[0] === "no-op"))
      .map((c) => ({ address: c.address, actions: c.actions })),
  };
}
