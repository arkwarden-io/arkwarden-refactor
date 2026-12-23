/**
 * Guard for the example workflows customers copy: the job that runs the agent
 * holds no cloud credentials, in any example.
 *
 * A job that assumes a cloud role leaves live session credentials in the
 * environment, and one with `id-token: write` lets anything that reaches the
 * engine mint an OIDC token for any audience. So an example that needs a cloud
 * role splits it out: a credentialed job plans and hands the agent job a
 * REDACTED plan (`arkwarden-refactor redact-plan`, or the `plan-bundle` file the
 * pull-request flow uses); the raw plan never leaves the credentialed job. The
 * Action fails a run whose agent job holds a cloud credential, so no example
 * is exempt.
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
  name?: string;
  environment?: unknown;
  env?: Record<string, string>;
  outputs?: Record<string, string>;
  needs?: string | string[];
  permissions?: Record<string, string> | string;
  steps?: Step[];
  if?: string;
}
interface Workflow {
  permissions?: Record<string, string> | string;
  jobs?: Record<string, Job>;
}

const files: string[] = [".github/workflows/arkwarden.yml"];
for (const dir of ["examples", join("examples", "workflows")]) {
  for (const f of readdirSync(join(repoRoot, dir))) {
    if (f.endsWith(".yml")) files.push(join(dir, f).replace(/\\/g, "/"));
  }
}

/** Examples whose agent job keeps the cloud role. None: the engine no longer plans inside the run. */
const SAME_JOB_BY_DESIGN = new Set<string>();

const CLOUD_LOGIN =
  /^(aws-actions\/configure-aws-credentials|azure\/login|google-github-actions\/auth)@/;
// the published Action, or this repository's own checkout (`uses: $/`)
const AGENT = /^(arkwarden-io\/arkwarden-refactor@|\$\/)/;

