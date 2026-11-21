import { execFileSync } from "node:child_process";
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
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkOutDetached,
  relativeToPrefix,
  scanPrefix,
  scanPrefixOrNull,
  toPosixRepoPath,
} from "#app/mcp/terraform/gitScope";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf-8",
  }).trim();

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "iw-gitscope-"));
  dirs.push(dir);
  return dir;
};

/** A repository whose `infra/prod` directory holds `main.tf` at two different contents. */
function repo(): { root: string; sub: string; first: string } {
  const root = scratch();
  const sub = join(root, "infra", "prod");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, "main.tf"), "# first\n");
  git(root, "init", "-q", "-b", "main");
  git(root, "add", ".");
  git(root, "commit", "-qm", "first");
  const first = git(root, "rev-parse", "HEAD");
  writeFileSync(join(sub, "main.tf"), "# second\n");
  git(root, "commit", "-qam", "second");
  return { root, sub, first };
}

describe("toPosixRepoPath", () => {
  it("turns backslashes into slashes and drops one leading ./", () => {
    expect(toPosixRepoPath("infra\\prod\\main.tf")).toBe("infra/prod/main.tf");
    expect(toPosixRepoPath("./main.tf")).toBe("main.tf");
    expect(toPosixRepoPath(".\\main.tf")).toBe("main.tf");
    expect(toPosixRepoPath("main.tf")).toBe("main.tf");
  });
});

describe("relativeToPrefix", () => {
  it("re-bases a path inside the scan directory and drops one outside it", () => {
    expect(relativeToPrefix("infra/prod/main.tf", "infra/prod/")).toBe("main.tf");
    expect(relativeToPrefix("infra/prod/mod/a.tf", "infra/prod/")).toBe("mod/a.tf");
    expect(relativeToPrefix("infra/dev/main.tf", "infra/prod/")).toBeNull();
    expect(relativeToPrefix("main.tf", "infra/prod/")).toBeNull();
  });

  it("does not mistake a sibling that shares the directory name's start", () => {
    expect(relativeToPrefix("infra/prod-old/main.tf", "infra/prod/")).toBeNull();
  });

  it("keeps everything at the repository root, where the prefix is empty", () => {
    expect(relativeToPrefix("infra/prod/main.tf", "")).toBe("infra/prod/main.tf");
  });

  it("normalises separators and a leading ./ before comparing", () => {
    expect(relativeToPrefix("infra\\prod\\main.tf", "infra/prod/")).toBe("main.tf");
    expect(relativeToPrefix("./infra/prod/main.tf", "infra/prod/")).toBe("main.tf");
  });
});

describe("scanPrefix", () => {
  it("is the directory's path from the repository root, with a trailing slash", () => {
    const { root, sub } = repo();
    expect(scanPrefix(sub)).toBe("infra/prod/");
    expect(scanPrefixOrNull(sub)).toBe("infra/prod/");
    expect(scanPrefix(root)).toBe("");
    expect(scanPrefixOrNull(root)).toBe("");
  });

  it("is null, or the root, where git cannot place the directory", () => {
    const outside = scratch();
    expect(scanPrefixOrNull(outside)).toBeNull();
    expect(scanPrefix(outside)).toBe("");
  });
});

describe("checkOutDetached", () => {
  it("checks the ref out under tmp and gives the scan directory inside it", async () => {
    const { root, sub, first } = repo();
    const tmp = scratch();

    const tree = await checkOutDetached({ cwd: sub, ref: first, tmp, label: "probe" });

    expect(tree).not.toBeNull();
    if (!tree) return;
    expect(tree.prefix).toBe("infra/prod/");
    expect(tree.root.startsWith(tmp)).toBe(true);
    expect(tree.root).toContain("probe-");
    expect(tree.cwd).toBe(join(tree.root, "infra/prod/"));
    // the ref's content, not the checkout's
    expect(readFileSync(join(tree.cwd, "main.tf"), "utf-8")).toBe("# first\n");
    expect(readFileSync(join(sub, "main.tf"), "utf-8")).toBe("# second\n");
    expect(git(root, "worktree", "list").split("\n")).toHaveLength(2);

    tree.close();
    expect(existsSync(tree.root)).toBe(false);
    expect(git(root, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("uses the root itself as the scan directory at the repository root", async () => {
    const { root, first } = repo();
    const tree = await checkOutDetached({ cwd: root, ref: first, tmp: scratch(), label: "probe" });
    expect(tree?.cwd).toBe(tree?.root);
    tree?.close();
  });

  it("is null, and leaves no directory behind, when the ref does not resolve", async () => {
    const { sub } = repo();
    const tmp = scratch();
    expect(
      await checkOutDetached({ cwd: sub, ref: "no-such-ref", tmp, label: "probe" }),
    ).toBeNull();
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("gives two checkouts of the same ref different directories", async () => {
    const { sub, first } = repo();
    const tmp = scratch();
    const a = await checkOutDetached({ cwd: sub, ref: first, tmp, label: "probe" });
    const b = await checkOutDetached({ cwd: sub, ref: first, tmp, label: "probe" });
    expect(a?.root).not.toBe(b?.root);
    a?.close();
    b?.close();
  });
});
