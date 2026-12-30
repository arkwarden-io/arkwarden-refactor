import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// A pull request from a fork runs the same gate as any other (the @arkwarden packages
// install from public npm), so this pins what keeps a fork run away from secrets and what
// keeps the full gate on it.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

type Job = {
  env: Record<string, string>;
  needs?: string;
  if?: string;
  steps: Array<Record<string, any>>;
};

describe("test.yml pull request wiring", () => {
  const text = readFileSync(join(root, ".github", "workflows", "test.yml"), "utf8");
  const workflow = parse(text) as {
    on: Record<string, unknown>;
    jobs: Record<"contracts" | "test", Job>;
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
    const contracts = workflow.jobs.contracts;
    const sibling = contracts.steps;
    const token = sibling.find((step) => step.id === "siblings");
    expect(token?.uses).toContain("actions/create-github-app-token@");
    expect(token?.with.repositories).toBe("arkwarden-cloud");
    expect(token?.with["permission-contents"]).toBe("read");
    const checkout = sibling.find((step) => step.with?.path === "arkwarden-cloud");
    expect(checkout?.with["persist-credentials"]).toBe(false);
    // every step of the job is trusted-only, so a fork run does nothing there
    for (const step of sibling)
      expect(trustedOnlyStep(step), String(step.name ?? step.uses)).toBe(true);
    const run = sibling.find((step) => String(step.run).includes("docker run"));
    expect(run?.run).toContain("-e CROSS_REPO_REQUIRED=1");
    expect(run?.if).toContain("steps.siblings.outcome == 'success'");
    // a run without the App key (a Dependabot run has no Actions secrets) skips the token step
    // instead of failing it, and so never requires the sibling
    expect(contracts.env.HAS_CROSS_REPO_KEY).toContain("secrets.CROSS_REPO_APP_KEY != ''");
    expect(token?.if).toContain("env.HAS_CROSS_REPO_KEY == 'true'");
  });

  it("fails the required test job when the contract tests fail", () => {
    expect(workflow.jobs.test.needs).toBe("contracts");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow expression, not a template
    expect(workflow.jobs.test.if).toBe("${{ !cancelled() }}");
    expect(steps[0]?.if).toBe("needs.contracts.result != 'success'");
    expect(steps[0]?.run).toBe("exit 1");
  });
});
