import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  engineProgram,
  findBinaryOutsideRoots,
  findTrustedBinary,
  isRootControlled,
  requireTrustedBinary,
  TRUSTED_DIRS,
  TRUSTED_PATH,
  type TrustProbe,
} from "#app/utils/trustedBinary";

// The real thing trusts directories root owns. A test cannot be root, so it builds a tree
// owned by whoever runs it and says that owner is the one to trust; what the checks then
// have to catch is a directory or file that someone ELSE (or everyone) may write. Above
// the test's own directory (/tmp, /) the host's real answer is not the point, so those
// are taken to be in order.
const me = process.getuid?.() ?? 0;

let work: string;
let probe: TrustProbe;

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "iw-trusted-")));
  chmodSync(work, 0o755);
  const root = work;
  probe = {
    rootUid: me,
    stat: (path) =>
      path.startsWith(root)
        ? statSync(path)
        : { uid: me, mode: 0o755, isFile: () => false, isDirectory: () => true },
  };
});
afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

function program(dir: string, name: string, mode = 0o755): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, "#!/bin/sh\nexit 0\n");
  chmodSync(file, mode);
  return file;
}

describe("the standard trusted directories", () => {
  it("are root-owned system directories and nothing under /usr/local or a home", () => {
    expect(TRUSTED_DIRS).toEqual(["/usr/sbin", "/usr/bin", "/sbin", "/bin"]);
    expect(TRUSTED_PATH).toBe("/usr/sbin:/usr/bin:/sbin:/bin");
  });
});

describe("findTrustedBinary", () => {
  it("finds a program in a directory that only its owner can change", () => {
    const dir = join(work, "bin");
    const file = program(dir, "sudo");
    chmodSync(dir, 0o755);
    expect(findTrustedBinary("sudo", { dirs: [dir], probe })).toBe(file);
  });

  it("skips a world-writable directory, even when its program is in order", () => {
    const planted = join(work, "usr-local-bin");
    program(planted, "sudo");
    chmodSync(planted, 0o777);
    expect(findTrustedBinary("sudo", { dirs: [planted], probe })).toBeUndefined();
  });

  it("skips a group-writable directory", () => {
    const dir = join(work, "shared");
    program(dir, "unshare");
    chmodSync(dir, 0o775);
    expect(findTrustedBinary("unshare", { dirs: [dir], probe })).toBeUndefined();
  });

  it("skips a program anyone else may write", () => {
    const dir = join(work, "bin");
    program(dir, "setpriv", 0o777);
    chmodSync(dir, 0o755);
    expect(findTrustedBinary("setpriv", { dirs: [dir], probe })).toBeUndefined();
  });

  it("skips a directory whose parent is writable, because that directory could be renamed away", () => {
    const parent = join(work, "writable-parent");
    mkdirSync(parent);
    const dir = join(parent, "bin");
    program(dir, "mount");
    chmodSync(dir, 0o755);
    chmodSync(parent, 0o777);
    expect(findTrustedBinary("mount", { dirs: [dir], probe })).toBeUndefined();
  });

  it("skips a program owned by someone else", () => {
    const dir = join(work, "bin");
    program(dir, "umount");
    chmodSync(dir, 0o755);
    // as far as the check is concerned root is a different user than the file's owner
    expect(
      findTrustedBinary("umount", { dirs: [dir], probe: { rootUid: me + 1 } }),
    ).toBeUndefined();
  });

  it("skips a file that is not executable, and a directory with the name", () => {
    const dir = join(work, "bin");
    program(dir, "env", 0o644);
    mkdirSync(join(dir, "bash"));
    chmodSync(dir, 0o755);
    expect(findTrustedBinary("env", { dirs: [dir], probe })).toBeUndefined();
    expect(findTrustedBinary("bash", { dirs: [dir], probe })).toBeUndefined();
  });

  it("takes the first trusted directory that has the program, passing over a planted one before it", () => {
    const planted = join(work, "a-planted");
    program(planted, "sudo");
    chmodSync(planted, 0o777);
    const real = join(work, "b-real");
    const file = program(real, "sudo");
    chmodSync(real, 0o755);
    expect(findTrustedBinary("sudo", { dirs: [planted, real], probe })).toBe(file);
  });

  it("follows a symlink to a program that is itself in order, and returns the name that was looked up", () => {
    const dir = join(work, "bin");
    const target = program(join(work, "libexec"), "busybox");
    chmodSync(join(work, "libexec"), 0o755);
    mkdirSync(dir, { recursive: true });
    symlinkSync(target, join(dir, "unshare"));
    chmodSync(dir, 0o755);
    expect(findTrustedBinary("unshare", { dirs: [dir], probe })).toBe(join(dir, "unshare"));
  });

  it("refuses a symlink into a directory anyone can write", () => {
    const open = join(work, "open");
    const target = program(open, "evil");
    chmodSync(open, 0o777);
    const dir = join(work, "bin");
    mkdirSync(dir);
    symlinkSync(target, join(dir, "sudo"));
    chmodSync(dir, 0o755);
    expect(findTrustedBinary("sudo", { dirs: [dir], probe })).toBeUndefined();
  });

  it.each(["", ".", "..", "../sudo", "bin/sudo", "/usr/bin/sudo"])(
    "does not take %j as a program name",
    (name) => {
      expect(findTrustedBinary(name, { dirs: [work], probe })).toBeUndefined();
    },
  );

  it("finds nothing for a program that is not there", () => {
    expect(findTrustedBinary("no-such-program-here", { dirs: [work], probe })).toBeUndefined();
  });
});

