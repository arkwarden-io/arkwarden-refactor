// REF-64 and PRC-37, with the whole Action run against local stand-ins: what a run connected to
// ArkWarden Cloud reports is the pull request it opened, and what a Free organisation with a private
// repository and no model key is shown. Opt in with ARKWARDEN_ACTION_E2E=1.
import { afterEach, describe, expect, it } from "vitest";
import {
  ACTION_E2E,
  AWS_PROVIDER,
  byokRun,
  fixGroup,
  OFFICE_SSH,
  OPEN_SSH,
  remediation,
  scanTree,
} from "../harness/actionScript.ts";
import {
  OWNER,
  REPO,
  type Recorded,
  runAction,
  type StandIns,
  startStandIns,
} from "../harness/actionStandIns.ts";

const TREE = { "versions.tf": AWS_PROVIDER, "sg.tf": OPEN_SSH };
const OIDC = "eyJhbGciOiJub25lIn0.eyJydW5faWQiOiI0MjQyIn0.standin";

let s: StandIns;
afterEach(async () => {
  await s?.close();
});

const cloud = (plan: "none" | "payg") => (r: Recorded) => {
  if (r.path === "/oidc") return { status: 200, body: { value: OIDC } };
  if (r.path.endsWith("/run-context")) {
    return { status: 200, body: { settings: null, apiToken: "akw_runtoken", plan } };
  }
  return undefined;
};

/** what a job with `id-token: write` holds, answered by the stand-in */
const oidcEnv = () => ({
  ACTIONS_ID_TOKEN_REQUEST_URL: `${s.url}/cloud/oidc?api-version=1`,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
});

describe.skipIf(!ACTION_E2E)("the Action, connected to Cloud", () => {
  it("REF-64: reports the mode, the run, the concerns and the pull request it opened", {
    timeout: 600_000,
  }, async () => {
    const group = (await scanTree(TREE)).find((g) => g.file === "sg.tf")!;
    s = await startStandIns(TREE, {
      cloud: cloud("payg"),
      steps: remediation(
        ...fixGroup(
          () => s,
          () => group,
          { "sg.tf": OFFICE_SSH },
          "fix: ssh",
        ),
      ),
    });
    const run = await byokRun(s, {}, { env: oidcEnv() });

    expect(run.code, run.log).toBe(0);
    expect(s.pulls).toHaveLength(1);
    const pr = s.pulls[0]!;
    const marker = /<!-- arkwarden:concerns=([0-9a-f,]+) -->/.exec(String(pr.body))![1]!.split(",");
    expect(marker).toEqual(group.concern_ids);

    const reports = s.requests.filter((r) => r.path === `/api/repo/${OWNER}/${REPO}/report`);
    expect(reports, run.log).toHaveLength(1);
    const report = JSON.parse(reports[0]!.body) as {
      prs_open: number;
      findings: { concern_id: string }[];
      run: { mode: string; external_run_id: string; pr_number?: number; status: string };
    };
    expect(report.run).toMatchObject({
      mode: "remediate",
      external_run_id: "4242",
      status: "success",
    });
    // a dispatched run belongs to no pull request; the one it opened is named by node id below
    expect(report.run.pr_number).toBeUndefined();
    expect(report.prs_open).toBe(1);
    expect(report.findings.map((f) => f.concern_id)).toEqual(expect.arrayContaining(marker));
    // the Cloud takes the verified run from the credential, not from the body: the job's OIDC token
    // is traded for the run token at run-context, and the report is made with that token
    const context = s.requests.find((r) => r.path.endsWith("/run-context"))!;
    expect(context.headers["x-github-oidc-token"]).toBe(OIDC);
    expect(reports[0]!.headers.authorization).toBe("Bearer akw_runtoken");

    const patches = s.requests.filter((r) => r.method === "PATCH" && r.service === "cloud");
    expect(new Set(patches.map((r) => r.path))).toEqual(new Set(["/api/workflow-run/4242"]));
    const fields = patches.map((r) => JSON.parse(r.body) as Record<string, unknown>);
    expect(fields.flatMap((f) => (f.prNodeId ? [f.prNodeId] : []))).toEqual([pr.node_id]);
    expect(fields.some((f) => Number(f.outputTokens) > 0)).toBe(true);
  });

  it("PRC-37: a Free organisation's private repository with no key is told the setting to flip", {
    timeout: 600_000,
  }, async () => {
    s = await startStandIns(TREE, { private: true, cloud: cloud("none") });
    const run = await runAction(s, {
      inputs: { mode: "Remediate", shell: "disabled" },
      event: {
        repository: { full_name: `${OWNER}/${REPO}`, private: true, visibility: "private" },
        sender: { login: "dev" },
        inputs: {},
      },
      env: { API_URL: `${s.url}/cloud`, ...oidcEnv() },
    });

    expect(run.code, run.log).not.toBe(0);
    expect(s.requests.some((r) => r.path.endsWith("/run-context"))).toBe(true);
    expect(run.summary).toContain("The free hosted model is not used here");
    expect(run.summary).toContain("set `allow_free_model: true` on the step");
    expect(s.modelRequests).toEqual([]);
    expect(s.pulls).toEqual([]);
    expect([...s.remoteBranches().keys()]).toEqual(["main"]);
  });
});
