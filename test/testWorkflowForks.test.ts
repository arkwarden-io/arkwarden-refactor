import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// A pull request from a fork runs the same gate as any other (the @arkwarden packages
// install from public npm), so this pins what keeps a fork run away from secrets and what
// keeps the full gate on it.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("test.yml pull request wiring", () => {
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

  it("runs the whole gate on a fork run, not a reduced subset", () => {
    const gate = [
      "pnpm audit --audit-level high",
      "pnpm typecheck",
      "pnpm lint:ci",
      "pnpm check:docs",
      "pnpm knip",
      "pnpm check:unused-exports",
      "pnpm test:coverage",
      "pnpm build",
      "pnpm notices -- --check",
    ];
    for (const command of gate) {
      const matching = steps.filter((step) => step.run === command);
      expect(matching, command).toHaveLength(1);
      expect(matching[0]!.if, command).toBeUndefined();
    }
  });

  it("installs from the frozen lockfile, without lifecycle scripts for a fork", () => {
    const trusted = steps.find((step) => step.run === "pnpm install --frozen-lockfile");
    expect(trusted?.if).toBe(trustedOnly);
    const fork = steps.find((step) => step.if === forkOnly && /pnpm install/.test(step.run ?? ""));
    expect(fork?.run).toBe("pnpm install --frozen-lockfile --ignore-scripts");
    expect(fork?.env ?? {}).toEqual({});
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
});
