/**
 * Guard for the example workflows customers copy: they must not download the same
 * tools on every run, and must not carry a cache that nothing reads.
 *
 * Without a cache every scheduled run reinstalls checkov (most of a minute). Terraform's
 * providers are the other way round: `init` runs in the engine's sandbox, which gives it a
 * plugin cache of its own for the run and drops the runner's `TF_PLUGIN_CACHE_DIR` on purpose
 * (see `src/mcp/terraform/tfSandbox.ts` in `@arkwarden/scan`), so a workflow that caches a provider directory only
 * caches an empty one and spends the restore and the save for nothing. The reference shape is
 * `examples/terraform-code-review.yml`; this holds the rest to it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

interface Step {
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
}
interface Job {
  steps?: Step[];
}

const files: string[] = [];
for (const dir of ["examples", join("examples", "workflows")]) {
  for (const f of readdirSync(join(repoRoot, dir))) {
    if (f.endsWith(".yml")) files.push(join(dir, f).replace(/\\/g, "/"));
  }
}

function jobsOf(file: string): [string, Step[]][] {
  const doc = parse(readFileSync(join(repoRoot, file), "utf8")) as { jobs?: Record<string, Job> };
  return Object.entries(doc.jobs ?? {}).map(([name, job]) => [name, job.steps ?? []]);
}

const uses = (s: Step, action: string) => (s.uses ?? "").startsWith(`${action}@`);
const cachesPath = (s: Step, needle: string) =>
  uses(s, "actions/cache") && String(s.with?.path ?? "").includes(needle);

describe("example workflows cache the tools they download", () => {
  it("finds the examples (guards the parser itself)", () => {
    expect(files.length).toBeGreaterThan(25);
  });

  it("parses every example", () => {
    for (const f of files) expect(() => jobsOf(f), f).not.toThrow();
  });

  it("restores checkov from a cache and installs it only on a miss", () => {
    for (const f of files) {
      for (const [job, steps] of jobsOf(f)) {
        const install = steps.find((s) => /pipx install checkov/.test(s.run ?? ""));
        if (!install) continue;
        const cache = steps.findIndex((s) => cachesPath(s, "pipx/venvs/checkov"));
        const at = `${f} (job ${job})`;
        expect(cache, `${at}: checkov is not cached`).toBeGreaterThan(-1);
        expect(cache, `${at}: the cache comes after the install`).toBeLessThan(
          steps.indexOf(install),
        );
        expect(install.if, `${at}: the install runs on a cache hit too`).toMatch(/cache-hit/);
        expect(String(steps[cache]?.with?.key), at).toContain("checkov-3.");
      }
    }
  });

  it("does not cache a provider directory the sandboxed Terraform never reads", () => {
    for (const f of files) {
      for (const [job, steps] of jobsOf(f)) {
        const at = `${f} (job ${job})`;
        expect(
          steps.filter((s) => cachesPath(s, "terraform-plugins")),
          `${at}: caches a provider directory the sandbox does not use`,
        ).toEqual([]);
        expect(
          steps.filter((s) => s.env?.TF_PLUGIN_CACHE_DIR !== undefined),
          `${at}: sets TF_PLUGIN_CACHE_DIR, which the sandbox drops`,
        ).toEqual([]);
      }
    }
  });

  it("lets setup-trivy keep its database between runs", () => {
    for (const f of files) {
      for (const [job, steps] of jobsOf(f)) {
        for (const s of steps.filter((x) => uses(x, "aquasecurity/setup-trivy"))) {
          expect(s.with?.cache, `${f} (job ${job}): setup-trivy cache`).toBe(true);
        }
      }
    }
  });
});
