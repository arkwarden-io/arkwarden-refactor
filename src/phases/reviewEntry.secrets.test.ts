// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyReviewEntry, runReviewWithoutAgent } from "#app/phases/reviewEntry";
import { parseToolSelection } from "#app/scan/index";
import type { ToolState } from "#app/toolState";
import type { ResolvedPayload } from "#app/utils/config/payload";
import { pathWithout } from "../../test/pathWithout.ts";

/**
 * A pull request with no Terraform, run for real from the diff to the gate outputs over a git
 * checkout. Only betterleaks is a stand-in, so the test needs no toolchain.
 */

// the job summary is written only inside GitHub Actions, so it is captured here
const writeSummary = vi.hoisted(() => vi.fn(async (_text: string) => {}));
vi.mock("#app/utils/cli", async (original) => ({ ...(await original<object>()), writeSummary }));
const written = () => writeSummary.mock.calls.map(([text]) => text).join("\n");

const tempDirs: string[] = [];
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-secrets-only-"));
  tempDirs.push(dir);
  return dir;
}

let outputs = "";
beforeEach(() => {
  const dir = makeDir();
  outputs = join(dir, "outputs");
  writeFileSync(outputs, "");
  vi.stubEnv("GITHUB_OUTPUT", outputs);
  writeSummary.mockClear();
  vi.stubEnv("GITHUB_BASE_REF", "");
  vi.stubEnv("GITHUB_EVENT_NAME", "push");
  vi.stubEnv("GITHUB_EVENT_PATH", "");
  vi.stubEnv("GITHUB_WORKSPACE", dir);
  vi.stubEnv("RUNNER_TEMP", dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** a stand-in betterleaks on PATH; null takes it off the PATH */
function betterleaks(script: string | null): void {
  const rest = pathWithout("betterleaks");
  if (script === null) {
    vi.stubEnv("PATH", rest);
    return;
  }
  const bin = makeDir();
  const file = join(bin, "betterleaks");
  writeFileSync(file, `#!/bin/sh\nwhile [ "$1" != "-o" ]; do shift; done\n${script}\n`);
  chmodSync(file, 0o755);
  vi.stubEnv("PATH", `${bin}:${rest}`);
}

const report = (findings: object[]) =>
  `cat > "$2" <<'JSON'\n${JSON.stringify({ findings, scan: { state: "complete" } })}\nJSON`;

const LEAK = report([{ rule_id: "generic-api-key", location: { path: "app.env", start_line: 1 } }]);

/**
 * a checkout whose head commit adds `files` on top of a base holding `base`; the configuration
 * is in a directory of its own, so a file at the root is not one it may read
 */
function pullRequest(
  files: Record<string, string>,
  base: Record<string, string> = { "infra/main.tf": "terraform {}\n" },
) {
  const cwd = makeDir();
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd,
      encoding: "utf-8",
    }).trim();
  const commit = (tree: Record<string, string>) => {
    for (const [path, content] of Object.entries(tree)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), content);
    }
    git("add", "-A");
    git("commit", "-q", "-m", "c");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  const baseSha = commit(base);
  const headSha = commit(files);
  return {
    cwd,
    pr: {
      number: 1,
      action: "opened",
      draft: false,
      fork: false,
      baseSha,
      headSha,
      baseRef: "main",
    },
  };
}

async function review(
  change: ReturnType<typeof pullRequest>,
  extra: { tools?: string; blockOnInconclusive?: boolean; draft?: boolean } = {},
) {
  const payload = {
    mode: "TerraformCodeReview",
    cwd: change.cwd,
    pullRequest: { ...change.pr, draft: extra.draft ?? false },
    toolsEnabled: parseToolSelection(extra.tools ?? "+betterleaks"),
    blockOnInconclusive: extra.blockOnInconclusive,
  } as unknown as ResolvedPayload;
  const entry = classifyReviewEntry(payload);
  if (entry.kind !== "skip") throw new Error(`expected a skip, got ${entry.kind}`);
  const toolState = { findingDetails: "all" } as ToolState;
  return await runReviewWithoutAgent(entry, { payload, toolState });
}

/** the value of an output as the runner's file command records it */
const output = (name: string) =>
  new RegExp(`^${name}<<(\\S+)\\n([\\s\\S]*?)\\n\\1$`, "m").exec(
    readFileSync(outputs, "utf-8"),
  )?.[2];

describe("a pull request with no Terraform and betterleaks enabled", () => {
  const change = () => pullRequest({ "app.env": "TOKEN=placeholder\n" });

  it("fails the gate on a secret added in any file", async () => {
    betterleaks(LEAK);
    expect(await review(change())).toEqual({ success: true });
    expect(output("findings-gate")).toBe("fail");
    expect(output("findings-new-count")).toBe("1");
    expect(written()).toContain("secret scan only");
    expect(written()).toContain("app.env:1");
  });

  it("passes when the scan finds nothing", async () => {
    betterleaks(report([]));
    await review(change());
    expect(output("findings-gate")).toBe("pass");
    expect(output("findings-new-count")).toBe("0");
  });

  it.each([
    ["betterleaks is missing", null],
    ["betterleaks fails", "exit 2"],
  ])("never passes when %s", async (_name, script) => {
    betterleaks(script);
    const result = await review(change(), { blockOnInconclusive: true });
    expect(output("findings-gate")).toBe("inconclusive");
    expect(result).toMatchObject({ success: false });
  });

  it("never passes when the scanned directory holds no Terraform to scan from", async () => {
    betterleaks(LEAK);
    await review(pullRequest({ "app.env": "TOKEN=placeholder\n" }, { "README.md": "x\n" }));
    expect(output("findings-gate")).toBe("inconclusive");
  });

  it("leaves a draft unscanned", async () => {
    betterleaks(LEAK);
    await review(change(), { draft: true });
    expect(output("findings-gate")).toBeUndefined();
  });

  it("skips as before when betterleaks is not enabled", async () => {
    betterleaks(LEAK);
    await review(change(), { tools: "" });
    expect(output("findings-gate")).toBe("pass");
    expect(written()).toContain("Not reviewed");
  });
});
