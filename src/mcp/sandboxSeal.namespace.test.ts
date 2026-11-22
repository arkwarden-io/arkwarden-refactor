// The seal against a real mount namespace. Every other test of the sandbox reads the
// script it builds or mocks `spawn`; this one runs it with `sudo unshare`, the way a
// GitHub-hosted runner does, and checks what the sandboxed command can and cannot write:
// `.git`, the harness's write policy and the runner's home, by a relative path and by an
// absolute one, from the repository root, from a subdirectory and from the run's temp dir.
//
// It needs passwordless `sudo` with `unshare`, `setpriv` and `mount` in root-owned
// directories (a hosted runner has them). Without them it is skipped, and only then.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shellEnv } from "#app/mcp/shellEnv";
import { findTrustedBinary } from "#app/utils/trustedBinary";

/** can this machine start the real sandbox: `sudo -n unshare` with the privilege drop? */
function realSandboxAvailable(): boolean {
  const [sudo, unshare, setpriv] = ["sudo", "unshare", "setpriv"].map((name) =>
    findTrustedBinary(name),
  );
  if (!sudo || !unshare || !setpriv) return false;
  if (!["bash", "mount", "umount", "env"].every((name) => findTrustedBinary(name))) return false;
  const { uid, gid } = userInfo();
  try {
    const probe = spawnSync(
      sudo,
      [
        "-n",
        unshare,
        "--pid",
        "--fork",
        "--mount-proc",
        setpriv,
        `--reuid=${uid}`,
        `--regid=${gid}`,
        "--clear-groups",
        "--no-new-privs",
        "--",
        "true",
      ],
      { timeout: 10_000, stdio: "ignore", env: {} },
    );
    return probe.status === 0;
  } catch {
    return false;
  }
}

const available = realSandboxAvailable();

let base: string;
let repo: string;
let temp: string;
let policy: string;

beforeEach(() => {
  // the runner's home, with the checkout and the run's temp dir under it as on a hosted runner
  base = realpathSync(mkdtempSync(join(tmpdir(), "iw-ns-")));
  repo = join(base, "work", "repo");
  temp = join(base, "work", "_temp");
  mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
  mkdirSync(join(repo, "sub"), { recursive: true });
  mkdirSync(temp, { recursive: true });
  writeFileSync(join(repo, ".git", "config"), "[core]\n");
  policy = join(temp, "infraweaver-write-policy.json");
  writeFileSync(policy, '{"allow":[]}\n');
  vi.stubEnv("CI", "true");
  vi.stubEnv("HOME", base);
  vi.stubEnv("GITHUB_WORKSPACE", repo);
  vi.stubEnv("INFRAWEAVER_TEMP_DIR", temp);
  vi.stubEnv("RUNNER_TEMP", temp);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

async function runInSandbox(command: string, cwd: string): Promise<string> {
  vi.resetModules();
  const network = await import("#app/mcp/shellNetwork");
  network.configureShellNetwork({ mode: "open", hosts: [] });
  const shell = await import("#app/mcp/shell");
  expect(shell.getSandboxMethod()).not.toBe("none");
  const result = await shell.runSandboxed({
    command,
    env: shellEnv("restricted"),
    cwd,
    timeout: 30_000,
  });
  expect(result.spawnError).toBeUndefined();
  return result.output;
}

describe.skipIf(!available)("the seal in a real mount namespace", () => {
  it("refuses a write to .git by a relative path and by an absolute one", async () => {
    const out = await runInSandbox(
      `echo planted > .git/x; echo "relative=$?"; ` +
        `echo planted > .git/hooks/pre-commit; echo "hook=$?"; ` +
        `echo planted >> .git/config; echo "config=$?"; ` +
        `echo planted > '${repo}/.git/y'; echo "absolute=$?"`,
      repo,
    );
    for (const key of ["relative", "hook", "config", "absolute"]) {
      expect(out, key).toMatch(new RegExp(`${key}=[1-9]`));
    }
    expect(existsSync(join(repo, ".git", "x"))).toBe(false);
    expect(existsSync(join(repo, ".git", "y"))).toBe(false);
    expect(existsSync(join(repo, ".git", "hooks", "pre-commit"))).toBe(false);
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).toBe("[core]\n");
  });

  it("refuses it from a subdirectory too, through a relative path that climbs", async () => {
    const out = await runInSandbox(`echo planted > ../.git/z; echo "climb=$?"`, join(repo, "sub"));
    expect(out).toMatch(/climb=[1-9]/);
    expect(existsSync(join(repo, ".git", "z"))).toBe(false);
  });

  it("refuses a relative write to the harness's write policy from the run's temp dir", async () => {
    const out = await runInSandbox(
      `echo planted >> infraweaver-write-policy.json; echo "policy=$?"`,
      temp,
    );
    expect(out).toMatch(/policy=[1-9]/);
    expect(readFileSync(policy, "utf8")).toBe('{"allow":[]}\n');
  });

  it("leaves the checkout and the temp dir writable, by both kinds of path", async () => {
    const out = await runInSandbox(
      `echo ok > ok.txt; echo "rel=$?"; echo ok > '${temp}/out.txt'; echo "abs=$?"`,
      repo,
    );
    expect(out).toMatch(/rel=0/);
    expect(out).toMatch(/abs=0/);
    expect(readFileSync(join(repo, "ok.txt"), "utf8")).toBe("ok\n");
    expect(readFileSync(join(temp, "out.txt"), "utf8")).toBe("ok\n");
  });

  it("gives the shell a home of its own and keeps the runner's home read-only", async () => {
    const out = await runInSandbox(
      `echo "home=$HOME"; ` +
        `echo planted > "$HOME/.gitconfig"; echo "own=$?"; ` +
        `echo planted > '${base}/.gitconfig'; echo "runner=$?"; ` +
        `mkdir '${base}/.local'; echo "mkdir=$?"`,
      repo,
    );
    expect(out).toContain(`home=${join(temp, "shell-home")}`);
    expect(out).toMatch(/own=0/);
    expect(readFileSync(join(temp, "shell-home", ".gitconfig"), "utf8")).toBe("planted\n");
    expect(out).toMatch(/runner=[1-9]/);
    expect(out).toMatch(/mkdir=[1-9]/);
    expect(existsSync(join(base, ".gitconfig"))).toBe(false);
    expect(existsSync(join(base, ".local"))).toBe(false);
  });
});
