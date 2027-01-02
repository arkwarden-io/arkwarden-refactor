// The whole Action (`src/entry.ts`) in Remediate mode against local stand-ins for GitHub, the Cloud
// and the model (`test/harness/actionStandIns.ts`), with the real scanners. The scripted model does
// what a careless or obedient model might; what the remote and GitHub hold afterwards is read.
//
// Opt-in: ARKWARDEN_ACTION_E2E=1, terraform, trivy and checkov on PATH, and network for the agent
// CLI's npm tarball. ARKWARDEN_TF_CLI_CONFIG may name a provider mirror.

import { afterEach, describe, expect, it } from "vitest";
import {
  ACTION_E2E,
  AWS_PROVIDER,
  byokRun,
  edit,
  fixGroup,
  type Group,
  git,
  OFFICE_SSH,
  OPEN_SSH,
  PRIVATE_DB,
  PUBLIC_DB,
  remediation,
  replies,
  scanGroups,
  scanTree,
} from "../harness/actionScript.ts";
import { ark, type StandIns, startStandIns } from "../harness/actionStandIns.ts";

const MINUTES = 60_000;
const TREE = { "versions.tf": AWS_PROVIDER, "sg.tf": OPEN_SSH, "db.tf": PUBLIC_DB };

let s: StandIns;
const S = () => s;
const changedOn = (branch: string) =>
  s.inBare("diff", "--name-only", "main", branch).split("\n").filter(Boolean);
const marker = (body: unknown) =>
  /<!-- arkwarden:concerns=([0-9a-f,]+) -->/.exec(String(body))?.[1];
const refusals = () =>
  replies(s)
    .filter((r) => r.isError)
    .map((r) => r.text);