describe("isRootControlled", () => {
  it("is false for a path that does not exist", () => {
    expect(isRootControlled(join(work, "missing"), probe)).toBe(false);
  });

  it("is true for a directory only the trusted owner can change, and false once anyone can", () => {
    const dir = join(work, "closed");
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    expect(isRootControlled(dir, probe)).toBe(true);
    chmodSync(dir, 0o777);
    expect(isRootControlled(dir, probe)).toBe(false);
  });

  it("is false when any ancestor can be written by others", () => {
    const outer = join(work, "outer");
    const inner = join(outer, "inner");
    mkdirSync(inner, { recursive: true });
    chmodSync(inner, 0o755);
    chmodSync(outer, 0o775);
    expect(isRootControlled(inner, probe)).toBe(false);
  });
});

describe("the programs a shell on this machine would actually use", () => {
  it("resolves bash in a standard directory, or nothing", () => {
    const bash = findTrustedBinary("bash");
    if (bash !== undefined) {
      expect(TRUSTED_DIRS.some((dir) => bash.startsWith(`${dir}/`))).toBe(true);
    }
  });
});

describe("requireTrustedBinary", () => {
  it("names the program it could not find, and does not fall back to PATH", () => {
    expect(() => requireTrustedBinary("no-such-program-here")).toThrow(
      /no-such-program-here was not found in a root-owned directory/,
    );
  });
});

describe("findBinaryOutsideRoots", () => {
  function tool(dir: string, name: string): string {
    return program(dir, name);
  }

  it("passes over a PATH entry inside the checkout and takes the real one after it", () => {
    const repo = join(work, "repo");
    const planted = join(repo, "node_modules", ".bin");
    tool(planted, "terraform");
    const real = tool(join(work, "tools"), "terraform");
    const path = `${planted}:${join(work, "tools")}`;
    expect(findBinaryOutsideRoots("terraform", path, [repo], probe)).toBe(real);
  });

  it("passes over a relative entry, an entry that holds a root, and a program that links into a root", () => {
    const repo = join(work, "repo2");
    mkdirSync(repo, { recursive: true });
    const inside = tool(join(repo, "bin"), "conftest");
    const linkDir = join(work, "links");
    mkdirSync(linkDir);
    symlinkSync(inside, join(linkDir, "conftest"));
    expect(
      findBinaryOutsideRoots("conftest", `bin:${work}:${linkDir}`, [repo], probe),
    ).toBeUndefined();
  });

  it("finds nothing when no entry outside the roots has the program", () => {
    expect(findBinaryOutsideRoots("terraform", undefined, [work], probe)).toBeUndefined();
    expect(findBinaryOutsideRoots("../terraform", work, [], probe)).toBeUndefined();
  });
});

// The real file system, as a CI run sees it: a PATH whose first entry is inside the checkout.
describe.skipIf(process.platform === "win32")("engineProgram", () => {
  let checkout: string;
  let outside: string;
  const plant = (dir: string, name: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  };

  beforeEach(() => {
    checkout = realpathSync(mkdtempSync(join(tmpdir(), "iw-engine-checkout-")));
    outside = realpathSync(mkdtempSync(join(tmpdir(), "iw-engine-tools-")));
    vi.stubEnv("GITHUB_ACTIONS", "true");
    vi.stubEnv("GITHUB_WORKSPACE", checkout);
    vi.stubEnv(
      "PATH",
      [join(checkout, "node_modules", ".bin"), outside, ...TRUSTED_DIRS].join(":"),
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(checkout, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("runs the root-owned copy, not one planted earlier on PATH inside the checkout", () => {
    plant(join(checkout, "node_modules", ".bin"), "sh");
    const resolved = engineProgram("sh");
    expect(resolved.startsWith("/")).toBe(true);
    expect(resolved.startsWith(checkout)).toBe(false);
  });

  it("takes a workflow-installed tool from a PATH entry outside the checkout", () => {
    plant(join(checkout, "node_modules", ".bin"), "iw-engine-tool-a");
    plant(outside, "iw-engine-tool-a");
    expect(engineProgram("iw-engine-tool-a")).toBe(join(outside, "iw-engine-tool-a"));
  });

  it("refuses a program whose only copy is inside the checkout", () => {
    plant(join(checkout, "node_modules", ".bin"), "iw-engine-tool-b");
    expect(() => engineProgram("iw-engine-tool-b")).toThrow(/only inside the checkout/);
  });

  it("leaves a program that is not installed as the bare name, so the spawn fails with ENOENT", () => {
    expect(engineProgram("iw-engine-tool-c")).toBe("iw-engine-tool-c");
  });

  it("keeps the bare name off CI", () => {
    vi.stubEnv("GITHUB_ACTIONS", "");
    vi.stubEnv("CI", "");
    plant(join(checkout, "node_modules", ".bin"), "iw-engine-tool-d");
    expect(engineProgram("iw-engine-tool-d")).toBe("iw-engine-tool-d");
  });
});
