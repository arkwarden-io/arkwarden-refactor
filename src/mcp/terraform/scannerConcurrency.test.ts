/**
 * The ordering contract of the concurrent scan path.
 *
 * `runScanners` runs the read-only scanners at the same time, which is only safe
 * because of three invariants that nothing else asserts. Each one below is a
 * property a plausible future refactor would break silently — the scan would get
 * FASTER and start producing findings that depend on process timing, which in a
 * product that hashes findings into stable ids means a flapping gate rather than
 * a visible failure.
 *
 * Observation is by spawn order: the mocked subprocess records the start and end
 * of every invocation, so "did A finish before B started" is answerable without
 * timers or sleeps.
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { RunResult } from "#app/mcp/terraform/subprocess";
import { resetToolVersionCache } from "#app/mcp/terraform/toolchainIntegrity";

type Event = { phase: "start" | "end"; cmd: string; args: string[] };

const { events, inFlight, maxInFlight } = vi.hoisted(() => ({
  events: [] as Event[],
  inFlight: { n: 0 },
  maxInFlight: { n: 0 },
}));

vi.mock("#app/mcp/terraform/subprocess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/subprocess")>();
  const versionResult = (cmd: string): RunResult =>
    ({ status: 0, stdout: `${cmd} 9.9.9`, stderr: "", missing: false }) as RunResult;
  return {
    ...actual,
    // the integrity probe stays synchronous, and must not be counted as scan work
    run: (cmd: string, args: string[]) =>
      args[0] === "--version"
        ? versionResult(cmd)
        : ({ status: 0, stdout: "{}", stderr: "", missing: false } as RunResult),
    runAsync: async (cmd: string, args: string[]) => spy(cmd, args),
    // `runTfAsync` calls `runAsync` through a module-internal reference the mock
    // cannot intercept, so stub it directly — otherwise `terraform init` really
    // spawns (it did: 2.7s of network) and the ordering it establishes is
    // invisible to this file, which is the invariant most worth pinning.
    runTfAsync: async (args: string[]) => spy("terraform", args),
  };
});

async function spy(cmd: string, args: string[]): Promise<RunResult> {
  events.push({ phase: "start", cmd, args });
  inFlight.n += 1;
  maxInFlight.n = Math.max(maxInFlight.n, inFlight.n);
  // yield twice so a genuinely concurrent caller has a chance to overlap;
  // a sequential caller cannot, however many turns we give it.
  await Promise.resolve();
  await Promise.resolve();
  inFlight.n -= 1;
  events.push({ phase: "end", cmd, args });
  return { status: 0, stdout: "{}", stderr: "", missing: false } as RunResult;
}

const { runScanners } = await import("#app/mcp/terraform/scanners");

const CWD = mkdtempSync(`${tmpdir()}/iw-conc-`);
writeFileSync(join(CWD, "main.tf"), 'resource "null_resource" "a" {}\n');

const startIndexOf = (pred: (e: Event) => boolean): number =>
  events.findIndex((e) => e.phase === "start" && pred(e));
const endIndexOf = (pred: (e: Event) => boolean): number =>
  events.findIndex((e) => e.phase === "end" && pred(e));

const isInit = (e: Event) => e.args[0] === "init";
const isCheckov = (e: Event) => e.cmd === "checkov";
const isReader = (e: Event) => e.cmd === "trivy" || e.cmd === "tflint";

beforeEach(() => {
  events.length = 0;
  inFlight.n = 0;
  maxInFlight.n = 0;
  resetToolVersionCache();
});

describe("runScanners ordering contract", () => {
  it("finishes `terraform init` before any scanner reads the tree", async () => {
    // init WRITES `.terraform/` into the directory the other scanners are about
    // to read. Overlapping them lets trivy/checkov see a half-populated module
    // tree — findings that appear or vanish with download timing.
    await runScanners(CWD);

    const initEnd = endIndexOf(isInit);
    expect(initEnd, "terraform init never ran, so this asserts nothing").toBeGreaterThanOrEqual(0);
    const firstReaderStart = startIndexOf(isReader);
    expect(firstReaderStart, "no tree-reading scanner ran").toBeGreaterThanOrEqual(0);
    expect(initEnd).toBeLessThan(firstReaderStart);
  });

  it("actually overlaps the read-only scanners", async () => {
    // The whole point of the change. If someone re-serialises this loop the scan
    // stays correct and silently loses the speedup, so assert the overlap.
    await runScanners(CWD);
    expect(maxInFlight.n).toBeGreaterThan(1);
  });

  it("keeps a module-downloading checkov's downloads out of the tree the readers scan", async () => {
    // Left to itself, `--download-external-modules true` writes `.external_modules/`
    // into the tree tflint and trivy are reading — and leaves it there for every
    // later scan to read as the repository's own code. Pointed elsewhere, checkov
    // is a reader like the others and runs alongside them.
    await runScanners(CWD, { downloadExternalModules: true });

    const checkov = events.find((e) => e.phase === "start" && isCheckov(e));
    expect(checkov, "checkov never ran").toBeDefined();
    const at = checkov?.args.indexOf("--external-modules-download-path") ?? -1;
    const downloadDir = checkov?.args[at + 1] ?? "";
    expect(at).toBeGreaterThan(0);
    expect(relative(CWD, downloadDir).startsWith("..")).toBe(true);
    expect(existsSync(downloadDir), "the download outlived the scan").toBe(false);
    expect(maxInFlight.n).toBeGreaterThan(1);
  });

  it("lets a read-only checkov join the parallel phase", async () => {
    // The common case: with no module download checkov writes nothing, so it has
    // no reason to be serialised behind the others.
    await runScanners(CWD);

    const checkovStart = startIndexOf(isCheckov);
    const lastReaderEnd = events.reduce(
      (acc, e, i) => (e.phase === "end" && isReader(e) ? i : acc),
      -1,
    );
    expect(checkovStart).toBeGreaterThanOrEqual(0);
    expect(checkovStart).toBeLessThan(lastReaderEnd);
  });
});

describe("checkov variable-file runs that download modules", () => {
  it("gives each concurrent run its own download directory, inside the one removed afterwards", async () => {
    // Three runs at a time cloning into one directory collide on the same module
    // path. Each run gets a child of the scan's download directory, so the parent
    // still names every fetched module and one removal cleans them all.
    const tree = mkdtempSync(`${tmpdir()}/iw-conc-vars-`);
    mkdirSync(join(tree, "envs"));
    writeFileSync(
      join(tree, "envs", "main.tf"),
      'provider "null" {}\nresource "null_resource" "b" {}\n',
    );
    for (const env of ["dev", "stage", "prod"]) {
      writeFileSync(join(tree, "envs", `${env}.tfvars`), 'x = "1"\n');
    }
    await runScanners(tree, {
      downloadExternalModules: true,
      varFiles: ["dev", "stage", "prod"].map((env) => ({
        file: `envs/${env}.tfvars`,
        root: "envs",
      })),
    });

    const paths = events
      .filter((e) => e.phase === "start" && isCheckov(e))
      .map((e) => e.args[e.args.indexOf("--external-modules-download-path") + 1] ?? "");
    const [whole, ...perRun] = paths;
    expect(perRun).toHaveLength(3);
    expect(new Set(perRun).size, "two runs share a download directory").toBe(3);
    for (const p of perRun) {
      expect(relative(whole ?? "", p).startsWith("..")).toBe(false);
      expect(p).not.toBe(whole);
      expect(existsSync(p), "the download outlived the scan").toBe(false);
    }
  });
});
