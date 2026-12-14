import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runPlanVerdictCli, VERDICT_PROPERTY } from "#app/commands/planVerdict";
import { buildPlanBundle, serializePlanBundle } from "#app/mcp/terraform/planBundle";
import {
  type CiLog,
  type GitHostClient,
  type GitHostWriter,
  type HostThread,
  type NewThread,
  StaleStatusError,
} from "#app/scan/index";

const SHA = "a".repeat(40);
const rc = (address: string, actions: string[]) => ({
  address,
  mode: "managed",
  type: address.split(".").at(-2),
  name: address.split(".").at(-1),
  change: { actions, before: { a: 1 }, after: { a: 2 }, after_unknown: {} },
});

let dir: string;
let errSpy: ReturnType<typeof vi.spyOn>;
let logSpy: ReturnType<typeof vi.spyOn>;
const bundleFile = (changes: unknown[], sha = SHA) => {
  const path = join(dir, "bundle.json");
  writeFileSync(
    path,
    serializePlanBundle(
      buildPlanBundle({
        sha,
        fingerprint: "b".repeat(64),
        roots: [
          {
            dir: ".",
            stable: true,
            showJson: JSON.stringify({ format_version: "1.2", resource_changes: changes }),
          },
        ],
      }),
    ),
  );
  return path;
};
/** The two bindings `--post` requires: the commit the bundle was taken of and its file digest. */
const bound = (path: string, sha = SHA) => [
  "--expect-sha",
  sha,
  "--expect-sha256",
  createHash("sha256").update(readFileSync(path)).digest("hex"),
];
const run = (...args: string[]) => runPlanVerdictCli({ args, prog: "arkwarden-refactor" });
const said = () => errSpy.mock.calls.flat().join("\n");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "plan-verdict-"));
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  process.exitCode = undefined;
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
  process.exitCode = undefined;
});

describe("plan-verdict (no posting)", () => {
  it("writes the machine-readable verdict and the markdown body", async () => {
    const out = join(dir, "verdict.json");
    const md = join(dir, "verdict.md");
    await run(bundleFile([rc("aws_sqs_queue.q", ["create"])]), "--out", out, "--markdown-out", md);
    expect(process.exitCode).toBeUndefined();
    const v = JSON.parse(readFileSync(out, "utf8"));
    expect(v.verdict).toBe("pass");
    expect(v.sha).toBe(SHA);
    expect(readFileSync(md, "utf8")).toContain("arkwarden-plan-verdict");
  });

  it("prints the verdict JSON to stdout without --out", async () => {
    await run(bundleFile([]));
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0])).verdict).toBe("pass");
  });

  it("reports a fail and exits 0, unless --exit-code asks for the job to fail with it", async () => {
    const path = bundleFile([rc("aws_db_instance.main", ["delete", "create"])]);
    await run(path);
    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0])).verdict).toBe("fail");
    await run(path, "--exit-code");
    expect(process.exitCode).toBe(1);
  });

  it("applies allow_replace", async () => {
    await run(
      bundleFile([rc("aws_db_instance.main", ["delete", "create"])]),
      "--allow-replace",
      "aws_db_instance.main",
    );
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0])).verdict).toBe("pass");
  });

  it("refuses a bundle that is not one, a missing one, and one of another commit", async () => {
    writeFileSync(join(dir, "junk.json"), "{}");
    await run(join(dir, "junk.json"));
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await run(join(dir, "missing.json"));
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await run(bundleFile([]), "--expect-sha", "c".repeat(40));
    expect(process.exitCode).toBe(1);
    expect(said()).toMatch(/commit/);
  });

  it("checks the bundle against the digest the plan job reported", async () => {
    const path = bundleFile([rc("aws_sqs_queue.q", ["create"])]);
    const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
    await run(path, "--expect-sha256", digest);
    expect(process.exitCode).toBeUndefined();

    await run(path, "--expect-sha256", "d".repeat(64));
    expect(process.exitCode).toBe(1);
    expect(said()).toMatch(/digest/);
  });

  it("requires exactly one bundle", async () => {
    await run();
    expect(process.exitCode).toBe(2);
  });
});

