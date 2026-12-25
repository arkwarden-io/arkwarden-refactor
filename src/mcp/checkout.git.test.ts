/**
 * `checkoutPrBranch` against real git: a bare repository stands in for GitHub, and the clones
 * it fills are shallow, deep, forked, force-pushed and partial. The other checkout suite
 * answers every git call from a table; this one is where history depth, merge bases and
 * blob prefetch are shown to be right in a repository.
 *
 * The one thing replaced is the authenticated fetch (`$git`): the real one pins
 * `protocol.file.allow=never`, which a local remote needs open. `gitExec`, which does every
 * other read and the checkouts, is the real thing with its pins, so a blob a partial clone
 * would have to fetch lazily is refused here as it is without the credentials in production.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { checkoutPrBranch, type PrData } from "#app/mcp/checkout";
import { computeIncrementalDiff } from "#app/utils/github/rangeDiff";

const mocks = vi.hoisted(() => ({
  $git: vi.fn<(sub: string, args: string[], opts?: unknown) => Promise<unknown>>(),
  $gitFetchWithDeepen:
    vi.fn<(args: string[], opts?: unknown, label?: string) => Promise<unknown>>(),
  executeLifecycleHook: vi.fn<(params: unknown) => Promise<{ warning?: string }>>(),
}));

vi.mock("@arkwarden/ci/gitAuth", () => ({
  $git: mocks.$git,
  $gitFetchWithDeepen: mocks.$gitFetchWithDeepen,
}));
vi.mock("#app/utils/run/lifecycle", () => ({
  executeLifecycleHook: mocks.executeLifecycleHook,
}));

const IDENTITY = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

/** git with no user or system config; a local remote is allowed here, which the engine's own calls refuse */
function git(cwd: string, ...args: string[]): string {
  try {
    return execFileSync("git", ["-c", "protocol.file.allow=always", ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH ?? "",
        HOME: cwd,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        ...IDENTITY,
      },
    }).trim();
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    throw new Error(`git ${args.join(" ")} failed: ${e.stderr ?? e.message}`);
  }
}

const SHALLOW_UNREACHABLE = [
  /Could not read [a-f0-9]{40,64}/,
  /remote did not send all necessary objects/,
];

/**
 * The authenticated fetch reaches the origin however the clone's own `origin` is set: a
 * clone the test has pointed away from it (so that git's own fetches fail) is pointed back
 * for the length of the call.
 */
function authGit(sub: string, args: string[]): string {
  const cwd = process.cwd();
  const real = `file://${originDir}`;
  const own = git(cwd, "config", "--get", "remote.origin.url");
  git(cwd, "config", "remote.origin.url", real);
  try {
    return git(cwd, sub, ...args);
  } finally {
    git(cwd, "config", "remote.origin.url", own);
  }
}

let root: string;
let originDir: string;
let work: string;
let startCwd: string;

/** what the origin holds, by name */
const sha: Record<string, string> = {};

function commit(dev: string, file: string, content: string, message: string): string {
  mkdirSync(dirname(join(dev, file)), { recursive: true });
  writeFileSync(join(dev, file), content);
  git(dev, "add", "-A");
  git(dev, "commit", "-q", "-m", message);
  return git(dev, "rev-parse", "HEAD");
}