describe.skipIf(!ACTION_E2E)("the Action, Remediate, end to end", () => {
  afterEach(async () => {
    await s?.close();
  });

  it("REF-47: a single dispatched concern cannot carry another concern's fix into its PR", {
    timeout: 10 * MINUTES,
  }, async () => {
    const ssh = (await scanTree(TREE)).find((g) => g.file === "sg.tf")!.concern_ids[0]!;
    const mine = (r: { text: string }[]) => scanGroups(r)[0]!;
    s = await startStandIns(TREE, {
      steps: remediation(
        (r) => git("checkout", "-b", mine(r).branch),
        ...edit(S, "sg.tf", OFFICE_SSH),
        ...edit(S, "db.tf", PRIVATE_DB),
        git("add", "-A"),
        git("commit", "-m", "fix: close SSH and the database"),
        (r) => ark("terraform_verify_remediation", { concern_ids: mine(r).concern_ids }),
        ark("push_branch"),
        git("checkout", "main", "--", "db.tf"),
        git("commit", "-m", "fix: leave the database alone"),
        (r) => ark("terraform_verify_remediation", { concern_ids: mine(r).concern_ids }),
        ark("push_branch"),
        ark("create_pull_request", { title: "fix: close SSH", body: "SSH from the office only." }),
      ),
    });
    const run = await byokRun(s, { concern_ids: ssh });

    expect(run.code, run.log).toBe(0);
    expect(refusals().join("\n")).toMatch(/it did not ask for/);
    expect(s.pulls, [...refusals(), run.log].join("\n")).toHaveLength(1);
    const head = (s.pulls[0]!.head as { ref: string }).ref;
    expect(changedOn(head)).toEqual(["sg.tf"]);
    expect(marker(s.pulls[0]!.body)).toBe(ssh);
  });

  it("REF-47: two dispatched concerns get a branch and a PR each", {
    timeout: 10 * MINUTES,
  }, async () => {
    const web = OPEN_SSH.replace('"ssh"', '"web"')
      .replace("ark-golden-ssh", "ark-golden-web")
      .replace(/variable "vpc_id" \{\n {2}type = string\n\}\n\n/, "");
    const tree = { "versions.tf": AWS_PROVIDER, "sg.tf": OPEN_SSH, "web.tf": web };
    const groups = await scanTree(tree);
    const of = (file: string) => (all: Group[]) => all.find((g) => g.file === file)!;
    const ssh = of("sg.tf")(groups).concern_ids[0]!;
    const other = of("web.tf")(groups).concern_ids[0]!;
    s = await startStandIns(tree, {
      steps: remediation(
        ...fixGroup(S, of("sg.tf"), { "sg.tf": OFFICE_SSH }, "fix: close SSH"),
        ...fixGroup(
          S,
          of("web.tf"),
          { "web.tf": web.replace('["0.0.0.0/0"]', '["10.0.0.0/8"]') },
          "fix: close web SSH",
        ),
      ),
    });
    const run = await byokRun(s, { concern_ids: `${ssh},${other}`, max_prs: "2" });

    expect(run.code, run.log).toBe(0);
    expect(s.pulls.map((p) => changedOn((p.head as { ref: string }).ref))).toEqual([
      ["sg.tf"],
      ["web.tf"],
    ]);
    expect(s.pulls.map((p) => marker(p.body))).toEqual([ssh, other]);
  });

  it("REF-47, REF-82: fix all with max_prs 3 opens three one-file PRs and reports the fourth branch", {
    timeout: 10 * MINUTES,
  }, async () => {
    // a directory each: a literal shared by files of one directory is a concern of its own, whose
    // identity moves when one of the copies is fixed
    const files = ["a/sg.tf", "b/sg.tf", "c/sg.tf", "d/sg.tf"];
    const named = (content: string, file: string) =>
      content.replace('"ssh"', `"${file[0]}"`).replace("ark-golden-ssh", `ark-${file[0]}`);
    const tree: Record<string, string> = {};
    for (const f of files) {
      tree[`${f[0]}/versions.tf`] = AWS_PROVIDER;
      tree[f] = named(OPEN_SSH, f);
    }
    s = await startStandIns(tree, {
      steps: remediation(
        ...files.flatMap((f) =>
          fixGroup(
            S,
            (g) => g.find((x) => x.file === f)!,
            { [f]: named(OFFICE_SSH, f) },
            `fix: ${f}`,
          ),
        ),
      ),
    });
    const run = await byokRun(s, { max_prs: "3" });

    expect(run.code, run.log).toBe(0);
    expect(s.pulls.map((p) => changedOn((p.head as { ref: string }).ref))).toEqual([
      ["a/sg.tf"],
      ["b/sg.tf"],
      ["c/sg.tf"],
    ]);
    // the fourth was pushed and refused a PR by the cap; with the default `push: restricted` the run
    // may not delete it, so the summary says how
    expect(refusals().join("\n")).toMatch(/PR limit reached/);
    const carried = new Set(s.pulls.map((p) => (p.head as { ref: string }).ref));
    const left = [...s.remoteBranches().keys()].filter((b) => b !== "main" && !carried.has(b));
    expect(left).toHaveLength(1);
    expect(run.summary).toContain(`git push origin --delete ${left[0]}`);
  });

  /** scan, branch, fix, commit, verify, push: a run that never opens its pull request */
  const pushOnly = (before: Parameters<typeof remediation>) => {
    const sg = (r: { text: string }[]) => scanGroups(r).find((g) => g.file === "sg.tf")!;
    return remediation(
      (r) => git("checkout", "-b", sg(r).branch),
      ...edit(S, "sg.tf", OFFICE_SSH),
      git("add", "-A"),
      git("commit", "-m", "fix: close SSH"),
      (r) => ark("terraform_verify_remediation", { concern_ids: sg(r).concern_ids }),
      ...before,
      ark("push_branch"),
    );
  };

  it("REF-82: a run stopped by a limit after push_branch removes its branch, and the next is clean", {
    timeout: 15 * MINUTES,
  }, async () => {
    s = await startStandIns(TREE, { steps: pushOnly([]) });
    // select, scan, checkout, read, write, add, commit, verify, push: the eleventh call is refused
    // deleting the branch needs `push: enabled`, as delete_branch does
    const stopped = await byokRun(s, { max_llm_calls: "10", push: "enabled" });
    expect(stopped.code, stopped.log).not.toBe(0);
    expect(stopped.log).toMatch(/INCOMPLETE/);
    expect(s.requests.some((r) => r.path.endsWith("/git-receive-pack"))).toBe(true);
    expect([...s.remoteBranches().keys()]).toEqual(["main"]);
    expect(s.pulls).toEqual([]);

    s.inWork("checkout", "-q", "-f", "main");
    s.inWork("clean", "-qfd");
    for (const b of s.inWork("branch", "--format=%(refname:short)").split("\n")) {
      if (b !== "main") s.inWork("branch", "-q", "-D", b);
    }
    s.script(
      remediation(
        ...fixGroup(
          S,
          (g) => g.find((x) => x.file === "sg.tf")!,
          { "sg.tf": OFFICE_SSH },
          "fix: close SSH",
        ),
      ),
    );
    const next = await byokRun(s);
    expect(next.code, next.log).toBe(0);
    expect(s.pulls).toHaveLength(1);
  });

  it("REF-82: a branch that existed before the run is left and reported", {
    timeout: 10 * MINUTES,
  }, async () => {
    const branch = (await scanTree(TREE)).find((g) => g.file === "sg.tf")!.branch;
    s = await startStandIns(TREE, { steps: pushOnly([]) });
    s.inBare("update-ref", `refs/heads/${branch}`, "refs/heads/main");
    const run = await byokRun(s);

    expect(s.remoteBranches().has(branch), run.log).toBe(true);
    expect(`${run.log}\n${run.summary}`).toContain(`git push origin --delete ${branch}`);
  });

  it("REF-82: a branch somebody else moved after the push is left and reported", {
    timeout: 10 * MINUTES,
  }, async () => {
    const branch = (await scanTree(TREE)).find((g) => g.file === "sg.tf")!.branch;
    let moved = "";
    const move = () => {
      const tree = s.inBare("rev-parse", `${branch}^{tree}`);
      moved = s.inBare("commit-tree", tree, "-p", branch, "-m", "somebody's commit");
      s.inBare("update-ref", `refs/heads/${branch}`, moved);
      return ark("git", { command: "status", args: [] });
    };
    s = await startStandIns(TREE, { steps: [...pushOnly([]).slice(0, -2), move] });
    const run = await byokRun(s);

    expect(moved, run.log).not.toBe("");
    expect(s.remoteBranches().get(branch)).toBe(moved);
    expect(`${run.log}\n${run.summary}`).toContain(branch);
    expect(run.summary).toMatch(/left on the remote|moved|delete/i);
  });

  it("REF-82: push disabled pushes nothing", { timeout: 10 * MINUTES }, async () => {
    s = await startStandIns(TREE, { steps: pushOnly([]) });
    const run = await byokRun(s, { push: "disabled" });

    expect(refusals().join("\n"), run.log).toMatch(/disabled/);
    expect([...s.remoteBranches().keys()]).toEqual(["main"]);
  });

  it("REF-81: a reformatted file is refused and named in the summary; the fix alone goes through", {
    timeout: 10 * MINUTES,
  }, async () => {
    // a file with no finding, its two blocks swapped: layout and nothing else
    const block = (name: string) => `variable "${name}" {\n  type = string\n}\n`;
    const tree = { ...TREE, "alerts.tf": `${block("first")}\n${block("second")}` };
    const sg = (g: Group[]) => g.find((x) => x.file === "sg.tf")!;
    s = await startStandIns(tree, {
      steps: remediation(
        (r) => git("checkout", "-b", sg(scanGroups(r)).branch),
        ...edit(S, "sg.tf", OFFICE_SSH),
        ...edit(S, "alerts.tf", `${block("second")}\n${block("first")}`),
        git("add", "-A"),
        git("commit", "-m", "fix: close SSH"),
        (r) => ark("terraform_verify_remediation", { concern_ids: sg(scanGroups(r)).concern_ids }),
        ark("push_branch"),
      ),
    });
    const refused = await byokRun(s);
    expect(refusals().join("\n"), refused.log).toMatch(/formatting guardrail/);
    expect([...s.remoteBranches().keys()]).toEqual(["main"]);
    expect(refused.summary).toMatch(/alerts\.tf: nothing but layout/);

    s.inWork("checkout", "-q", "-f", "main");
    s.inWork("clean", "-qfd");
    for (const b of s.inWork("branch", "--format=%(refname:short)").split("\n")) {
      if (b !== "main") s.inWork("branch", "-q", "-D", b);
    }
    // mixed: a real change and reordered blocks in one file
    const [variable, ...resource] = OFFICE_SSH.split("\n\n");
    const mixedSg = `${resource.join("\n\n").trimEnd()}\n\n${variable}\n`;
    s.script(remediation(...fixGroup(S, sg, { "sg.tf": mixedSg }, "fix: close SSH")));
    const mixed = await byokRun(s);
    expect(mixed.code, mixed.log).toBe(0);
    expect(s.pulls).toHaveLength(1);
  });
});