describe("plan-verdict --post", () => {
  const pull = (over: Record<string, unknown> = {}) => ({
    data: {
      number: 7,
      title: "t",
      body: "",
      state: "open",
      merged: false,
      draft: true,
      user: { login: "bot" },
      base: { ref: "main", repo: { full_name: "o/r" } },
      head: { ref: "remediate/x", sha: SHA, repo: { full_name: "o/r" } },
      labels: [],
      node_id: "PR_node",
      ...over,
    },
  });
  const ENGINE = { login: "github-actions[bot]", type: "Bot" };
  const ME_NOT = { login: "mallory", type: "User" };
  const fake = (
    over: {
      head?: Record<string, unknown>;
      existing?: { id: number; body: string; user?: { login: string; type: string } }[];
      headAfter?: string;
    } = {},
  ) => {
    const calls: Record<string, any[]> = {};
    const rec = (name: string, result: unknown = {}) =>
      vi.fn(async (arg: unknown) => {
        calls[name] = [...(calls[name] ?? []), arg];
        return result;
      });
    const octokit = {
      rest: {
        pulls: {
          get: (() => {
            const first = rec(
              "pulls.get",
              pull(over.head ? { head: { ref: "x", sha: SHA, ...over.head } } : {}),
            );
            // a push lands after the first look at the pull request
            return over.headAfter === undefined
              ? first
              : vi
                  .fn()
                  .mockImplementationOnce(first)
                  .mockResolvedValue(
                    pull({ head: { ref: "x", sha: over.headAfter, repo: { full_name: "o/r" } } }),
                  );
          })(),
        },
        issues: {
          listComments: "listComments",
          createComment: rec("createComment", { data: { id: 99 } }),
          updateComment: rec("updateComment", { data: { id: 5 } }),
          addLabels: rec("addLabels", { data: [{ name: "needs-human" }] }),
        },
        repos: { createCommitStatus: rec("createCommitStatus") },
      },
      paginate: vi.fn(async () => over.existing ?? []),
      graphql: rec("graphql"),
    };
    return { octokit: octokit as never, calls };
  };
  const post = (path: string, extra: string[], deps: ReturnType<typeof fake>) =>
    runPlanVerdictCli(
      { args: [path, "--post", "--pr", "7", "--repo", "o/r", ...bound(path), ...extra], prog: "x" },
      { octokit: deps.octokit },
    );

  it("posts the comment, a success status named plan-verdict, and no label for a clean pass", async () => {
    const d = fake();
    await post(bundleFile([rc("aws_sqs_queue.q", ["create"])]), [], d);
    expect(process.exitCode).toBeUndefined();
    expect(d.calls.createComment?.[0].body).toContain("arkwarden-plan-verdict");
    expect(d.calls.createCommitStatus?.[0]).toMatchObject({
      sha: SHA,
      state: "success",
      context: "arkwarden/plan-verdict",
    });
    expect(d.calls.addLabels).toBeUndefined();
    expect(d.calls.graphql).toBeUndefined();
  });

  it("updates its earlier comment instead of posting another", async () => {
    const d = fake({
      existing: [
        { id: 4, body: "<!-- arkwarden-plan-verdict -->\nplanted", user: ME_NOT },
        { id: 5, body: "<!-- arkwarden-plan-verdict -->\nold", user: ENGINE },
        { id: 6, body: "other", user: ENGINE },
      ],
    });
    await post(bundleFile([]), [], d);
    expect(d.calls.updateComment?.[0]).toMatchObject({ comment_id: 5 });
    expect(d.calls.createComment).toBeUndefined();
  });

  it("never edits a comment somebody else planted with the marker: it posts its own", async () => {
    const d = fake({
      existing: [
        { id: 4, body: "<!-- arkwarden-plan-verdict -->\nplanted", user: ME_NOT },
        {
          id: 8,
          body: "<!-- arkwarden-plan-verdict -->\nbot of another app",
          user: { login: "evil-app[bot]", type: "Bot" },
        },
        { id: 9, body: "<!-- arkwarden-plan-verdict -->\nno author" },
        {
          id: 10,
          body: "<!-- arkwarden-plan-verdict -->\nspoof",
          user: { login: "github-actions", type: "User" },
        },
      ],
    });
    await post(bundleFile([]), [], d);
    expect(d.calls.updateComment).toBeUndefined();
    expect(d.calls.createComment).toHaveLength(1);
  });

  it("puts the status on the planned commit even when a push lands between the check and the post", async () => {
    const d = fake({ headAfter: "e".repeat(40) });
    await post(bundleFile([rc("aws_sqs_queue.q", ["create"])]), [], d);
    expect(d.calls.createCommitStatus).toHaveLength(1);
    expect(d.calls.createCommitStatus?.[0]).toMatchObject({ sha: SHA });
  });

  it("fails the status and labels needs-human on a fail verdict", async () => {
    const d = fake();
    await post(bundleFile([rc("aws_db_instance.main", ["delete", "create"])]), [], d);
    expect(d.calls.createCommitStatus?.[0]).toMatchObject({ state: "failure" });
    expect(d.calls.addLabels?.[0].labels).toEqual(["needs-human"]);
  });

  it("labels needs-human on a pass that wants a person", async () => {
    const d = fake();
    await post(
      bundleFile([rc("aws_db_instance.main", ["delete", "create"])]),
      ["--allow-replace", "*"],
      d,
    );
    expect(d.calls.createCommitStatus?.[0]).toMatchObject({ state: "success" });
    expect(d.calls.addLabels).toHaveLength(1);
  });

  it("marks a draft ready only when asked, and only on a pass that needs no one", async () => {
    const clean = bundleFile([rc("aws_sqs_queue.q", ["create"])]);
    const without = fake();
    await post(clean, [], without);
    expect(without.calls.graphql).toBeUndefined();

    const ready = fake();
    await post(clean, ["--mark-ready"], ready);
    expect(ready.calls.graphql).toHaveLength(1);

    const failing = fake();
    await post(
      bundleFile([rc("aws_db_instance.main", ["delete", "create"])]),
      ["--mark-ready"],
      failing,
    );
    expect(failing.calls.graphql).toBeUndefined();
  });

  it("posts nothing when the pull request moved on from the planned commit", async () => {
    const d = fake({ head: { sha: "d".repeat(40) } });
    await post(bundleFile([]), [], d);
    expect(process.exitCode).toBe(1);
    expect(said()).toMatch(/moved|newer|head/);
    expect(d.calls.createComment).toBeUndefined();
    expect(d.calls.createCommitStatus).toBeUndefined();
  });

  it("requires --pr with --post, and a token when it has to build the client", async () => {
    await run(bundleFile([]), "--post");
    expect(process.exitCode).toBe(2);
    process.exitCode = undefined;
    const saved = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      const path = bundleFile([]);
      await run(path, "--post", "--pr", "7", "--repo", "o/r", ...bound(path));
      expect(process.exitCode).toBe(1);
      expect(said()).toMatch(/GITHUB_TOKEN/);
    } finally {
      if (saved !== undefined) process.env.GITHUB_TOKEN = saved;
    }
  });

  it("refuses to post a bundle that is not bound to a commit and a digest", async () => {
    const path = bundleFile([]);
    const [, , , digest] = bound(path);
    for (const flags of [[], ["--expect-sha", SHA], ["--expect-sha256", digest as string]]) {
      process.exitCode = undefined;
      await run(path, "--post", "--pr", "7", "--repo", "o/r", ...flags);
      expect(process.exitCode).toBe(2);
      expect(said()).toMatch(/--expect-sha and --expect-sha256/);
    }
  });

  it("fails the command when posting fails, so a required check does not read as passed", async () => {
    const d = fake();
    (d.octokit as any).rest.repos.createCommitStatus = vi.fn(async () => {
      throw new Error("403");
    });
    await post(bundleFile([]), [], d);
    expect(process.exitCode).toBe(1);
  });

  it("writes nothing to disk it was not asked to", async () => {
    expect(existsSync(join(dir, "verdict.json"))).toBe(false);
  });
});

