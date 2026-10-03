/**
 * Synthesise a committed `terraform.tfstate` for each fixture root — the input
 * the O1 state-move oracle needs and could not otherwise have.
 *
 * WHY SYNTHESISE AT ALL. The plan oracle in `test/harness/plan.ts` plans with NO
 * state, which makes every resource a create and proves CONFIGURATION FIDELITY:
 * the refactor preserved what the resources are. It says nothing whatsoever
 * about whether `moved {}` blocks cover the relocation, and that is the invariant
 * that decides whether an apply destroys live infrastructure. Proving THAT needs
 * a plan against prior state — and `terraform apply` against real AWS is not
 * something a test suite can have.
 *
 * HOW THIS IS NOT A FABRICATION. The state is not hand-written; it is derived by
 * TERRAFORM, from the fixture's own `before/` tree, by a fixed-point loop:
 *
 *   1. plan `before/` with no state — every resource is a create, and the plan
 *      carries the fully-evaluated `after` object for each one;
 *   2. write those objects into a state file, giving each instance an `id`
 *      (the one value nothing can derive, since a real one comes from the API);
 *   3. plan `before/` AGAIN, against that state. References that were unknown in
 *      step 1 — `bucket = aws_s3_bucket.this.id` and friends — now resolve, so
 *      terraform reports exactly which attributes are still wrong;
 *   4. merge those in and repeat, until the tree plans clean against its own
 *      state.
 *
 * That last condition is the whole guarantee, and it is checked, not asserted:
 * **the generated state is accepted only when `before/` plans to all-no-op
 * against it.** A state that does not represent "the before tree, applied" fails
 * this and the script exits non-zero. Terraform decides, not us.
 *
 * WHAT IS OBVIOUSLY SYNTHETIC, and deliberately so. Every `id` is prefixed
 * `synthetic-`. Nothing here is a record of real infrastructure and nothing
 * should be able to be mistaken for one. Ids are irrelevant to the property
 * under test in any case: `moved {}` operates on ADDRESSES, and an address never
 * contains an id.
 *
 * `terraform_version` is written as the fixtures' own floor (`required_version
 * >= 1.9.0`) rather than whatever generated it. Terraform refuses to read state
 * written by a NEWER version than itself, so stamping the local version would
 * make a state generated on a workstation unreadable by the pinned CI terraform.
 *
 * Usage:
 *   `node scripts/synthesise-state.ts [fixture ...]`   write (no args = every
 *                                                      fixture declaring O1)
 *   `node scripts/synthesise-state.ts --check`         regenerate and compare,
 *                                                      exit 1 on any difference
 *
 * `--check` is what CI runs. It deliberately does NOT go through `git diff`:
 * `test/fixtures/` is currently listed in `.gitignore`, so a git-based check
 * would pass by comparing nothing at all — the exact silent-vacuum failure this
 * corpus exists to prevent.
 */

import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const FIXTURES = join(import.meta.dirname, "..", "test", "fixtures");
/** the fixtures' `required_version` floor — see the header. */
const STATE_TERRAFORM_VERSION = "1.9.0";
/** stable so the committed file does not churn between runs. */
const LINEAGE = "00000000-0000-4000-8000-000000000001";
/** the loop converges in two or three rounds; more than this is a defect. */
const MAX_ROUNDS = 8;

interface StateInstance {
  index_key?: string | number;
  schema_version: number;
  attributes: Record<string, unknown>;
}
interface StateResource {
  module?: string;
  mode: "managed";
  type: string;
  name: string;
  provider: string;
  instances: StateInstance[];
}

interface PlanChange {
  address: string;
  module_address?: string;
  mode: string;
  type: string;
  name: string;
  index?: string | number;
  provider_name: string;
  change: {
    actions: string[];
    after: Record<string, unknown> | null;
    after_unknown: unknown;
  };
}

const tfEnv = {
  ...process.env,
  TF_IN_AUTOMATION: "1",
  TF_PLUGIN_CACHE_DIR: process.env.TF_PLUGIN_CACHE_DIR ?? join(tmpdir(), "tf-plugin-cache"),
  // no fixture commits a lock file, and without this Terraform ≥ 1.4 ignores the
  // cache and re-downloads the provider on every init. Same reasoning as
  // `terraformEnv` in test/harness/plan.ts.
  TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE: "1",
};