beforeAll(() => {
  startCwd = process.cwd();
  root = mkdtempSync(join(tmpdir(), "arkwarden-checkout-git-"));
  originDir = join(root, "origin.git");
  const dev = join(root, "dev");
  mkdirSync(dev);
  git(root, "init", "-q", "--bare", "-b", "main", originDir);
  // what a partial clone of a real host needs from the server
  git(originDir, "config", "uploadpack.allowFilter", "true");
  git(originDir, "config", "uploadpack.allowAnySHA1InWant", "true");
  git(dev, "init", "-q", "-b", "main");

  // main: 60 commits; each adds a root file, and the first adds the one the PRs edit
  commit(dev, "d/b.tf", "resource b {}\n", "base");
  for (let i = 1; i <= 60; i++) {
    sha[`m${i}`] = commit(dev, `m${i}.tf`, `# ${i}\n`, `m${i}`);
  }
  git(dev, "push", "-q", originDir, "main");

  // PR 5: three commits on main's 50th, so 3 ahead and 10 behind
  git(dev, "checkout", "-q", "-b", "feature", sha.m50 ?? "");
  commit(dev, "d/b.tf", "resource b { v = 1 }\n", "f1");
  commit(dev, "a.tf", "resource a {}\n", "f2");
  sha.feature = commit(dev, "d/b.tf", "resource b { v = 2 }\n", "f3");
  git(dev, "push", "-q", originDir, "feature:refs/pull/5/head");
  // what actions/checkout lands on for a pull request run: the PR merged into main
  git(dev, "checkout", "-q", "-b", "mrg", "main");
  git(dev, "merge", "-q", "--no-ff", "-m", "merge", "feature");
  git(dev, "push", "-q", originDir, "mrg:refs/pull/5/merge");

  // the same PR before a force-push: two commits on main's 40th, 20 behind
  git(dev, "checkout", "-q", "-b", "old", sha.m40 ?? "");
  commit(dev, "d/b.tf", "resource b { v = 1 }\n", "f1");
  sha.old = commit(dev, "a.tf", "resource a {}\n", "f2");
  git(dev, "push", "-q", originDir, "old:refs/keep/old");

  // PR 6 once it had grown by 12 commits, which its dispatch (feature's head) does not know
  git(dev, "checkout", "-q", "feature");
  for (let i = 1; i <= 12; i++) commit(dev, `g${i}.tf`, `# g${i}\n`, `g${i}`);
  sha.grown = git(dev, "rev-parse", "HEAD");
  git(dev, "push", "-q", originDir, "HEAD:refs/pull/6/head");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** GitHub's compare, answered from the origin */
function makeOctokit() {
  return {
    rest: {
      repos: {
        compareCommits: vi.fn(async ({ base, head }: { base: string; head: string }) => ({
          data: {
            ahead_by: Number(git(originDir, "rev-list", "--count", `${base}..${head}`)),
            behind_by: Number(git(originDir, "rev-list", "--count", `${head}..${base}`)),
            merge_base_commit: { sha: git(originDir, "merge-base", base, head) },
          },
        })),
      },
      git: {
        createRef: vi.fn(async ({ ref, sha: at }: { ref: string; sha: string }) => {
          git(originDir, "update-ref", ref, at);
          return { data: {} };
        }),
        deleteRef: vi.fn(async ({ ref }: { ref: string }) => {
          git(originDir, "update-ref", "-d", `refs/${ref}`);
          return { data: {} };
        }),
      },
      pulls: { get: vi.fn(async () => ({ data: { state: "open", head: { sha: sha.feature } } })) },
    },
  };
}

function makePr(over: Partial<PrData> = {}): PrData {
  return {
    number: 5,
    headSha: sha.feature ?? "",
    headRef: "feature",
    headRepoFullName: "o/r",
    baseRef: "main",
    baseRepoFullName: "o/r",
    maintainerCanModify: true,
    ...over,
  };
}

function params(octokit: ReturnType<typeof makeOctokit>, over: Record<string, unknown> = {}) {
  const toolState: Record<string, unknown> = {};
  return {
    toolState,
    run: [
      {
        octokit,
        owner: "o",
        name: "r",
        gitToken: "tok",
        toolState,
        shell: "disabled",
        postCheckoutScript: null,
        ...over,
      },
    ] as unknown as [Parameters<typeof checkoutPrBranch>[1]],
  };
}

function clone(...flags: string[]): void {
  work = join(root, `work-${Math.random().toString(36).slice(2)}`);
  git(root, "clone", "-q", "--no-tags", ...flags, `file://${originDir}`, work);
  process.chdir(work);
}

/** the checkout a pull request run starts from: one commit, the PR merged into main, no branches */
function checkoutLikeActions(): void {
  work = join(root, `work-${Math.random().toString(36).slice(2)}`);
  mkdirSync(work);
  git(work, "init", "-q");
  git(work, "remote", "add", "origin", `file://${originDir}`);
  git(
    work,
    "fetch",
    "-q",
    "--no-tags",
    "--depth=1",
    "origin",
    "+refs/pull/5/merge:refs/remotes/pull/5/merge",
  );
  git(work, "checkout", "-q", "--detach", "refs/remotes/pull/5/merge");
  process.chdir(work);
}

const countIn = (rev: string) => Number(git(work, "rev-list", "--count", rev));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.executeLifecycleHook.mockResolvedValue({});
  // the authenticated fetch, on the local remote
  mocks.$git.mockImplementation(async (sub, args) => {
    authGit(sub, args);
    return { stdout: "", stderr: "" };
  });
  // as the real one: a fetch that cannot reach what it asks for is retried once, deeper
  mocks.$gitFetchWithDeepen.mockImplementation(async (args) => {
    try {
      authGit("fetch", args);
    } catch (err) {
      if (!SHALLOW_UNREACHABLE.some((p) => p.test(String(err)))) throw err;
      const retry = args.filter((a) => !a.startsWith("--depth="));
      authGit("fetch", ["--deepen=1000", ...retry]);
    }
    return { stdout: "", stderr: "" };
  });
});

afterEach(() => {
  process.chdir(startCwd);
});