/** every variable the Action refuses in an agent job's environment (see cloudCredentialGuard.ts) */
const CLOUD_ENV =
  /^(AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|PROFILE|ROLE_ARN|WEB_IDENTITY_TOKEN_FILE|SHARED_CREDENTIALS_FILE)|ARM_(CLIENT_|OIDC_|USE_OIDC|ACCESS_KEY|SAS_TOKEN)|AZURE_(CLIENT_|FEDERATED)|GOOGLE_(CREDENTIALS|APPLICATION_CREDENTIALS|OAUTH_ACCESS_TOKEN)|GOOGLE_CLOUD_KEYFILE_JSON|GCLOUD_KEYFILE_JSON|CLOUDSDK_AUTH)/;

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

  it("never runs the agent in a job that logs in to a cloud", () => {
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

  it("empties the same-job exemption list", () => {
    expect([...SAME_JOB_BY_DESIGN]).toEqual([]);
  });

  it("puts no cloud credential variable in an agent job's environment", () => {
    for (const f of files) {
      const { wf } = load(f);
      for (const [name, job] of Object.entries(wf.jobs ?? {})) {
        if (!hasUse(job, AGENT)) continue;
        const envs = [job.env, ...(job.steps ?? []).map((st) => st.env)];
        for (const env of envs) {
          for (const key of Object.keys(env ?? {})) {
            expect(key, `${f} (job ${name}) sets ${key} in an agent job`).not.toMatch(CLOUD_ENV);
          }
        }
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

  describe("remediate-advanced.yml: agent, plan and verdict in separate jobs", () => {
    const { wf, text } = load("examples/remediate-advanced.yml");
    const jobs = wf.jobs ?? {};
    const planName = Object.keys(jobs).find((n) => hasUse(jobs[n] as Job, CLOUD_LOGIN)) as string;
    const plan = jobs[planName] as Job;
    const verdictName = Object.keys(jobs).find((n) =>
      (jobs[n]?.steps ?? []).some((st) => /plan-verdict/.test(st.run ?? "")),
    ) as string;
    const verdict = jobs[verdictName] as Job;
    const agentNames = Object.keys(jobs).filter((n) => hasUse(jobs[n] as Job, AGENT));

    it("has an agent job, an approved plan job and a verdict job, in that order", () => {
      expect(planName).toBeDefined();
      expect(verdictName).toBeDefined();
      expect(agentNames).not.toContain(planName);
      expect(agentNames).not.toContain(verdictName);
      const first = agentNames[0] as string;
      expect(String(jobs[first]?.outputs?.["pull-requests"])).toContain("pull-requests");
      expect(plan.needs).toContain(first);
      expect(verdict.needs).toContain(planName);
    });

    it("holds no workflow-wide permissions", () => {
      expect(wf.permissions).toEqual({});
    });

    it("gives the plan job an environment (required reviewers) and the id-token", () => {
      expect(plan.environment).toBeTruthy();
      expect(idToken(wf, plan)).toBe("write");
      expect(text).toContain("required reviewers");
    });

    it("plans the exact head commit from the pull-requests output, never a branch", () => {
      const checkout = (plan.steps ?? []).find((st) => /^actions\/checkout@/.test(st.uses ?? ""));
      const ref = String(checkout?.with?.ref);
      expect(ref).toContain("pull-requests");
      expect(ref).toContain("head_sha");
      expect(ref).not.toContain("head_ref");
    });

    it("fetches the pinned tarball, then preflights, before the role is assumed; bundles after", () => {
      const steps = plan.steps ?? [];
      const login = steps.findIndex((st) => CLOUD_LOGIN.test(st.uses ?? ""));
      const verify = steps.findIndex((st) => /sha512sum|openssl dgst -sha512/.test(st.run ?? ""));
      const preflight = steps.findIndex((st) => /plan-preflight/.test(st.run ?? ""));
      const bundle = steps.findIndex((st) => /plan-bundle/.test(st.run ?? ""));
      expect(verify, "no digest check").toBeGreaterThan(-1);
      expect(steps[verify]?.env?.ARKWARDEN_CLI_INTEGRITY).toMatch(/^sha512-/);
      expect(verify).toBeLessThan(login);
      expect(preflight).toBeGreaterThan(verify);
      expect(preflight, "preflight runs before the role is assumed").toBeLessThan(login);
      expect(bundle).toBeGreaterThan(login);
      for (const st of steps.slice(login)) {
        expect(st.run ?? "", "npm runs after the login").not.toMatch(/\bnpm\b|\bnpx\b/);
      }
      expect(steps[bundle]?.run).toContain("--trust-tree");
    });

    it("uploads only the bundle and reports its digest as a job output", () => {
      const steps = plan.steps ?? [];
      const upload = steps.find((st) => /^actions\/upload-artifact@/.test(st.uses ?? ""));
      expect(String(upload?.with?.path)).toMatch(/bundle\.json$/);
      expect(String(upload?.with?.path)).not.toMatch(/plan\.(raw|out)/);
      expect(plan.outputs?.["bundle-sha256"]).toContain("bundle-sha256");
    });

    it("runs no model in the plan job and no cloud role in the verdict job", () => {
      expect(hasUse(plan, AGENT)).toBe(false);
      expect(hasUse(verdict, AGENT)).toBe(false);
      expect(hasUse(verdict, CLOUD_LOGIN)).toBe(false);
    });

    it("gives the verdict job no id-token and only the writes it posts with", () => {
      expect(idToken(wf, verdict)).toBeUndefined();
      expect(verdict.permissions).toEqual({ "pull-requests": "write", statuses: "write" });
    });

    it("judges the bundle against the commit and the digest, and posts", () => {
      const run = (verdict.steps ?? []).map((st) => st.run ?? "").join("\n");
      for (const flag of ["--expect-sha ", "--expect-sha256 ", "--post", "--mark-ready"]) {
        expect(run).toContain(flag);
      }
      const step = (verdict.steps ?? []).find((st) => /plan-verdict/.test(st.run ?? ""));
      expect(String(step?.env?.BUNDLE_SHA256)).toContain("needs.plan.outputs.bundle-sha256");
    });

    it("keeps the opt-in repair run credential-free, with the bundle outside the workspace", () => {
      const repair = Object.values(jobs).find((j) => /RefreshRemediation/.test(JSON.stringify(j)));
      expect(repair).toBeDefined();
      expect(hasUse(repair as Job, CLOUD_LOGIN)).toBe(false);
      expect(idToken(wf, repair as Job)).toBeUndefined();
      const step = (repair as Job).steps?.find((st) => AGENT.test(st.uses ?? ""));
      expect(String(step?.env?.ARKWARDEN_PLAN_BUNDLE_PATH)).toContain("runner.temp");
      expect(String(step?.env?.ARKWARDEN_PLAN_BUNDLE_SHA256)).toContain("bundle-sha256");
      expect(String((repair as Job).if)).toContain("ARKWARDEN_REPAIR_FAILED_PLAN");
    });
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
      expect(steps[verify]?.env?.ARKWARDEN_CLI_INTEGRITY).toMatch(/^sha512-/);
      for (const step of steps.slice(login)) {
        expect(step.run ?? "", "npm runs in the credentialed job after the login").not.toMatch(
          /\bnpm\b|\bnpx\b/,
        );
      }
    });

    it("takes a plan that compares with the code, and reads only an output the Action sets", () => {
      const plan = (jobs[planName as string] as Job).steps?.find((s) =>
        /terraform plan/.test(s.run ?? ""),
      );
      expect(plan?.run).not.toContain("-refresh-only");
      const steps = (jobs[agentName as string] as Job).steps ?? [];
      const agent = steps.find((s) => AGENT.test(s.uses ?? "")) as Step;
      const schema = JSON.parse(String(agent.with?.output_schema));
      expect(schema.required).toContain("drift");
      const read = [...JSON.stringify(steps).matchAll(/steps\.drift\.outputs\.([\w-]+)/g)];
      expect(read.map((m) => m[1])).toEqual(["result"]);
    });

    it("hands the agent the redacted plan, not a workspace file", () => {
      const steps = (jobs[agentName as string] as Job).steps ?? [];
      expect(steps.some((s) => /^actions\/download-artifact@/.test(s.uses ?? ""))).toBe(true);
      const agent = steps.find((s) => AGENT.test(s.uses ?? "")) as Step;
      expect(String(agent.env?.ARKWARDEN_PLAN_JSON_PATH)).toContain("redacted-plan");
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
      expect(names.filter((n) => n === "ArkWarden review")).toHaveLength(1);
      expect((gate as Job & { name?: string }).name).toBe("ArkWarden review");
    });
  });
});