function tf(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("terraform", args, {
    cwd,
    encoding: "utf-8",
    env: tfEnv,
    maxBuffer: 64e6,
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function must(label: string, cwd: string, args: string[]): string {
  const r = tf(cwd, args);
  if (r.status !== 0) throw new Error(`${label} failed in ${cwd}:\n${r.stderr || r.stdout}`);
  return r.stdout;
}

/** every root module in a tree — a directory with a top-level `provider` block.
 *  Mirrors `findRoots` in test/harness/plan.ts; kept separate so a script and a
 *  test suite do not import each other. */
function findRoots(dir: string): string[] {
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

/** resource schema versions, so a state entry declares the version the installed
 *  provider actually wrote — a wrong one sends terraform through a needless
 *  upgrade path. */
function schemaVersions(cwd: string): Map<string, number> {
  const out = new Map<string, number>();
  const raw = JSON.parse(must("providers schema", cwd, ["providers", "schema", "-json"])) as {
    provider_schemas?: Record<string, { resource_schemas?: Record<string, { version?: number }> }>;
  };
  for (const provider of Object.values(raw.provider_schemas ?? {}))
    for (const [type, schema] of Object.entries(provider.resource_schemas ?? {}))
      out.set(type, schema.version ?? 0);
  return out;
}

/** recursively sort object keys so the committed JSON is byte-stable. */
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return Object.fromEntries(entries.map(([k, v]) => [k, stable(v)]));
}

function serialise(resources: StateResource[]): string {
  const ordered = [...resources].sort((a, b) =>
    `${a.module ?? ""}${a.type}${a.name}`.localeCompare(`${b.module ?? ""}${b.type}${b.name}`),
  );
  return `${JSON.stringify(
    {
      version: 4,
      terraform_version: STATE_TERRAFORM_VERSION,
      serial: 1,
      lineage: LINEAGE,
      outputs: {},
      resources: ordered.map((r) => ({
        ...(r.module ? { module: r.module } : {}),
        mode: r.mode,
        type: r.type,
        name: r.name,
        provider: r.provider,
        instances: r.instances.map((i) => ({
          ...(i.index_key !== undefined ? { index_key: i.index_key } : {}),
          schema_version: i.schema_version,
          attributes: stable(i.attributes),
        })),
      })),
    },
    null,
    2,
  )}\n`;
}

/**
 * Drive the fixed-point loop for one root and return the state text.
 * Throws unless the tree ends up planning clean against what it produced.
 */
function synthesiseRoot(treeDir: string, root: string): string {
  const scratch = mkdtempSync(join(tmpdir(), "infraweaver-state-"));
  try {
    cpSync(treeDir, scratch, { recursive: true });
    const cwd = root === "." ? scratch : join(scratch, root);
    mkdirSync(tfEnv.TF_PLUGIN_CACHE_DIR, { recursive: true });
    must("init", cwd, ["init", "-no-color", "-input=false"]);
    const versions = schemaVersions(cwd);

    const resources: StateResource[] = [];
    const upsert = (rc: PlanChange): StateInstance => {
      const match = (r: StateResource) =>
        (r.module ?? "") === (rc.module_address ?? "") && r.type === rc.type && r.name === rc.name;
      let entry = resources.find(match);
      if (!entry) {
        entry = {
          ...(rc.module_address ? { module: rc.module_address } : {}),
          mode: "managed",
          type: rc.type,
          name: rc.name,
          provider: `provider["${rc.provider_name}"]`,
          instances: [],
        };
        resources.push(entry);
      }
      let instance = entry.instances.find((i) => (i.index_key ?? null) === (rc.index ?? null));
      if (!instance) {
        instance = {
          ...(rc.index !== undefined ? { index_key: rc.index } : {}),
          schema_version: versions.get(rc.type) ?? 0,
          attributes: {},
        };
        entry.instances.push(instance);
      }
      return instance;
    };

    for (let round = 0; round < MAX_ROUNDS; round++) {
      must("plan", cwd, ["plan", "-no-color", "-input=false", "-refresh=false", "-out=tfplan"]);
      const plan = JSON.parse(must("show", cwd, ["show", "-json", "tfplan"])) as {
        resource_changes?: PlanChange[];
      };
      const managed = (plan.resource_changes ?? []).filter((rc) => rc.mode === "managed");
      const dirty = managed.filter(
        (rc) => !(rc.change.actions.length === 1 && rc.change.actions[0] === "no-op"),
      );
      if (dirty.length === 0) {
        if (managed.length === 0) throw new Error(`${root} has no managed resources to record`);
        console.log(`  ${root}: converged after ${round} round(s), ${managed.length} resource(s)`);
        return serialise(resources);
      }
      for (const rc of dirty) {
        const instance = upsert(rc);
        for (const [k, v] of Object.entries(rc.change.after ?? {}))
          if (v !== null) instance.attributes[k] = v;
        // an attribute still unknown after apply is recorded as null rather than
        // invented — terraform treats it as "not yet read", which is honest.
        for (const k of Object.keys((rc.change.after_unknown ?? {}) as Record<string, unknown>))
          if (instance.attributes[k] === undefined) instance.attributes[k] = null;
        // the one value nothing can derive. Prefixed so no reader can mistake
        // this file for a record of real infrastructure.
        if (instance.attributes.id == null) {
          const suffix = rc.index !== undefined ? `-${rc.index}` : "";
          instance.attributes.id = `synthetic-${rc.type}-${rc.name}${suffix}`;
        }
      }
      writeFileSync(join(cwd, "terraform.tfstate"), serialise(resources));
    }
    throw new Error(
      `${root} did not converge in ${MAX_ROUNDS} rounds — the synthesised state does not ` +
        `represent the before/ tree, and using it would prove nothing.`,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** fixtures whose contract declares the O1 oracle. */
function o1Fixtures(): string[] {
  return readdirSync(FIXTURES)
    .filter((name) => {
      const contract = join(FIXTURES, name, "assert.yaml");
      if (!existsSync(contract)) return false;
      const text = readFileSync(contract, "utf8");
      return /^oracles:.*\bO1\b/m.test(text) && existsSync(join(FIXTURES, name, "before"));
    })
    .sort();
}

const args = process.argv.slice(2);
const check = args.includes("--check");
const requested = args.filter((a) => !a.startsWith("--"));
const targets = requested.length > 0 ? requested : o1Fixtures();
if (targets.length === 0) throw new Error("no fixtures declare the O1 oracle");
if (tf(process.cwd(), ["version"]).status !== 0)
  throw new Error("`terraform` is not on PATH — this script needs a real one");

const stale: string[] = [];
for (const fixture of targets) {
  const before = join(FIXTURES, fixture, "before");
  if (!existsSync(before)) throw new Error(`${fixture} has no before/ tree`);
  console.log(fixture);
  for (const root of findRoots(before)) {
    const text = synthesiseRoot(before, root);
    const dest = join(FIXTURES, fixture, "state", root === "." ? "" : root);
    const file = join(dest, "terraform.tfstate");
    const shown = relative(process.cwd(), file);
    if (check) {
      const current = existsSync(file) ? readFileSync(file, "utf8") : null;
      if (current === text) {
        console.log(`  ${root}: up to date`);
      } else {
        stale.push(shown);
        console.log(`  ${root}: STALE — ${current === null ? "missing" : "differs"}`);
      }
      continue;
    }
    mkdirSync(dest, { recursive: true });
    writeFileSync(file, text);
    console.log(`  ${root}: wrote ${shown}`);
  }
}

if (check && stale.length > 0) {
  console.error(
    `\n${stale.length} state fixture(s) no longer represent their before/ tree:\n` +
      `${stale.map((f) => `  ${f}`).join("\n")}\n\n` +
      `Regenerate with \`node scripts/synthesise-state.ts\` and review the diff — a state that ` +
      `has drifted from the tree it claims to represent makes the O1 oracle prove nothing.`,
  );
  process.exit(1);
}
