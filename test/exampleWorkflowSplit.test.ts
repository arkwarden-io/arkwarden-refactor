/**
 * Guard for the example workflows customers copy: the job that runs the agent
 * must not also hold cloud credentials.
 *
 * A job that assumes a cloud role leaves live session credentials in the
 * environment, and one with `id-token: write` lets anything that reaches the
 * engine mint an OIDC token for any audience. So an example that needs a cloud
 * role splits it out: a credentialed job plans and hands the agent job a
 * REDACTED plan (`infraweaver redact-plan`); the raw plan never leaves the
 * credentialed job. The one example that cannot split (the plan gate plans each
 * fix inside the run) says so in its header.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job {
  needs?: string | string[];
  permissions?: Record<string, string> | string;
  steps?: Step[];
  if?: string;
}
interface Workflow {
  permissions?: Record<string, string> | string;
  jobs?: Record<string, Job>;
}

const files: string[] = [];
for (const dir of ["examples", join("examples", "workflows")]) {
  for (const f of readdirSync(join(repoRoot, dir))) {
    if (f.endsWith(".yml")) files.push(join(dir, f).replace(/\\/g, "/"));
  }
}

/** Examples whose agent job keeps the cloud role, because the engine plans inside the run. */
const SAME_JOB_BY_DESIGN = new Set(["examples/remediate-advanced.yml"]);

const CLOUD_LOGIN =
  /^(aws-actions\/configure-aws-credentials|azure\/login|google-github-actions\/auth)@/;
const AGENT = /^infraweaver-io\/infraweaver-action@/;

function load(file: string): { text: string; wf: Workflow } {
  const text = readFileSync(join(repoRoot, file), "utf8");
  return { text, wf: parse(text) as Workflow };
}

const hasUse = (job: Job, re: RegExp) => (job.steps ?? []).some((s) => re.test(s.uses ?? ""));

/** the effective `id-token` permission: the job's own block replaces the workflow's */
function idToken(wf: Workflow, job: Job): string | undefined {
  const block = job.permissions ?? wf.permissions;
  return typeof block === "object" ? block["id-token"] : undefined;
}

