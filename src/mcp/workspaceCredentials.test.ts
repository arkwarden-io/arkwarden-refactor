import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  credentialHideCommands,
  credentialPointerPaths,
  isCredentialPointerName,
} from "#app/mcp/sandboxHost";
import {
  CREDENTIAL_POINTER_VARS,
  credentialCover,
  findCredentialFiles,
  resetCredentialRecord,
} from "#app/mcp/workspaceCredentials";

const MOUNT = "/usr/bin/mount";

let root: string;
let repo: string;
let temp: string;

beforeEach(() => {
  resetCredentialRecord();
  root = mkdtempSync(join(tmpdir(), "ws-creds-"));
  repo = join(root, "work", "repo");
  temp = join(root, "work", "_temp");
  mkdirSync(repo, { recursive: true });
  mkdirSync(temp, { recursive: true });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const covers = (script: string, path: string, kind: "file" | "dir"): boolean =>
  script.includes(
    kind === "file"
      ? `'${MOUNT}' --bind /dev/null '${path}'`
      : `'${MOUNT}' -t tmpfs -o ro tmpfs '${path}'`,
  );

describe("findCredentialFiles", () => {
  it("finds the credential file names in a workspace, a few levels down", () => {
    mkdirSync(join(repo, "infra", "env"), { recursive: true });
    const names = [
      join(repo, "gha-creds-abc123.json"),
      join(repo, "infra", "application_default_credentials.json"),
      join(repo, "infra", "env", ".git-credentials"),
      join(temp, "git-credentials-1234.config"),
    ];
    for (const file of names) writeFileSync(file, "secret");
    writeFileSync(join(repo, "main.tf"), "");
    writeFileSync(join(repo, "creds.json"), "");
    expect(findCredentialFiles([repo, temp]).sort()).toEqual([...names].sort());
  });

  it("finds a file at any depth, in node_modules too, but does not enter .git", () => {
    const deep = join(repo, "a", "b", "c", "d", "e");
    const modules = join(repo, "node_modules", "pkg", ".cache");
    mkdirSync(deep, { recursive: true });
    mkdirSync(modules, { recursive: true });
    mkdirSync(join(repo, ".git", "x"), { recursive: true });
    writeFileSync(join(deep, "gha-creds-1.json"), "");
    writeFileSync(join(modules, "gha-creds-2.json"), "");
    writeFileSync(join(repo, ".git", "x", "gha-creds-3.json"), "");
    expect(findCredentialFiles([repo]).sort()).toEqual([
      join(deep, "gha-creds-1.json"),
      join(modules, "gha-creds-2.json"),
    ]);
  });

  it("ignores a root that does not exist and one that is not absolute", () => {
    expect(findCredentialFiles([join(root, "missing"), "relative"])).toEqual([]);
  });

  it("refuses to go on when a directory cannot be listed", () => {
    const probe = {
      readdir: () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      },
    };
    expect(() => findCredentialFiles([repo], probe)).toThrow(/refusing to start/);
  });
});

describe("credentialPointerPaths", () => {
  it("reads the files and directories the environment points at, splitting KUBECONFIG", () => {
    const env = {
      GOOGLE_APPLICATION_CREDENTIALS: "/w/gcp.json",
      AWS_SHARED_CREDENTIALS_FILE: "/w/aws/creds",
      AZURE_CONFIG_DIR: "/w/az",
      KUBECONFIG: "/w/k1:/w/k2",
      DOCKER_CONFIG: "relative",
      AWS_CONFIG_FILE: "/",
    };
    expect(credentialPointerPaths(env).sort()).toEqual([
      "/w/aws/creds",
      "/w/az",
      "/w/gcp.json",
      "/w/k1",
      "/w/k2",
    ]);
  });

  it("hides the Anthropic federation token file the action keeps fresh", () => {
    expect(
      credentialPointerPaths({ ANTHROPIC_IDENTITY_TOKEN_FILE: "/runner/temp/wif/identity-token" }),
    ).toEqual(["/runner/temp/wif/identity-token"]);
    expect(isCredentialPointerName("ANTHROPIC_IDENTITY_TOKEN_FILE")).toBe(true);
  });

  it("names every variable it reads as one the shell's environment drops", () => {
    for (const name of CREDENTIAL_POINTER_VARS) expect(isCredentialPointerName(name)).toBe(true);
    expect(isCredentialPointerName("google_application_credentials")).toBe(true);
    expect(isCredentialPointerName("GOOGLE_PROJECT")).toBe(false);
    expect(isCredentialPointerName("AWS_REGION")).toBe(false);
  });
});

describe("credentialHideCommands", () => {
  it("covers a gha-creds file in the workspace with /dev/null", () => {
    const creds = join(repo, "gha-creds-1f2e3d.json");
    writeFileSync(creds, "{}");
    const script = credentialHideCommands({}, [repo, temp], MOUNT);
    expect(covers(script, creds, "file")).toBe(true);
    expect(script).toContain(`[ ! -e '${creds}' ] ||`);
    // each directory above it is a mount point of its own, before the cover, so none can be renamed
    for (const dir of [join(root, "work"), repo]) {
      expect(script).toContain(`'${MOUNT}' --rbind '${dir}' '${dir}'`);
      expect(script.indexOf(`--rbind '${dir}'`)).toBeLessThan(script.indexOf("--bind /dev/null"));
    }
  });

  it("covers the files the environment points at, wherever they are, and the directories with a tmpfs", () => {
    const outside = join(root, "elsewhere");
    mkdirSync(join(outside, "azure"), { recursive: true });
    const gcp = join(outside, "key.json");
    const aws = join(temp, "aws-credentials");
    const token = join(temp, "web-identity-token");
    for (const file of [gcp, aws, token]) writeFileSync(file, "x");
    const env = {
      GOOGLE_APPLICATION_CREDENTIALS: gcp,
      AWS_SHARED_CREDENTIALS_FILE: aws,
      AWS_WEB_IDENTITY_TOKEN_FILE: token,
      AZURE_CONFIG_DIR: join(outside, "azure"),
      RUNNER_TEMP: temp,
    };
    const script = credentialHideCommands(env, [repo, temp], MOUNT);
    for (const file of [gcp, aws, token]) expect(covers(script, file, "file")).toBe(true);
    expect(covers(script, join(outside, "azure"), "dir")).toBe(true);
  });

  it("also looks in $RUNNER_TEMP when the agent's temp dir is elsewhere", () => {
    const runnerTemp = join(root, "runner_temp");
    mkdirSync(runnerTemp);
    const creds = join(runnerTemp, "gha-creds-9.json");
    writeFileSync(creds, "{}");
    const script = credentialHideCommands({ RUNNER_TEMP: runnerTemp }, [repo], MOUNT);
    expect(covers(script, creds, "file")).toBe(true);
  });

  it("covers the real file when the path is a symlink", () => {
    const real = join(root, "real.json");
    writeFileSync(real, "{}");
    const link = join(repo, "gha-creds-link.json");
    symlinkSync(real, link);
    const script = credentialHideCommands({}, [repo], MOUNT);
    expect(covers(script, real, "file")).toBe(true);
    expect(script).not.toContain(link);
  });

  it("skips paths that do not exist and says nothing when there is nothing to hide", () => {
    const env = { GOOGLE_APPLICATION_CREDENTIALS: join(root, "gone.json") };
    expect(credentialHideCommands(env, [repo, temp], MOUNT)).toBe("");
  });

  it("leaves a directory that is, or holds, a workspace alone, since covering it would hide the checkout", () => {
    const env = { DOCKER_CONFIG: repo, GH_CONFIG_DIR: join(root, "work") };
    expect(credentialHideCommands(env, [repo, temp], MOUNT)).toBe("");
  });

  it("ends the launch with status 125 when a cover does not take", () => {
    writeFileSync(join(repo, "gha-creds-x.json"), "{}");
    const script = credentialHideCommands({}, [repo], MOUNT);
    expect(script).toContain("could not hide");
    expect(script).toContain("so the shell was not started");
    expect(script).toContain("exit 125");
  });

  describe("a file the shell moved between two launches", () => {
    it("is covered where it went when it kept its name, deeper or inside node_modules", () => {
      const creds = join(repo, "gha-creds-1.json");
      writeFileSync(creds, "{}");
      credentialHideCommands({}, [repo, temp], MOUNT);

      const deep = join(repo, "a", "b", "c", "d");
      mkdirSync(deep, { recursive: true });
      renameSync(creds, join(deep, "gha-creds-1.json"));
      expect(credentialHideCommands({}, [repo, temp], MOUNT)).toContain(
        `--bind /dev/null '${join(deep, "gha-creds-1.json")}'`,
      );

      const modules = join(repo, "node_modules", "x");
      mkdirSync(modules, { recursive: true });
      renameSync(join(deep, "gha-creds-1.json"), join(modules, "gha-creds-1.json"));
      expect(credentialHideCommands({}, [repo, temp], MOUNT)).toContain(
        `--bind /dev/null '${join(modules, "gha-creds-1.json")}'`,
      );
    });

    it("ends the launch when it was renamed, moved out of the roots or removed", () => {
      const creds = join(repo, "gha-creds-1.json");
      writeFileSync(creds, "{}");
      credentialHideCommands({}, [repo, temp], MOUNT);

      renameSync(creds, join(repo, "notes.txt"));
      expect(() => credentialHideCommands({}, [repo, temp], MOUNT)).toThrow(/gone/);
      renameSync(join(repo, "notes.txt"), join(root, "gha-creds-1.json"));
      expect(() => credentialHideCommands({}, [repo, temp], MOUNT)).toThrow(/gone/);
    });

    it("ends the launch when another file took its place", () => {
      const creds = join(repo, "gha-creds-1.json");
      writeFileSync(creds, "{}");
      credentialHideCommands({}, [repo, temp], MOUNT);
      // written before the first is removed, so the inode cannot be reused
      writeFileSync(join(repo, "other"), "{}");
      renameSync(join(repo, "other"), creds);
      expect(() => credentialHideCommands({}, [repo, temp], MOUNT)).toThrow(/no longer the file/);
    });

    it("keeps covering a pointed-at file that was recorded, wherever the variable points later", () => {
      const key = join(root, "key.json");
      writeFileSync(key, "{}");
      credentialHideCommands({ GOOGLE_APPLICATION_CREDENTIALS: key }, [repo, temp], MOUNT);
      const later = credentialHideCommands({}, [repo, temp], MOUNT);
      expect(covers(later, key, "file")).toBe(true);
    });
  });
});

describe("credentialCover", () => {
  it("reads and covers the file a host pointer names, which a cover without it leaves alone", () => {
    const token = join(temp, "agent-identity-token");
    writeFileSync(token, "x");
    const env = { MY_AGENT_TOKEN_FILE: token };
    expect(credentialCover([]).credentialPointerPaths(env)).toEqual([]);
    expect(
      covers(credentialCover([]).credentialHideCommands(env, [repo], MOUNT), token, "file"),
    ).toBe(false);
    resetCredentialRecord();
    const cover = credentialCover(["MY_AGENT_TOKEN_FILE"]);
    expect(cover.credentialPointerPaths(env)).toEqual([token]);
    expect(covers(cover.credentialHideCommands(env, [repo], MOUNT), token, "file")).toBe(true);
  });

  it("covers a host pointer's directory with a tmpfs, like the generic ones", () => {
    const dir = join(root, "agent-config");
    mkdirSync(dir);
    const script = credentialCover(["MY_AGENT_CONFIG_DIR"]).credentialHideCommands(
      { MY_AGENT_CONFIG_DIR: dir },
      [repo],
      MOUNT,
    );
    expect(covers(script, dir, "dir")).toBe(true);
  });

  it("names a host pointer whole and case-insensitively, and keeps every generic one", () => {
    const cover = credentialCover(["MY_AGENT_TOKEN_FILE"]);
    expect(cover.isCredentialPointerName("MY_AGENT_TOKEN_FILE")).toBe(true);
    expect(cover.isCredentialPointerName("my_agent_token_file")).toBe(true);
    expect(cover.isCredentialPointerName("MY_AGENT_TOKEN_FILE_PATH")).toBe(false);
    expect(cover.isCredentialPointerName("MY_AGENT")).toBe(false);
    const bare = credentialCover([]);
    expect(bare.isCredentialPointerName("MY_AGENT_TOKEN_FILE")).toBe(false);
    for (const name of CREDENTIAL_POINTER_VARS) {
      expect(bare.isCredentialPointerName(name), name).toBe(true);
      expect(cover.isCredentialPointerName(name.toLowerCase()), name).toBe(true);
    }
  });

  it("still reads every generic pointer when the host adds its own", () => {
    const gcp = join(root, "key.json");
    const token = join(root, "token");
    const cover = credentialCover(["MY_AGENT_TOKEN_FILE"]);
    expect(
      cover.credentialPointerPaths({
        GOOGLE_APPLICATION_CREDENTIALS: gcp,
        MY_AGENT_TOKEN_FILE: token,
        KUBECONFIG: "/w/k1:/w/k2",
      }),
    ).toEqual([gcp, "/w/k1", "/w/k2", token]);
  });

  it("takes the host's list as it was when it was made", () => {
    const pointers = ["MY_AGENT_TOKEN_FILE"];
    const cover = credentialCover(pointers);
    pointers.length = 0;
    pointers.push("SOMETHING_ELSE");
    expect(cover.isCredentialPointerName("MY_AGENT_TOKEN_FILE")).toBe(true);
    expect(cover.isCredentialPointerName("SOMETHING_ELSE")).toBe(false);
    expect(
      cover.credentialPointerPaths({ MY_AGENT_TOKEN_FILE: "/t/a", SOMETHING_ELSE: "/t/b" }),
    ).toEqual(["/t/a"]);
  });

  it("is what this Action binds: the federation token file on top of the generic list", () => {
    const env = { ANTHROPIC_IDENTITY_TOKEN_FILE: "/r/t", ANTHROPIC_ORGANIZATION_ID: "/r/o" };
    expect(credentialPointerPaths(env)).toEqual(["/r/t"]);
    expect(credentialCover([]).credentialPointerPaths(env)).toEqual([]);
    expect(isCredentialPointerName("ANTHROPIC_ORGANIZATION_ID")).toBe(false);
  });
});