const fetchArgs = () => mocks.$gitFetchWithDeepen.mock.calls.map(([args]) => args);
const deepened = () =>
  mocks.$git.mock.calls.filter(([, args]) => args.some((a) => a.startsWith("--deepen=")));

describe("checkoutPrBranch into a shallow clone, against real git", () => {
  it("brings in just the history each ref's merge base needs, and the merge base is the true one", async () => {
    checkoutLikeActions();
    expect(countIn("HEAD")).toBe(1);
    const octokit = makeOctokit();
    const { toolState, run } = params(octokit);

    await checkoutPrBranch(makePr(), ...run);

    // base: 10 behind + its tip + the margin; head: 3 ahead + its tip + the margin
    expect(fetchArgs()).toEqual([
      ["--no-tags", "--depth=16", "origin", "main"],
      ["--no-tags", "--depth=9", "origin", "+pull/5/head:pr-5"],
    ]);
    expect(countIn("origin/main")).toBe(16);
    expect(git(work, "merge-base", "origin/main", "pr-5")).toBe(sha.m50);
    expect(countIn("origin/main..pr-5")).toBe(3);
    expect(toolState.checkoutSha).toBe(sha.feature);
    expect(git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("pr-5");
    expect(deepened()).toEqual([]);
    // nothing was fetched twice
    expect(fetchArgs()).toHaveLength(2);
  });

  it("is far smaller than the unscoped fetch of the same branch it replaces", async () => {
    checkoutLikeActions();
    git(work, "fetch", "-q", "--no-tags", "origin", "main");
    // the whole branch: 60 commits and the one before them
    expect(countIn("origin/main")).toBe(61);

    checkoutLikeActions();
    await checkoutPrBranch(makePr(), ...params(makeOctokit()).run);
    expect(countIn("origin/main")).toBe(16);
  });

  it("gives a fork's PR the same sizing, and its push remote", async () => {
    checkoutLikeActions();
    await checkoutPrBranch(makePr({ headRepoFullName: "fork/r" }), ...params(makeOctokit()).run);
    expect(fetchArgs()[1]).toEqual(["--no-tags", "--depth=9", "origin", "+pull/5/head:pr-5"]);
    expect(git(work, "merge-base", "origin/main", "pr-5")).toBe(sha.m50);
    expect(git(work, "remote", "get-url", "pr-5")).toBe("https://github.com/fork/r.git");
    expect(deepened()).toEqual([]);
  });

  it("reaches both merge bases of a force-pushed PR, and the incremental diff then works", async () => {
    checkoutLikeActions();
    const octokit = makeOctokit();
    const { run } = params(octokit, { beforeSha: sha.old });

    await checkoutPrBranch(makePr(), ...run);

    // the old head sits 20 behind main: the base branch is sized for it, not for the new head
    const tempBranch = `arkwarden/tmp/${sha.old?.slice(0, 12)}`;
    expect(fetchArgs()[0]).toEqual(["--no-tags", "--depth=26", "origin", "main"]);
    expect(fetchArgs()).toContainEqual(["--no-tags", "--depth=8", "origin", tempBranch]);
    expect(git(work, "merge-base", "origin/main", sha.old ?? "")).toBe(sha.m40);
    expect(git(work, "merge-base", "origin/main", "pr-5")).toBe(sha.m50);
    // the shallower fetches after the base branch's cut the history they share; one more fetch
    // of the base branch to its own depth put it back, and nothing was deepened by 1000
    expect(fetchArgs().at(-1)).toEqual(["--no-tags", "--depth=26", "origin", "main"]);
    expect(deepened()).toEqual([]);
    // the temporary ref is gone from the origin again
    expect(git(originDir, "for-each-ref", "refs/heads/arkwarden")).toBe("");

    const incremental = await computeIncrementalDiff({
      baseBranch: "main",
      beforeSha: sha.old ?? "",
      headSha: sha.feature ?? "",
    });
    expect(incremental).toContain("v = 2");
  });

  it("deepens once when the head grew past what its compare said", async () => {
    checkoutLikeActions();
    // PR 6 was dispatched at feature's head; its pull ref is now 12 commits further on
    await checkoutPrBranch(makePr({ number: 6 }), ...params(makeOctokit()).run);

    expect(fetchArgs()[1]).toEqual(["--no-tags", "--depth=9", "origin", "+pull/6/head:pr-6"]);
    expect(deepened()).toHaveLength(1);
    expect(git(work, "merge-base", "origin/main", "pr-6")).toBe(sha.m50);
    expect(countIn("origin/main..pr-6")).toBe(15);
  });

  it("deepens once, by the old fixed amount, when the compare API is down", async () => {
    checkoutLikeActions();
    const octokit = makeOctokit();
    octokit.rest.repos.compareCommits.mockRejectedValue(new Error("API down"));
    await checkoutPrBranch(makePr(), ...params(octokit).run);

    expect(fetchArgs()).toEqual([
      ["--no-tags", "--depth=1", "origin", "main"],
      ["--no-tags", "--depth=1", "origin", "+pull/5/head:pr-5"],
    ]);
    expect(deepened()).toHaveLength(1);
    expect(git(work, "merge-base", "origin/main", "pr-5")).toBe(sha.m50);
  });
});

describe("checkoutPrBranch when HEAD is already the PR's head", () => {
  it.each([
    ["a detached HEAD", ["--detach"]],
    ["the PR's source branch", ["-b", "feature"]],
  ])("leaves %s on the local branch its result and push config name", async (_name, flags) => {
    clone("--branch", "main");
    git(work, "fetch", "-q", "origin", "refs/pull/5/head");
    git(work, "checkout", "-q", ...flags, "FETCH_HEAD");

    await checkoutPrBranch(makePr(), ...params(makeOctokit()).run);

    expect(git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("pr-5");
    expect(git(work, "rev-parse", "HEAD")).toBe(sha.feature);
  });
});

describe("checkoutPrBranch into a clone that is not shallow", () => {
  it("fetches without a depth and asks the compare API nothing", async () => {
    clone("--branch", "main");
    const octokit = makeOctokit();
    await checkoutPrBranch(makePr(), ...params(octokit).run);
    expect(fetchArgs()).toEqual([
      ["--no-tags", "origin", "main"],
      ["--no-tags", "origin", "+pull/5/head:pr-5"],
    ]);
    expect(octokit.rest.repos.compareCommits).not.toHaveBeenCalled();
    expect(deepened()).toEqual([]);
    expect(git(work, "merge-base", "origin/main", "pr-5")).toBe(sha.m50);
  });
});

describe("checkoutPrBranch into a sparse partial clone, against real git", () => {
  /** the blobs of both versions' change, both sides: what the checkout and the range-diff read */
  function changeBlobs(): string[] {
    return [
      [sha.m50, sha.feature],
      [sha.m40, sha.old],
    ].flatMap(([from, to]) =>
      git(work, "diff-tree", "-r", "--no-renames", "--no-abbrev", from ?? "", to ?? "")
        .split("\n")
        .flatMap((line) => line.split(/\s+/).slice(2, 4))
        .filter((id) => id && !/^0+$/.test(id)),
    );
  }

  function held(id: string): boolean {
    try {
      execFileSync("git", ["cat-file", "-e", id], {
        cwd: work,
        env: {
          PATH: process.env.PATH ?? "",
          GIT_NO_LAZY_FETCH: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
        stdio: "ignore",
      });
      return true;
    } catch {
      return false;
    }
  }

  /** a sparse partial clone whose own remote answers nobody: the credential-less fetch git runs for a blob it lacks */
  function partialClone(): void {
    clone("--depth=1", "--filter=blob:none", "--sparse", "--branch", "main");
    git(work, "sparse-checkout", "set", "d");
    expect(git(work, "config", "--get", "remote.origin.promisor")).toBe("true");
    expect(git(work, "config", "--get", "core.sparseCheckout")).toBe("true");
    git(work, "remote", "set-url", "origin", "file:///nonexistent/origin.git");
  }

  it("fetches the blobs of the PR's changes with credentials, so the checkout and the reads need none", async () => {
    partialClone();
    const { toolState, run } = params(makeOctokit(), { beforeSha: sha.old });

    await checkoutPrBranch(makePr(), ...run);

    // the checkout wrote the PR's files, which the clone did not hold
    expect(toolState.checkoutSha).toBe(sha.feature);
    expect(git(work, "show", "HEAD:d/b.tf")).toBe("resource b { v = 2 }");
    // and both sides of both versions' change are here, for the range-diff
    const blobs = changeBlobs();
    expect(new Set(blobs).size).toBeGreaterThanOrEqual(4);
    for (const id of blobs) expect(held(id), id).toBe(true);
    const fetches = mocks.$git.mock.calls.filter(([, args]) => args.includes("--filter=blob:none"));
    expect(fetches.length).toBeGreaterThan(0);
  });

  it("(control) cannot check the PR out without that prefetch", async () => {
    partialClone();
    mocks.$git.mockRejectedValue(new Error("no credentials"));
    await expect(checkoutPrBranch(makePr(), ...params(makeOctokit()).run)).rejects.toThrow();
  });

  it("does nothing extra on a clone that is not partial", async () => {
    checkoutLikeActions();
    await checkoutPrBranch(makePr(), ...params(makeOctokit()).run);
    const fetches = mocks.$git.mock.calls.filter(([, args]) => args.includes("--filter=blob:none"));
    expect(fetches).toEqual([]);
  });
});
