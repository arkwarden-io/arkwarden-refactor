import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// terraform is stubbed; what is observed is how many inits are in flight at
// once, and which ones ran alone.
const state = vi.hoisted(() => ({
  inFlight: 0,
  peak: 0,
  // in-flight count seen when each root's init started, by cwd
  atStart: new Map<string, number>(),
  failing: new Set<string>(),
}));

vi.mock("#app/mcp/terraform/subprocess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/subprocess")>();
  return {
    ...actual,
    runTfAsync: async (args: string[], cwd: string) => {
      if (args[0] !== "init") return { status: 0, stdout: "{}", stderr: "", missing: false };
      state.inFlight += 1;
      state.atStart.set(cwd, state.inFlight);
      state.peak = Math.max(state.peak, state.inFlight);
      await new Promise((r) => setTimeout(r, 5));
      state.inFlight -= 1;
      if (state.failing.has(cwd)) {
        return { status: 1, stdout: "", stderr: "Error: boom", missing: false };
      }
      return { status: 0, stdout: "", stderr: "", missing: false };
    },
  };
});

const { initConcurrency, initFailures, resetTerraformInitCache, scanValidate } = await import(
  "#app/mcp/terraform/scanners"
);
const { resetTreeTrust } = await import("#app/mcp/terraform/treeTrust");

const provider = (name: string) => `terraform {
  required_providers {
    ${name} = { source = "hashicorp/${name}", version = "~> 1.0" }
  }
}

provider "${name}" {}
`;

let dir: string;
const write = (rel: string, text: string) => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "iw-init-conc-"));
  state.inFlight = 0;
  state.peak = 0;
  state.atStart.clear();
  state.failing.clear();
  resetTerraformInitCache();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  resetTreeTrust();
});

describe("initConcurrency", () => {
  it("defaults to 3 and reads INFRAWEAVER_INIT_CONCURRENCY", () => {
    expect(initConcurrency({})).toBe(3);
    expect(initConcurrency({ INFRAWEAVER_INIT_CONCURRENCY: "1" })).toBe(1);
    expect(initConcurrency({ INFRAWEAVER_INIT_CONCURRENCY: " 5 " })).toBe(5);
  });

  it("falls back to the default for anything that is not a positive integer, and caps it", () => {
    for (const bad of ["0", "-2", "x", "2.5", ""]) {
      expect(initConcurrency({ INFRAWEAVER_INIT_CONCURRENCY: bad })).toBe(3);
    }
    expect(initConcurrency({ INFRAWEAVER_INIT_CONCURRENCY: "500" })).toBe(8);
  });
});

describe("terraform init across roots", () => {
  it("warms the plugin cache with one root, then runs the rest at most 3 at a time", async () => {
    for (const r of ["a", "b", "c", "d", "e", "f"]) write(`env/${r}/main.tf`, provider("aws"));
    await scanValidate(dir);

    expect([...state.atStart]).toHaveLength(6);
    // the first root of the provider set ran alone
    expect(state.atStart.get(join(dir, "env/a"))).toBe(1);
    // the rest overlapped, but never beyond the limit
    expect(state.peak).toBe(3);
  });

  it("inits the first root of every distinct provider set alone", async () => {
    for (const r of ["a", "b", "c"]) write(`env/${r}/main.tf`, provider("aws"));
    write("env/x/main.tf", provider("random"));
    write("env/y/main.tf", provider("random"));
    await scanValidate(dir);

    // a (aws) and x (random) each fill the cache alone, so neither shares it
    // with a concurrent writer; b, c and y only read from it
    expect(state.atStart.get(join(dir, "env/a"))).toBe(1);
    expect(state.atStart.get(join(dir, "env/x"))).toBe(1);
    expect(state.peak).toBeLessThanOrEqual(3);
    expect(state.peak).toBeGreaterThan(1);
  });

  it("treats a root with its own lock file as a different set", async () => {
    write("env/a/main.tf", provider("aws"));
    write("env/b/main.tf", provider("aws"));
    write("env/b/.terraform.lock.hcl", 'provider "registry.terraform.io/hashicorp/aws" {}\n');
    await scanValidate(dir);

    expect(state.atStart.get(join(dir, "env/a"))).toBe(1);
    expect(state.atStart.get(join(dir, "env/b"))).toBe(1);
    expect(state.peak).toBe(1);
  });

  it("runs one at a time when INFRAWEAVER_INIT_CONCURRENCY is 1", async () => {
    vi.stubEnv("INFRAWEAVER_INIT_CONCURRENCY", "1");
    for (const r of ["a", "b", "c", "d"]) write(`env/${r}/main.tf`, provider("aws"));
    await scanValidate(dir);

    expect([...state.atStart]).toHaveLength(4);
    expect(state.peak).toBe(1);
  });

  it("records a failed init against the root that failed, whatever order they finish in", async () => {
    for (const r of ["a", "b", "c", "d"]) write(`env/${r}/main.tf`, provider("aws"));
    state.failing.add(join(dir, "env/c"));
    await scanValidate(dir);

    expect(initFailures(dir).map((f) => f.root)).toEqual(["env/c"]);
  });

  it("does not re-init an unchanged root on the next scan", async () => {
    for (const r of ["a", "b", "c"]) write(`env/${r}/main.tf`, provider("aws"));
    await scanValidate(dir);
    state.atStart.clear();
    await scanValidate(dir);

    expect(state.atStart.size).toBe(0);
  });
});
