import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const planOneRootMock = vi.hoisted(() => vi.fn());
vi.mock("#app/mcp/terraform/tools/plan", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/mcp/terraform/tools/plan")>()),
  planOneRoot: planOneRootMock,
}));

const { runPlanBundleCli } = await import("#app/commands/planBundle");
const { parsePlanBundle } = await import("#app/mcp/terraform/planBundle");
const { planTreeFingerprint } = await import("#app/mcp/terraform/treeFingerprint");
const { resetTreeTrust } = await import("#app/scan/index");

const SECRET = "canary-plan-bundle-secret";
const RAW_PLAN = JSON.stringify({
  format_version: "1.2",
  resource_changes: [
    {
      address: "aws_db_instance.db",
      mode: "managed",
      type: "aws_db_instance",
      name: "db",
      change: {
        actions: ["update"],
        before: { password: SECRET, size: 1 },
        after: { password: SECRET, size: 2 },
        before_sensitive: { password: true },
        after_sensitive: { password: true },
        after_unknown: {},
      },
    },
  ],
});
const summary = {
  add: 0,
  change: 1,
  destroy: 0,
  changed: [{ address: "aws_db_instance.db", action: "update" }],
  destructive: [],
  hasDestroyOrReplace: false,
  moved: [],
};
const planned = (extra: { planJson?: string | undefined } = { planJson: RAW_PLAN }) => ({
  ran: true,
  summary,
  stable: true,
  ...extra,
});

let repo: string;
let out: string;
let errSpy: ReturnType<typeof vi.spyOn>;
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd: repo,
    encoding: "utf8",
  }).trim();

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "plan-bundle-"));
  out = join(mkdtempSync(join(tmpdir(), "plan-bundle-out-")), "bundle.json");
  git("init", "-q");
  writeFileSync(join(repo, "main.tf"), 'resource "aws_db_instance" "db" {}\n');
  git("add", ".");
  git("commit", "-qm", "init");
  planOneRootMock.mockReset();
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  process.exitCode = undefined;
});
afterEach(() => {
  resetTreeTrust();
  vi.restoreAllMocks();
  rmSync(repo, { recursive: true, force: true });
  process.exitCode = undefined;
});

const run = (...args: string[]) =>
  runPlanBundleCli({ args: [repo, ...args], prog: "arkwarden-refactor" });

