/**
 * The plan oracles' environment and scratch hygiene — the parts of
 * `test/harness/plan.ts` that need no `terraform` to check.
 *
 * Two properties, and each was once quietly false. The ENVIRONMENT must make
 * terraform actually use the plugin cache: no fixture commits a lock file, and
 * without `TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE` Terraform ≥ 1.4
 * re-downloads the provider on every `init`, cache or no cache — which is how a
 * 60-test oracle run took 100 s a test and CI's cached plugin dir was never
 * read. The SCRATCH SWEEP must remove only what is ours and dead: a run that was
 * killed leaves a 700–850 MB provider copy per tree, and enough of those fill
 * the system drive, but the temp dir is shared and a sweep that followed a
 * symlink or took a name at face value would be deleting someone else's files.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  oracleScratch,
  SCRATCH_PREFIXES,
  STALE_MS,
  sweepStaleScratch,
  terraformEnv,
} from "./plan.ts";

const NOW = Date.now();
/** old enough that no live tree could be this old; see [[STALE_MS]]. */
const STALE = new Date(NOW - 2 * STALE_MS);
const FRESH = new Date(NOW);

const bases: string[] = [];
/** a stand-in temp dir, so the real one is never swept by a unit test. */
function fakeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "infraweaver-oracle-env-test-"));
  bases.push(dir);
  return dir;
}
function dirAged(base: string, name: string, at: Date): string {
  const path = join(base, name);
  mkdirSync(path);
  writeFileSync(join(path, "marker.txt"), "x");
  utimesSync(path, at, at);
  return path;
}

const planted: string[] = [];
function plant(vars: Record<string, string>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (process.env[k] === undefined) planted.push(k);
    process.env[k] = v;
  }
}

afterEach(() => {
  for (const k of planted) delete process.env[k];
  planted.length = 0;
  for (const b of bases) rmSync(b, { recursive: true, force: true });
  bases.length = 0;
});

describe("terraformEnv — what every oracle terraform runs under", () => {
  it("tells terraform to use the plugin cache even with no lock file", () => {
    // the line that makes the cache real: without it every init re-downloads.
    expect(terraformEnv().TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE).toBe("1");
    expect(terraformEnv().TF_IN_AUTOMATION).toBe("1");
  });

  it("defaults the plugin cache to one shared directory, and honours an exported one", () => {
    const saved = process.env.TF_PLUGIN_CACHE_DIR;
    try {
      delete process.env.TF_PLUGIN_CACHE_DIR;
      expect(terraformEnv().TF_PLUGIN_CACHE_DIR).toBe(join(tmpdir(), "tf-plugin-cache"));
      process.env.TF_PLUGIN_CACHE_DIR = join("elsewhere", "cache");
      expect(terraformEnv().TF_PLUGIN_CACHE_DIR).toBe(join("elsewhere", "cache"));
    } finally {
      if (saved === undefined) delete process.env.TF_PLUGIN_CACHE_DIR;
      else process.env.TF_PLUGIN_CACHE_DIR = saved;
    }
  });

  it("hands terraform no cloud credentials (O4) and leaves the rest alone", () => {
    plant({
      AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
      ARM_CLIENT_SECRET: "azure-secret",
      INFRAWEAVER_ORACLE_ENV_CANARY: "keep-me",
    });
    const env = terraformEnv();
    expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(env.ARM_CLIENT_SECRET).toBeUndefined();
    expect(env.INFRAWEAVER_ORACLE_ENV_CANARY).toBe("keep-me");
    expect(env.PATH ?? env.Path).toBeDefined();
  });

  it("is built fresh on each call, never a shared mutable object", () => {
    const a = terraformEnv();
    a.TF_IN_AUTOMATION = "tampered";
    expect(terraformEnv().TF_IN_AUTOMATION).toBe("1");
  });
});

describe("sweepStaleScratch — removes only what is ours and dead", () => {
  it("removes a stale directory under each of our prefixes", () => {
    const base = fakeTmp();
    const stale = SCRATCH_PREFIXES.map((p) => dirAged(base, `${p}abc123`, STALE));
    expect(sweepStaleScratch(base, NOW).sort()).toEqual([...stale].sort());
    for (const p of stale) expect(existsSync(p)).toBe(false);
  });

  it("keeps a fresh directory — a live run's tree looks exactly like this", () => {
    const base = fakeTmp();
    const live = dirAged(base, "infraweaver-plan-live00", FRESH);
    expect(sweepStaleScratch(base, NOW)).toEqual([]);
    expect(existsSync(join(live, "marker.txt"))).toBe(true);
  });

  it("keeps a stale directory that is not ours", () => {
    const base = fakeTmp();
    const theirs = dirAged(base, "someone-elses-plan-xyz", STALE);
    const nearMiss = dirAged(base, "infraweaver-planner", STALE);
    expect(sweepStaleScratch(base, NOW)).toEqual([]);
    expect(existsSync(theirs)).toBe(true);
    expect(existsSync(nearMiss)).toBe(true);
  });

  it("keeps a stale FILE wearing our prefix — only directories are scratch trees", () => {
    const base = fakeTmp();
    const file = join(base, "infraweaver-plan-notes.log");
    writeFileSync(file, "x");
    utimesSync(file, STALE, STALE);
    expect(sweepStaleScratch(base, NOW)).toEqual([]);
    expect(existsSync(file)).toBe(true);
  });

  it("never follows a symlink or junction wearing our prefix", () => {
    const base = fakeTmp();
    const target = dirAged(base, "not-ours-but-pointed-at", STALE);
    const link = join(base, "infraweaver-tfautomv-link");
    symlinkSync(target, link, "junction");
    utimesSync(link, STALE, STALE);
    expect(sweepStaleScratch(base, NOW)).toEqual([]);
    expect(existsSync(join(target, "marker.txt"))).toBe(true);
  });

  it("is hygiene, not a result: an unreadable temp dir sweeps nothing and throws nothing", () => {
    expect(sweepStaleScratch(join(fakeTmp(), "does-not-exist"), NOW)).toEqual([]);
  });

  it("treats exactly STALE_MS old as live — the cutoff is strictly older", () => {
    const base = fakeTmp();
    const edge = dirAged(base, "infraweaver-state-edge", new Date(NOW - STALE_MS));
    expect(sweepStaleScratch(base, NOW)).toEqual([]);
    expect(existsSync(edge)).toBe(true);
  });
});

describe("oracleScratch — a fresh tree, and one sweep per process", () => {
  it("creates a fresh prefixed directory and sweeps only on the process's first call", () => {
    // Order matters within this test and nowhere else in the file touches the
    // once-flag, so the first call here IS the process's first call.
    const first = fakeTmp();
    const stale = dirAged(first, "infraweaver-plan-dead01", STALE);
    const scratch = oracleScratch("infraweaver-plan-", first);
    expect(dirname(scratch)).toBe(first);
    expect(basename(scratch).startsWith("infraweaver-plan-")).toBe(true);
    expect(existsSync(scratch)).toBe(true);
    expect(existsSync(stale)).toBe(false);

    // a later call does not sweep again: the cost is paid once, and a tree
    // another worker made in the meantime is not re-judged by this one.
    const second = fakeTmp();
    const survivor = dirAged(second, "infraweaver-plan-dead02", STALE);
    const again = oracleScratch("infraweaver-tfautomv-", second);
    expect(dirname(again)).toBe(second);
    expect(existsSync(survivor)).toBe(true);
  });
});
