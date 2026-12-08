// A real git remote and a real checkout of it, on disk, for the tests that drive the push tools
// without a model. The remote is a bare repository, so what a push did is read the way the live
// tests read the fixture repository: from the remote's own refs.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** git with no user or system configuration, and local-path remotes allowed. */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "protocol.file.allow=always", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: cwd,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export type LocalRemote = {
  root: string;
  /** the bare repository the checkout's `origin` points at. */
  bare: string;
  /** the checkout, on `main`, one commit ahead of nothing: clean. */
  work: string;
  /** run git in the checkout. */
  inWork: (...args: string[]) => string;
  /** the remote's branches and the commits they point at. */
  remoteBranches: () => Map<string, string>;
  /** the remote's tags. */
  remoteTags: () => string[];
  remove: () => void;
};

export function makeLocalRemote(): LocalRemote {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ark-remote-")));
  const bare = join(root, "origin.git");
  const work = join(root, "work");
  mkdirSync(bare);
  mkdirSync(work);
  git(bare, ["init", "-q", "--bare", "-b", "main"]);
  git(work, ["init", "-q", "-b", "main"]);
  writeFileSync(join(work, "README.md"), "fixture\n");
  git(work, ["add", "README.md"]);
  git(work, ["commit", "-q", "-m", "initial"]);
  git(work, ["remote", "add", "origin", bare]);
  git(work, ["push", "-q", "origin", "main"]);
  // the identity the tool's own commits need, kept in the repository because the global config is ignored
  git(work, ["config", "user.name", "t"]);
  git(work, ["config", "user.email", "t@example.invalid"]);

  const remoteBranches = (): Map<string, string> => {
    const out = new Map<string, string>();
    const text = git(bare, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads"]);
    for (const line of text.split("\n").filter(Boolean)) {
      const [sha, ref] = line.split(" ") as [string, string];
      out.set(ref.replace(/^refs\/heads\//, ""), sha);
    }
    return out;
  };
  const remoteTags = (): string[] =>
    git(bare, ["for-each-ref", "--format=%(refname:short)", "refs/tags"])
      .split("\n")
      .filter(Boolean);

  return {
    root,
    bare,
    work,
    inWork: (...args) => git(work, args),
    remoteBranches,
    remoteTags,
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}

type AuthenticatedGitOptions = { token?: string; cwd?: string; disableHooks?: boolean };

/**
 * A stand-in for `$git` (src: @arkwarden/ci/gitAuth), which runs the real `git` against a local
 * remote. The real one talks https to GitHub with a token served through an askpass script, and
 * pins `protocol.file.allow=never`, so it cannot reach a bare repository on disk. What the push
 * tools decide, and so what the tests below check, is whether to call it, with which arguments,
 * and with hooks off or on. It keeps that: the same arguments reach a real git, hooks are
 * pinned off with `core.hooksPath=/dev/null` unless `disableHooks` is false, and a refusal is
 * an error carrying git's own message.
 */
export async function authenticatedGitStandIn(
  subcommand: string,
  args: string[],
  options: AuthenticatedGitOptions,
): Promise<{ stdout: string; stderr: string }> {
  const hooks = options.disableHooks === false ? [] : ["-c", "core.hooksPath=/dev/null"];
  try {
    const stdout = execFileSync(
      "git",
      ["-c", "protocol.file.allow=always", ...hooks, subcommand, ...args],
      {
        cwd: options.cwd ?? process.cwd(),
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return { stdout: stdout.trim(), stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stderr?: Buffer | string };
    throw new Error(
      `git ${subcommand} failed (exit ${e.status ?? "?"}): ${String(e.stderr ?? "").trim()}`,
    );
  }
}