describe("plan-bundle", () => {
  it("reports the sha256 of the file it wrote, and sets it as an Actions output", async () => {
    planOneRootMock.mockResolvedValue(planned());
    const outputs = join(mkdtempSync(join(tmpdir(), "plan-bundle-gh-")), "output");
    writeFileSync(outputs, "");
    const saved = { a: process.env.GITHUB_ACTIONS, o: process.env.GITHUB_OUTPUT };
    process.env.GITHUB_ACTIONS = "true";
    process.env.GITHUB_OUTPUT = outputs;
    try {
      await run("--trust-tree", "--out", out);
    } finally {
      if (saved.a === undefined) delete process.env.GITHUB_ACTIONS;
      else process.env.GITHUB_ACTIONS = saved.a;
      if (saved.o === undefined) delete process.env.GITHUB_OUTPUT;
      else process.env.GITHUB_OUTPUT = saved.o;
    }
    const digest = createHash("sha256").update(readFileSync(out)).digest("hex");
    expect(readFileSync(outputs, "utf8")).toContain(`bundle-sha256<<`);
    expect(readFileSync(outputs, "utf8")).toContain(digest);
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain(`sha256 ${digest}`);
    rmSync(dirname(outputs), { recursive: true, force: true });
  });

  it("refuses without --trust-tree: it runs the tree's terraform with the job's credentials", async () => {
    await run("--out", out);
    expect(process.exitCode).toBe(2);
    expect(planOneRootMock).not.toHaveBeenCalled();
    expect(existsSync(out)).toBe(false);
    expect(errSpy.mock.calls.flat().join("\n")).toMatch(/--trust-tree/);
  });

  it("writes {sha, fingerprint, roots} with every plan redacted", async () => {
    planOneRootMock.mockResolvedValue(planned());
    await run("--trust-tree", "--out", out);

    expect(process.exitCode).toBeUndefined();
    const text = readFileSync(out, "utf8");
    expect(text).not.toContain(SECRET);
    const bundle = parsePlanBundle(text);
    expect(bundle.sha).toBe(git("rev-parse", "HEAD"));
    expect(bundle.fingerprint).toBe(planTreeFingerprint(repo));
    expect(bundle.roots.map((r) => r.dir)).toEqual(["."]);
    expect(bundle.roots[0]?.stable).toBe(true);
  });

  it("with --env-allow, hands Terraform only the named cloud variables", async () => {
    planOneRootMock.mockResolvedValue(planned());
    vi.stubEnv("AWS_ROLE_ARN", "arn:aws:iam::1:role/plan");
    vi.stubEnv("AWS_ACCESS_KEY_ID", "akia");
    vi.stubEnv("TF_VAR_wanted", "w");
    vi.stubEnv("TF_VAR_deploy_key", "k");
    try {
      await run("--trust-tree", "--out", out, "--env-allow", "AWS_ROLE_ARN, TF_VAR_wanted");
    } finally {
      vi.unstubAllEnvs();
    }
    expect(planOneRootMock.mock.calls[0]?.[1]).toEqual({
      AWS_ROLE_ARN: "arn:aws:iam::1:role/plan",
      TF_VAR_wanted: "w",
    });
  });

  it("plans each root with the saved plan kept out of the repository, and asks for its JSON", async () => {
    mkdirSync(join(repo, "env/prod"), { recursive: true });
    mkdirSync(join(repo, "env/dev"), { recursive: true });
    for (const d of ["env/prod", "env/dev"]) {
      writeFileSync(join(repo, d, "main.tf"), 'provider "aws" {}\nresource "aws_vpc" "v" {}\n');
    }
    git("add", ".");
    git("commit", "-qm", "roots");
    planOneRootMock.mockResolvedValue(planned());

    await run("--trust-tree", "--out", out);

    const dirs = parsePlanBundle(readFileSync(out, "utf8")).roots.map((r) => r.dir);
    expect(dirs.length).toBe(planOneRootMock.mock.calls.length);
    expect(dirs.length).toBeGreaterThan(1);
    for (const call of planOneRootMock.mock.calls) {
      const [absDir, , planDir, upgrade, keepJson] = call;
      expect(String(absDir).startsWith(repo)).toBe(true);
      expect(String(planDir).startsWith(repo)).toBe(false);
      expect(upgrade).toBe(false);
      expect(keepJson).toBe(true);
    }
  });

  it("writes nothing when any root fails to plan, and says which", async () => {
    mkdirSync(join(repo, "env/prod"), { recursive: true });
    writeFileSync(join(repo, "env/prod/main.tf"), 'provider "aws" {}\nresource "aws_vpc" "v" {}\n');
    git("add", ".");
    git("commit", "-qm", "root");
    planOneRootMock.mockImplementation(async (absDir: string) =>
      absDir.endsWith("env/prod")
        ? { ran: false, skipReason: "terraform plan failed: no credentials" }
        : planned(),
    );
    // a stale file from an earlier run must not survive a failed one
    writeFileSync(out, "stale");

    await run("--trust-tree", "--out", out);

    expect(process.exitCode).toBe(1);
    expect(existsSync(out)).toBe(false);
    expect(errSpy.mock.calls.flat().join("\n")).toMatch(/no credentials/);
  });

  it("writes nothing when a root's plan could not be read back as JSON", async () => {
    planOneRootMock.mockResolvedValue(planned({ planJson: undefined }));
    await run("--trust-tree", "--out", out);
    expect(process.exitCode).toBe(1);
    expect(existsSync(out)).toBe(false);
  });

  it("writes nothing when the tree changed while it was being planned", async () => {
    planOneRootMock.mockImplementation(async () => {
      writeFileSync(join(repo, "extra.tf"), "# written by a provider or data source\n");
      return planned();
    });
    await run("--trust-tree", "--out", out);
    expect(process.exitCode).toBe(1);
    expect(existsSync(out)).toBe(false);
    expect(errSpy.mock.calls.flat().join("\n")).toMatch(/changed while/);
  });

  it("writes nothing outside a git checkout: there is no commit to bind the plan to", async () => {
    const bare = mkdtempSync(join(tmpdir(), "plan-bundle-nogit-"));
    writeFileSync(join(bare, "main.tf"), "");
    try {
      await runPlanBundleCli({
        args: [bare, "--trust-tree", "--out", out],
        prog: "arkwarden-refactor",
      });
      expect(process.exitCode).toBe(1);
      expect(existsSync(out)).toBe(false);
      expect(planOneRootMock).not.toHaveBeenCalled();
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  it("leaves no raw plan behind in the temporary directory", async () => {
    const before = new Set(readdirSync(tmpdir()));
    planOneRootMock.mockResolvedValue(planned());
    await run("--trust-tree", "--out", out);
    const leftover = readdirSync(tmpdir()).filter(
      (n) => !before.has(n) && n.startsWith("arkwarden-plan-bundle"),
    );
    expect(leftover).toEqual([]);
  });

  it("requires --out", async () => {
    await run("--trust-tree");
    expect(process.exitCode).toBe(2);
  });
});
