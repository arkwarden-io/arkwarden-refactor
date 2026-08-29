/**
 * The two supply-chain gates AT THEIR CALL SITES.
 *
 * `toolchainIntegrity.test.ts` and `scannerEgress.test.ts` prove the two DECISION
 * functions are correct. Neither proves the decision is ever CONSULTED — both
 * gates could be deleted from `scanners.ts` with those suites (and the rest of
 * the engine suite) still fully green, because nothing exercised a scanner entry
 * point and looked at what reached the subprocess.
 *
 * A correct oracle nobody calls is not a control, so this file asserts the
 * enforcement instead of the arithmetic: what `run()` was invoked with, and
 * whether it was invoked at all. Everything is driven through `runScanners` —
 * the entry point `terraform_scan` and the remediation verifier both use — so
 * the gate is exercised on the path that actually ships.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { parseToolsNetwork } from "#app/mcp/terraform/scannerEgress";
import type { RunResult } from "#app/mcp/terraform/subprocess";
import { resetToolVersionCache } from "#app/mcp/terraform/toolchainIntegrity";

type Call = { cmd: string; args: string[]; env: Record<string, string> | undefined };

const { calls, versions } = vi.hoisted(() => ({
  calls: [] as Call[],
  /** tool -> what `<tool> --version` prints on this fake PATH; absent = not installed. */
  versions: new Map<string, string>(),
}));

vi.mock("#app/mcp/terraform/subprocess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/subprocess")>();
  const record = (
    cmd: string,
    args: string[],
    extraEnv?: Record<string, string>,
  ): RunResult => {
    calls.push({ cmd, args, env: extraEnv });
    if (args[0] === "--version") {
      const v = versions.get(cmd);
      return { status: 0, stdout: v ?? "", stderr: "", missing: v === undefined } as RunResult;
    }
    return { status: 0, stdout: "{}", stderr: "", missing: false } as RunResult;
  };
  return {
    ...actual,
    run: (cmd: string, args: string[], _cwd: string, extraEnv?: Record<string, string>) =>
      record(cmd, args, extraEnv),
    // The scan path spawns through `runAsync` now that the read-only scanners run
    // concurrently; the integrity probe stays on `run`. Both seams are stubbed so
    // this file keeps asserting what reached the subprocess, not which of the two
    // helpers the caller happened to use.
    runAsync: async (
      cmd: string,
      args: string[],
      _cwd: string,
      extraEnv?: Record<string, string>,
    ) => record(cmd, args, extraEnv),
  };
});

const { runScanners, scanTflint } = await import("#app/mcp/terraform/scanners");

const CWD = mkdtempSync(`${tmpdir()}/iw-gates-`);

/** Calls that are an actual scan — i.e. not the `--version` integrity probe. */
const scanCalls = () => calls.filter((c) => c.args[0] !== "--version");
const scanOf = (tool: string) => scanCalls().find((c) => c.cmd === tool);

beforeEach(() => {
  calls.length = 0;
  versions.clear();
  resetToolVersionCache();
});

describe("compromised-scanner gate is consulted before a scanner runs", () => {
  it("refuses a known-compromised trivy — and never spawns it", async () => {
    versions.set("trivy", "Version: 0.69.4");

    await expect(runScanners(CWD)).rejects.toThrow(/known-compromised/);

    // The whole point of failing closed: the backdoored binary did not run. A
    // message would be worthless if the scan happened anyway.
    expect(scanOf("trivy"), "trivy was executed despite the integrity gate").toBeUndefined();
  });

  it("names the advisory and the remedy, not just 'refused'", async () => {
    versions.set("trivy", "Version: 0.69.5");
    await expect(runScanners(CWD)).rejects.toThrow(/GHSA-69fq-xp46-6x23/);
  });

  it("throws rather than degrading to a skipped outcome", async () => {
    // Every OTHER scanner problem degrades to `skipped`, so a missing tool cannot
    // block a run. Knowingly executing malware is the one case that must stop the
    // run — a regression to `skipped` here would be silent and total.
    versions.set("trivy", "Version: 0.69.6");
    let outcome: unknown;
    try {
      outcome = await runScanners(CWD);
    } catch {
      outcome = "threw";
    }
    expect(outcome).toBe("threw");
  });

  it("still runs a clean release — the gate must never fail a good run", async () => {
    versions.set("trivy", "Version: 0.69.3");
    await expect(runScanners(CWD)).resolves.toBeDefined();
    expect(scanOf("trivy")).toBeDefined();
  });

  it("probes tflint and checkov too, so a future advisory needs only a denylist row", async () => {
    versions.set("tflint", "TFLint version 0.52.0");
    versions.set("checkov", "3.2.451");
    await runScanners(CWD);
    for (const tool of ["tflint", "checkov"]) {
      expect(
        calls.some((c) => c.cmd === tool && c.args[0] === "--version"),
        `${tool} was never version-probed, so no advisory could ever apply to it`,
      ).toBe(true);
    }
  });
});

