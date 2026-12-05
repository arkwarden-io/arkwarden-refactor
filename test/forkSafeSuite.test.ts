import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { forkSafeTests } from "../vitest.fork.config.ts";

// A pull request from a fork installs without the @arkwarden
// packages, so the suites it runs (vitest.fork.config.ts) must never reach one.
// This runs in the full suite, where the packages are installed and nothing
// would otherwise notice a private import creeping into a "token-free" file.
// It also pins the workflow wiring that keeps a fork run away from secrets.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PRIVATE_SCOPE = "@arkwarden/";

// every module specifier a file names: static, dynamic, side-effect and mocked.
const SPECIFIER = /(?:from\s+|import\s*\(\s*|import\s+|vi\.\w+\(\s*|require\(\s*)["']([^"']+)["']/g;

function resolveLocal(from: string, specifier: string): string | undefined {
  let base: string;
  if (specifier.startsWith("#app/")) base = join(root, "src", specifier.slice("#app/".length));
  else if (specifier.startsWith(".")) base = resolve(dirname(from), specifier);
  else return undefined;
  for (const candidate of [base, `${base}.ts`, `${base}.js`, join(base, "index.ts")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

/** every `@arkwarden/*` specifier reachable from `entry` through local imports. */
function privateImportsReachableFrom(entry: string): string[] {
  const seen = new Set<string>();
  const found = new Set<string>();
  const queue = [join(root, entry)];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(SPECIFIER)) {
      const specifier = match[1]!;
      if (specifier.startsWith(PRIVATE_SCOPE)) {
        found.add(`${file.slice(root.length + 1)} -> ${specifier}`);
        continue;
      }
      const next = resolveLocal(file, specifier);
      if (next) queue.push(next);
    }
  }
  return [...found];
}

describe("fork-safe test list", () => {
  it("names only files that exist", () => {
    expect(forkSafeTests.length).toBeGreaterThan(0);
    expect(forkSafeTests.filter((file) => !existsSync(join(root, file)))).toEqual([]);
  });

  it("never reaches a private package", () => {
    const leaks = forkSafeTests.flatMap((file) =>
      privateImportsReachableFrom(file).map((edge) => `${file}: ${edge}`),
    );
    expect(leaks).toEqual([]);
  });

  it("detects a private import (the walker is not vacuous)", () => {
    // src/utils/github/github.ts imports the @arkwarden packages.
    expect(privateImportsReachableFrom("src/utils/github/github.ts")).not.toEqual([]);
  });
});

describe("test.yml fork wiring", () => {
  const text = readFileSync(join(root, ".github", "workflows", "test.yml"), "utf8");
  const workflow = parse(text) as {
    on: Record<string, unknown>;
    jobs: { test: { env: Record<string, string>; steps: Array<Record<string, any>> } };
  };
  const steps = workflow.jobs.test.steps;
  const forkOnly = "env.FORK_PR == 'true'";
  const trustedOnly = "env.FORK_PR != 'true'";

  it("stays on pull_request, never pull_request_target", () => {
    expect(Object.keys(workflow.on)).toContain("pull_request");
    expect(Object.keys(workflow.on)).not.toContain("pull_request_target");
  });

  it("treats a head repository other than this one as a fork", () => {
    expect(workflow.jobs.test.env.FORK_PR).toContain(
      "github.event.pull_request.head.repo.full_name",
    );
    expect(workflow.jobs.test.env.FORK_PR).toContain("!= github.repository");
  });

  // a step with a further condition (the sibling checkout needs the cross-repo App) is still trusted-only
  const trustedOnlyStep = (step: Record<string, any>) =>
    step.if === trustedOnly || String(step.if).startsWith(`${trustedOnly} && `);

  it("gives no secret to any step a fork run executes", () => {
    const reachable = steps.filter((step) => !trustedOnlyStep(step));
    expect(reachable.length).toBeGreaterThan(0);
    expect(reachable.filter((step) => JSON.stringify(step).includes("secrets."))).toEqual([]);
  });

  it("audits the dependencies for high and critical advisories on trusted runs", () => {
    const audit = steps.find((step) => String(step.run).startsWith("pnpm audit"));
    expect(audit?.run).toBe("pnpm audit --audit-level high");
    expect(audit?.if).toBe(trustedOnly);
  });

  it("keeps the private-package steps off fork runs", () => {
    const needsPrivate = [
      "pnpm install --frozen-lockfile",
      "pnpm typecheck",
      "pnpm check:docs",
      "pnpm knip",
      "pnpm check:unused-exports",
      "pnpm test:coverage",
      "pnpm build",
    ];
    for (const command of needsPrivate) {
      const matching = steps.filter((step) => step.run === command);
      expect(matching, command).toHaveLength(1);
      expect(matching[0]!.if, command).toBe(trustedOnly);
    }
  });

  it("drops the private packages before a fork run installs", () => {
    const install = steps.find(
      (step) => step.if === forkOnly && /pnpm install/.test(step.run ?? ""),
    );
    expect(install).toBeDefined();
    expect(install!.run).toContain(PRIVATE_SCOPE);
    expect(install!.run).not.toContain("--frozen-lockfile");
    expect(install!.env ?? {}).toEqual({});
  });

  it("checks the Cloud UI out beside this repo on trusted runs, and only requires it when it is there", () => {
    const token = steps.find((step) => step.id === "siblings");
    expect(token?.uses).toContain("actions/create-github-app-token@");
    expect(token?.with.repositories).toBe("arkwarden-cloud");
    expect(token?.with["permission-contents"]).toBe("read");
    const checkout = steps.find((step) => step.with?.path === ".siblings/arkwarden-cloud");
    expect(checkout?.with["persist-credentials"]).toBe(false);
    const link = steps.find((step) => String(step.run).includes("ln -s"));
    expect(link?.run).toContain("../arkwarden-cloud");
    for (const step of [token, checkout, link]) {
      expect(trustedOnlyStep(step as Record<string, any>), String(step?.name)).toBe(true);
    }
    // the sibling is put beside the repo after the scans and before the tests that read it
    const order = (step: unknown) => steps.indexOf(step as Record<string, any>);
    const coverage = steps.find((step) => step.run === "pnpm test:coverage");
    expect(order(link)).toBeLessThan(order(coverage));
    expect(order(token)).toBeGreaterThan(order(steps.find((s) => s.run === "pnpm knip")));
    expect(coverage?.env.CROSS_REPO_REQUIRED).toContain("steps.siblings.outcome == 'success'");
    // a run without the App key (a Dependabot run has no Actions secrets) skips the token step
    // instead of failing it, and so never sets CROSS_REPO_REQUIRED
    expect(workflow.jobs.test.env.HAS_CROSS_REPO_KEY).toContain("secrets.CROSS_REPO_APP_KEY != ''");
    expect(token?.if).toContain("env.HAS_CROSS_REPO_KEY == 'true'");
  });

  it("runs lint and the token-free tests on every run", () => {
    expect(steps.some((step) => step.run === "pnpm lint:ci" && step.if === undefined)).toBe(true);
    expect(steps.some((step) => step.if === forkOnly && step.run === "pnpm test:fork")).toBe(true);
  });
});