describe("plan-verdict --report-to (through the host seam)", () => {
  const seam = (
    over: {
      head?: string;
      threads?: HostThread[];
      status?: () => Promise<void>;
      labels?: boolean;
    } = {},
  ) => {
    const outputs: Record<string, string> = {};
    const warnings: string[] = [];
    const log: CiLog = {
      info: () => {},
      warning: (message) => void warnings.push(message),
      error: () => {},
      setSecret: () => {},
      setOutput: (name, value) => {
        outputs[name] = value;
      },
      uploadSummary: () => {},
    };
    const client = {
      getPullRequest: vi.fn(async () => ({ headSha: over.head ?? SHA })),
      setStatus: vi.fn(over.status ?? (async () => {})),
      listThreads: vi.fn(async () => over.threads ?? []),
      createThread: vi.fn(async () => 300),
      setThreadResolved: vi.fn(async () => {}),
      capabilities: { labels: over.labels ?? true },
      addLabels: vi.fn(async (_pr: number, labels: readonly string[]) => [...labels]),
    };
    return { log, client, outputs, warnings };
  };
  const report = (host: string, path: string, extra: string[], d: ReturnType<typeof seam>) =>
    runPlanVerdictCli(
      {
        args: [
          path,
          "--report-to",
          host,
          ...(extra.includes("--post") ? bound(path) : []),
          ...extra,
        ],
        prog: "x",
      },
      { env: {}, log: d.log, client: d.client as unknown as GitHostClient & GitHostWriter },
    );
  const ours = (id: number, state: "open" | "resolved" = "open"): HostThread => ({
    id,
    state,
    anchor: undefined,
    comments: [],
    properties: { [VERDICT_PROPERTY]: "c".repeat(40) },
  });

  it("sets the host's outputs and posts nothing without --post", async () => {
    const d = seam();
    await report("gitlab", bundleFile([rc("aws_sqs_queue.q", ["create"])]), [], d);
    expect(process.exitCode).toBeUndefined();
    expect(d.outputs).toEqual({ verdict: "pass", "needs-human": "false" });
    expect(d.client.getPullRequest).not.toHaveBeenCalled();
  });

  it("on Azure DevOps posts the plan-verdict status on the planned commit, then a thread, and resolves the old one", async () => {
    const d = seam({ threads: [ours(11), ours(12, "resolved"), { ...ours(13), properties: {} }] });
    await report(
      "azure-devops",
      bundleFile([rc("aws_db_instance.main", ["delete", "create"])]),
      ["--post", "--pr", "7"],
      d,
    );
    expect(process.exitCode).toBeUndefined();
    expect(d.client.setStatus).toHaveBeenCalledWith(7, {
      name: "plan-verdict",
      state: "failure",
      description: "plan verdict: fail (1 reason(s))",
      commitSha: SHA,
    });
    const [, thread] = d.client.createThread.mock.calls[0] as unknown as [number, NewThread];
    // the property finds the thread, so the HTML marker is not shown as text
    expect(thread.body).not.toContain("arkwarden-plan-verdict");
    expect(thread.body).toMatch(/^### Plan verdict: fail/);
    expect(thread.properties).toEqual({ [VERDICT_PROPERTY]: SHA });
    expect(d.client.setThreadResolved.mock.calls).toEqual([[7, 11, true]]);
    expect(d.client.setStatus.mock.invocationCallOrder[0]).toBeLessThan(
      d.client.createThread.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("on GitLab posts no status and resolves its own thread on a pass that needs no one", async () => {
    const d = seam({ threads: [ours(11)] });
    await report(
      "gitlab",
      bundleFile([rc("aws_sqs_queue.q", ["create"])]),
      ["--post", "--pr", "7"],
      d,
    );
    expect(d.client.setStatus).not.toHaveBeenCalled();
    expect(d.client.setThreadResolved.mock.calls).toEqual([
      [7, 11, true],
      [7, 300, true],
    ]);
  });

  it("on GitLab leaves its thread open on a pass that wants a person", async () => {
    const d = seam();
    await report(
      "gitlab",
      bundleFile([rc("aws_db_instance.main", ["delete", "create"])]),
      ["--post", "--pr", "7", "--allow-replace", "*"],
      d,
    );
    expect(d.outputs["needs-human"]).toBe("true");
    expect(d.client.setThreadResolved).not.toHaveBeenCalled();
    expect(d.client.addLabels.mock.calls).toEqual([[7, ["needs-human"]]]);
  });

  it("labels needs-human through the seam on a fail, on both hosts, and never on a clean pass", async () => {
    for (const host of ["gitlab", "azure-devops"]) {
      const failed = seam();
      await report(
        host,
        bundleFile([rc("aws_db_instance.main", ["delete", "create"])]),
        ["--post", "--pr", "7"],
        failed,
      );
      expect(failed.client.addLabels.mock.calls).toEqual([[7, ["needs-human"]]]);

      const clean = seam();
      await report(
        host,
        bundleFile([rc("aws_sqs_queue.q", ["create"])]),
        ["--post", "--pr", "7"],
        clean,
      );
      expect(clean.outputs["needs-human"]).toBe("false");
      expect(clean.client.addLabels).not.toHaveBeenCalled();
    }
  });

  it("adds no label on a host whose pull requests carry none", async () => {
    const d = seam({ labels: false });
    await report(
      "gitlab",
      bundleFile([rc("aws_db_instance.main", ["delete", "create"])]),
      ["--post", "--pr", "7"],
      d,
    );
    expect(process.exitCode).toBeUndefined();
    expect(d.client.addLabels).not.toHaveBeenCalled();
  });

  it("posts nothing when the pull request moved on, or the status was refused as stale", async () => {
    const moved = seam({ head: "d".repeat(40) });
    await report("azure-devops", bundleFile([]), ["--post", "--pr", "7"], moved);
    expect(process.exitCode).toBe(1);
    expect(said()).toMatch(/moved on/);
    expect(moved.client.setStatus).not.toHaveBeenCalled();
    expect(moved.client.createThread).not.toHaveBeenCalled();

    process.exitCode = undefined;
    const stale = seam({
      status: async () => {
        throw new StaleStatusError(SHA);
      },
    });
    await report("azure-devops", bundleFile([]), ["--post", "--pr", "7"], stale);
    expect(process.exitCode).toBe(1);
    expect(stale.client.createThread).not.toHaveBeenCalled();
  });

  it("keeps the verdict when an old thread cannot be resolved", async () => {
    const d = seam({ threads: [ours(11)] });
    d.client.setThreadResolved.mockRejectedValueOnce(new Error("403"));
    await report("azure-devops", bundleFile([]), ["--post", "--pr", "7"], d);
    expect(process.exitCode).toBeUndefined();
    expect(d.warnings.join("\n")).toMatch(/could not resolve thread 11/);
  });

  it("names the missing token when it has to build the client", async () => {
    const ado = seam();
    const path = bundleFile([]);
    await runPlanVerdictCli(
      {
        args: [path, "--report-to", "azure-devops", "--post", "--pr", "7", ...bound(path)],
        prog: "x",
      },
      { env: { TF_BUILD: "True" }, log: ado.log },
    );
    expect(process.exitCode).toBe(1);
    expect(said()).toMatch(/SYSTEM_|BUILD_|Build\./);
  });

  it("refuses an unknown host and the GitHub-only flags", async () => {
    for (const extra of [
      ["--report-to", "bitbucket"],
      ["--report-to", "gitlab", "--mark-ready"],
      ["--report-to", "gitlab", "--repo", "o/r"],
    ]) {
      process.exitCode = undefined;
      await run(bundleFile([]), ...extra);
      expect(process.exitCode).toBe(2);
    }
  });
});