describe("egress denial reaches the subprocess", () => {
  const deny = () => parseToolsNetwork("deny");

  it("hands a denied trivy the blackhole proxy in its env", async () => {
    versions.set("trivy", "Version: 0.69.3");
    await runScanners(CWD, { toolsNetwork: deny() });

    const scan = scanOf("trivy");
    expect(scan?.env, "trivy ran with no env overlay — egress denial was not applied").toBeTruthy();
    expect(scan?.env?.HTTPS_PROXY).toBe("http://127.0.0.1:9");
    // Both spellings: Go reads either, Python's requests prefers lowercase.
    expect(scan?.env?.https_proxy).toBe("http://127.0.0.1:9");
  });

  it("admits exactly the denied tool's own documented endpoints via NO_PROXY", async () => {
    versions.set("trivy", "Version: 0.69.3");
    versions.set("tflint", "TFLint version 0.52.0");
    await runScanners(CWD, { toolsNetwork: deny() });

    expect(scanOf("trivy")?.env?.NO_PROXY).toContain("ghcr.io"); // trivy's DB registry
    expect(scanOf("trivy")?.env?.NO_PROXY).not.toContain("github.com"); // tflint's, not trivy's
    expect(scanOf("tflint")?.env?.NO_PROXY).toContain("github.com");
  });

  it("passes an operator's private mirror through to the running scanner", async () => {
    versions.set("trivy", "Version: 0.69.3");
    await runScanners(CWD, { toolsNetwork: parseToolsNetwork("deny,allow=mirror.internal.example") });
    expect(scanOf("trivy")?.env?.NO_PROXY).toContain("mirror.internal.example");
  });

  it("applies the overlay to tflint's --init fetch, not only its scan", () => {
    // --init is the call that actually reaches the network (ruleset plugins), so
    // denying only the scan would leave the fetch unbounded. It runs once per
    // directory and only where the repo ships a .tflint.hcl, hence the fresh dir.
    const dir = mkdtempSync(`${tmpdir()}/iw-tflint-`);
    writeFileSync(join(dir, ".tflint.hcl"), 'plugin "aws" { enabled = true }\n');
    versions.set("tflint", "TFLint version 0.52.0");

    scanTflint(dir, deny());

    const init = calls.find((c) => c.cmd === "tflint" && c.args[0] === "--init");
    expect(init, "tflint --init never ran, so this asserts nothing").toBeDefined();
    expect(init?.env?.HTTPS_PROXY).toBe("http://127.0.0.1:9");
    // ...and the plugin host stays reachable, or denial becomes an outage.
    expect(init?.env?.NO_PROXY).toContain("github.com");
  });

  it("leaves an open policy completely alone — deny is opt-in", async () => {
    versions.set("trivy", "Version: 0.69.3");
    await runScanners(CWD, { toolsNetwork: parseToolsNetwork("open") });
    expect(scanOf("trivy")?.env).toBeUndefined();
  });

  it("honours a per-tool override at the call site, not just in the parser", async () => {
    versions.set("trivy", "Version: 0.69.3");
    versions.set("tflint", "TFLint version 0.52.0");
    await runScanners(CWD, { toolsNetwork: parseToolsNetwork("deny,trivy=open") });

    expect(scanOf("trivy")?.env).toBeUndefined();
    expect(scanOf("tflint")?.env?.HTTPS_PROXY).toBe("http://127.0.0.1:9");
  });

  it("records egress_isolation only when the overlay was actually applied", async () => {
    // terraform_scan surfaces this claim per scanner in its result, so it must
    // track what the subprocess got — never what the input asked for. (It is
    // deliberately NOT in the signed evidence bundle: adding it there is a
    // schema change, tracked as part of the netns upgrade, roadmap #9.)
    versions.set("trivy", "Version: 0.69.3");
    const denied = (await runScanners(CWD, { toolsNetwork: deny() })).find(
      (o) => o.source === "trivy",
    );
    expect(denied?.egress_isolation).toBe("partial");

    calls.length = 0;
    resetToolVersionCache();
    versions.set("trivy", "Version: 0.69.3");
    const open = (await runScanners(CWD)).find((o) => o.source === "trivy");
    expect(open?.egress_isolation).toBeUndefined();
  });
});