describe("example workflows keep cloud credentials out of the agent's job", () => {
  it("finds the examples (guards the parser itself)", () => {
    expect(files.length).toBeGreaterThan(25);
  });

  it("never runs the agent in a job that logs in to a cloud, unless the header says why", () => {
    for (const f of files) {
      const { text, wf } = load(f);
      for (const [name, job] of Object.entries(wf.jobs ?? {})) {
        if (!hasUse(job, AGENT) || !hasUse(job, CLOUD_LOGIN)) continue;
        expect(
          SAME_JOB_BY_DESIGN.has(f),
          `${f} (job ${name}) logs in to a cloud in the agent's job`,
        ).toBe(true);
        expect(text, `${f} does not document the residual risk`).toContain("RESIDUAL RISK");
      }
    }
  });

  it("never gives an agent job `id-token: write` together with a cloud login in the workflow", () => {
    for (const f of files) {
      if (SAME_JOB_BY_DESIGN.has(f)) continue;
      const { wf } = load(f);
      const jobs = Object.entries(wf.jobs ?? {});
      const loginJobs = jobs.filter(([, j]) => hasUse(j, CLOUD_LOGIN));
      for (const [name, job] of jobs) {
        if (!hasUse(job, AGENT) || loginJobs.length === 0) continue;
        expect(idToken(wf, job), `${f} (job ${name}) runs the agent with id-token`).not.toBe(
          "write",
        );
      }
    }
  });

  describe("drift-detect.yml", () => {
    const { wf } = load("examples/drift-detect.yml");
    const jobs = wf.jobs ?? {};
    const planName = Object.keys(jobs).find((n) => hasUse(jobs[n] as Job, CLOUD_LOGIN));
    const agentName = Object.keys(jobs).find((n) => hasUse(jobs[n] as Job, AGENT));

    it("splits the credentials from the agent", () => {
      expect(planName).toBeDefined();
      expect(agentName).toBeDefined();
      expect(planName).not.toBe(agentName);
      expect(jobs[agentName as string]?.needs).toContain(planName as string);
    });

    it("gives the agent job no id-token and no cloud login", () => {
      const agent = jobs[agentName as string] as Job;
      expect(idToken(wf, agent)).toBeUndefined();
      expect(hasUse(agent, CLOUD_LOGIN)).toBe(false);
    });

    it("keeps the id-token in the credentialed job only", () => {
      expect(idToken(wf, jobs[planName as string] as Job)).toBe("write");
    });

    it("redacts before it uploads, and uploads only the redacted file", () => {
      const steps = (jobs[planName as string] as Job).steps ?? [];
      const redact = steps.findIndex((s) => /cli\.mjs"? redact-plan/.test(s.run ?? ""));
      const upload = steps.findIndex((s) => /^actions\/upload-artifact@/.test(s.uses ?? ""));
      expect(redact, "no redact-plan step").toBeGreaterThan(-1);
      expect(upload, "no upload step").toBeGreaterThan(redact);
      const uploaded = String(steps[upload]?.with?.path);
      expect(uploaded).toContain("redacted");
      expect(uploaded).not.toMatch(/plan\.(raw|out)/);
      // the raw plan is written outside the workspace and never named by the upload
      const plan = steps.find((s) => /terraform show -json/.test(s.run ?? ""));
      expect(plan?.run).toContain("RUNNER_TEMP");
    });

    it("runs only a redactor whose digest was checked, and never runs npm next to the role", () => {
      const steps = (jobs[planName as string] as Job).steps ?? [];
      const login = steps.findIndex((s) => CLOUD_LOGIN.test(s.uses ?? ""));
      const verify = steps.findIndex((s) => /sha512sum|openssl dgst -sha512/.test(s.run ?? ""));
      expect(verify, "no digest check").toBeGreaterThan(-1);
      expect(verify, "the digest is checked only after the role is assumed").toBeLessThan(login);
      expect(steps[verify]?.env?.INFRAWEAVER_CLI_INTEGRITY).toMatch(/^sha512-/);
      for (const step of steps.slice(login)) {
        expect(step.run ?? "", "npm runs in the credentialed job after the login").not.toMatch(
          /\bnpm\b|\bnpx\b/,
        );
      }
    });

    it("hands the agent the redacted plan, not a workspace file", () => {
      const steps = (jobs[agentName as string] as Job).steps ?? [];
      expect(steps.some((s) => /^actions\/download-artifact@/.test(s.uses ?? ""))).toBe(true);
      const agent = steps.find((s) => AGENT.test(s.uses ?? "")) as Step;
      expect(String(agent.env?.INFRAWEAVER_PLAN_JSON_PATH)).toContain("redacted-plan");
    });
  });

  describe.each(["examples/refactor.yml", "examples/ingest-cspm.yml"])("%s", (file) => {
    const { wf } = load(file);
    const jobs = wf.jobs ?? {};
    const identity = jobs.identity as Job;
    const agentName = Object.keys(jobs).find((n) => n !== "identity") as string;
    const agent = jobs[agentName] as Job;

    it("gives the job that redeems the claim id-token: write, in its own block, to prove the run", () => {
      // Cloud refuses a claim without the redeeming job's own OIDC token: the claim id is in the log.
      expect(
        typeof agent.permissions === "object" ? agent.permissions["id-token"] : undefined,
      ).toBe("write");
      expect(idToken(wf, identity)).toBe("write");
    });

    it("holds no workflow-wide permissions, so nothing but the jobs' own blocks grants anything", () => {
      expect(wf.permissions).toEqual({});
    });

    it("hands the model job a one-time claim from the identity job", () => {
      expect(agent.needs).toContain("identity");
      const step = (agent.steps ?? []).find((s) => AGENT.test(s.uses ?? ""));
      expect(String(step?.with?.api_token)).toMatch(
        /^claim:\$\{\{ needs\.identity\.outputs\.claim \}\}/,
      );
    });
  });

  describe("terraform-code-review-cloud.yml", () => {
    const { wf } = load("examples/terraform-code-review-cloud.yml");
    const jobs = wf.jobs ?? {};
    const gate = jobs.gate as Job;

    it("has a final check that runs whatever happened and needs both jobs", () => {
      expect(gate.if).toBe("always()");
      expect(gate.needs).toEqual(["identity", "review"]);
    });

    it("fails the check unless the identity and the review both succeeded", () => {
      const run = (gate.steps ?? []).map((s) => s.run ?? "").join("\n");
      expect(run).toContain('"$IDENTITY" != "success"');
      expect(run).toContain('"$REVIEW" != "success"');
      expect(run).toContain("exit 1");
    });

    it("is the only job named like the required check", () => {
      const names = Object.values(jobs).map((j) => (j as Job & { name?: string }).name);
      expect(names.filter((n) => n === "Infraweaver review")).toHaveLength(1);
      expect((gate as Job & { name?: string }).name).toBe("Infraweaver review");
    });
  });
});
