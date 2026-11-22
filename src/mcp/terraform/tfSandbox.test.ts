// The engine's own Terraform runs in the shell's sandbox: init, validate, plan, show and
// providers schema execute what the agent can write (providers, modules, data sources),
// so they get the shell's namespaces, seals, home and network allow-list, and are never
// run on the host from a CI runner that cannot sandbox them.
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cp = vi.hoisted(() => ({ spawn: vi.fn(), spawnSync: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: cp.spawn, spawnSync: cp.spawnSync };
});

// every sandbox program is "found" in /usr/bin: these tests are about the command line
vi.mock("#app/utils/trustedBinary", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/utils/trustedBinary")>();
  return { ...actual, trustedBinary: (name: string) => `/usr/bin/${name}` };
});

vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

class FakeProc extends EventEmitter {
  stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  pid: number | undefined = 4242;
  unref = vi.fn();
  kill = vi.fn(() => true);
}

async function load() {
  vi.resetModules();
  const network = await import("#app/mcp/shellNetwork");
  const subprocess = await import("#app/mcp/terraform/subprocess");
  const sandbox = await import("#app/mcp/terraform/tfSandbox");
  const egress = await import("#app/mcp/terraform/scannerEgress");
  return { network, subprocess, sandbox, egress };
}

/** the sandbox probes: unshare works for a non-root user, a network namespace works. */
function probes(opts: { unshare: number; sudo?: number; netns: number }) {
  cp.spawnSync.mockImplementation((cmd: string, args: string[]) => {
    if (cmd === "git") return { status: 0, stdout: "/work/repo\n" };
    if (args.includes("--net")) return { status: opts.netns };
    if (cmd === "/usr/bin/unshare") return { status: opts.unshare };
    if (cmd === "/usr/bin/sudo") return { status: opts.sudo ?? 1 };
    return { status: 0 };
  });
}

/** drive the next spawned child to its end with `stdout`. */
function finishNext(stdout: string, code = 0): FakeProc {
  const proc = new FakeProc();
  cp.spawn.mockReturnValue(proc);
  setImmediate(() => {
    proc.stdout.emit("data", Buffer.from(stdout));
    proc.emit("exit", code);
    proc.emit("close", code);
  });
  return proc;
}

type Spawned = { cmd: string; args: string[]; env: Record<string, string> };

function spawned(index = 0): Spawned {
  const [cmd, args, opts] = cp.spawn.mock.calls[index] as [
    string,
    string[],
    { env: Record<string, string> },
  ];
  return { cmd, args, env: opts.env };
}

let tempDir: string;
let binDir: string;

beforeEach(() => {
  vi.resetAllMocks();
  tempDir = mkdtempSync(join(tmpdir(), "iw-tfsandbox-"));
  binDir = join(tempDir, "bin");
  mkdirSync(binDir);
  const fake = join(binDir, "terraform");
  writeFileSync(fake, "#!/bin/sh\n");
  chmodSync(fake, 0o755);
  vi.stubEnv("INFRAWEAVER_TEMP_DIR", tempDir);
  vi.stubEnv("CI", "true");
  vi.stubEnv("GITHUB_WORKSPACE", "/work/repo");
  vi.stubEnv("PATH", `${binDir}:/usr/bin:/bin`);
  vi.stubEnv("HOME", "/home/runner");
  vi.stubEnv("GITHUB_TOKEN", "ghs_runner_secret");
  vi.stubEnv("NODE_AUTH_TOKEN", "npm_runner_secret");
  vi.stubEnv("TF_PLUGIN_CACHE_DIR", "/home/runner/.terraform.d/plugin-cache");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

describe("terraform init in CI", () => {
  it("runs in the shell's namespaces, with its network allow-list, never on the host", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, subprocess } = await load();
    finishNext("Terraform has been successfully initialized!");
    const result = await subprocess.runTfAsync(["init", "-input=false"], "/work/repo/infra", {
      TF_TOKEN_app_terraform_io: "registry-token",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("successfully initialized");

    const call = spawned();
    // the sandbox's own launcher, not terraform itself
    expect(call.cmd).toBe("/usr/bin/unshare");
    expect(call.args.slice(0, 5)).toEqual([
      "--pid",
      "--fork",
      "--mount-proc",
      "--net",
      "/usr/bin/bash",
    ]);
    const script = call.args.at(-1) ?? "";
    // a relay to the egress proxy, and the seals the shell has
    expect(script).toContain("node:net");
    expect(script).toContain(`'${network.egressSocketPath()}'`);
    expect(script).toContain("/work/repo/.git");
    // the command, quoted, last
    expect(script.endsWith("'terraform' 'init' '-input=false'")).toBe(true);
    // the tools reach the network through the proxy only
    expect(call.env.HTTPS_PROXY).toBe("http://127.0.0.1:3128");
    await network.resetShellNetwork();
  });

  it("gives it a home and a plugin cache of its own and none of the runner's secrets", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, subprocess } = await load();
    finishNext("ok");
    await subprocess.runTfAsync(["init"], "/work/repo", {
      TF_TOKEN_app_terraform_io: "registry-token",
    });
    const { env } = spawned();
    expect(env.HOME).toBe(join(tempDir, "shell-home"));
    expect(env.TF_PLUGIN_CACHE_DIR?.startsWith(join(tempDir, "shell-home"))).toBe(true);
    expect(env.TF_PLUGIN_CACHE_DIR).not.toContain("/home/runner");
    // what the caller named for the registry and module sources goes in; nothing else secret does
    expect(env.TF_TOKEN_app_terraform_io).toBe("registry-token");
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.NODE_AUTH_TOKEN).toBeUndefined();
    await network.resetShellNetwork();
  });

  it("is refused, and starts nothing, where the runner has no sandbox to give", async () => {
    probes({ unshare: 1, sudo: 1, netns: 1 });
    const { subprocess } = await load();
    const result = await subprocess.runTfAsync(["init"], "/work/repo");
    expect(result.refused).toBe(true);
    expect(result.status).toBe(-1);
    expect(result.stderr).toContain("cannot sandbox it");
    expect(result.stderr).toContain("tools_network: terraform=open");
    expect(cp.spawn).not.toHaveBeenCalled();
  });

  it("is refused when the sandbox exists but cannot give it a network namespace", async () => {
    probes({ unshare: 0, netns: 1 });
    const { subprocess } = await load();
    const result = await subprocess.runTfAsync(["init"], "/work/repo");
    expect(result.refused).toBe(true);
    expect(result.stderr).toContain("network namespace");
    expect(cp.spawn).not.toHaveBeenCalled();
  });
});

describe("the commands that need no network", () => {
  it.each([["validate"], ["show"], ["providers"]])(
    "runs %s in a namespace with no route out, and no relay",
    async (sub) => {
      probes({ unshare: 0, netns: 0 });
      const { network, subprocess } = await load();
      finishNext("{}");
      await subprocess.runTfAsync(
        sub === "providers" ? [sub, "schema", "-json"] : [sub],
        "/work/repo",
      );
      const call = spawned();
      expect(call.args).toContain("--net");
      const script = call.args.at(-1) ?? "";
      expect(script).toContain("ip link set lo up");
      expect(script).not.toContain("node:net");
      expect(call.env.HTTPS_PROXY).toBeUndefined();
      // no proxy was started for it
      expect(network.egressSocketPath()).toBeUndefined();
    },
  );

  it("reads `providers lock` as a command that fetches", async () => {
    const { sandbox } = await load();
    expect(sandbox.sandboxNetworkFor(["providers", "lock"])).toBe("shell");
    expect(sandbox.sandboxNetworkFor(["providers", "schema", "-json"])).toBe("none");
    expect(sandbox.sandboxNetworkFor(["validate", "-json"])).toBe("none");
    expect(sandbox.sandboxNetworkFor(["plan", "-input=false"])).toBe("shell");
    expect(sandbox.sandboxNetworkFor(["init"])).toBe("shell");
  });
});

describe("the egress proxy's socket", () => {
  it("is covered with an empty filesystem for a command that has no route, which a unix socket would cross", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, subprocess } = await load();
    finishNext("{}");
    await subprocess.runTfAsync(["validate"], "/work/repo");
    const script = spawned().args.at(-1) ?? "";
    const dir = network.egressSocketDir();
    expect(dir.startsWith(tempDir)).toBe(true);
    expect(script).toContain(`'/usr/bin/mount' -t tmpfs tmpfs '${dir}' || exit 125;`);
    // before the command gets its own PATH back, so nothing it runs can undo the cover first
    expect(script.indexOf(`-t tmpfs tmpfs '${dir}`)).toBeLessThan(script.indexOf("SANDBOX_PATH:-"));
    await network.resetShellNetwork();
  });

  it("is the same directory the proxy later listens in, made before any command starts", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, subprocess } = await load();
    finishNext("{}");
    await subprocess.runTfAsync(["validate"], "/work/repo");
    const covered = network.egressSocketDir();
    finishNext("ok");
    await subprocess.runTfAsync(["init"], "/work/repo");
    expect(network.egressSocketPath()?.startsWith(`${covered}/`)).toBe(true);
    await network.resetShellNetwork();
  });

  it("is left alone for a command that has the proxy as its route", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, subprocess } = await load();
    finishNext("ok");
    await subprocess.runTfAsync(["init"], "/work/repo");
    expect(spawned().args.at(-1)).not.toContain(`-t tmpfs tmpfs '${network.egressSocketDir()}`);
    await network.resetShellNetwork();
  });
});

describe("a tool that is not Terraform", () => {
  it("runs in the sandbox with the shell's environment and no Terraform plugin cache", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, sandbox } = await load();
    finishNext("{}");
    const result = await sandbox.runToolSandboxed(
      "terraform",
      ["version"],
      "/work/repo",
      { PYTHONUTF8: "1" },
      "none",
      1000,
    );
    expect(result.status).toBe(0);
    const { env, args } = spawned();
    expect(args).toContain("--net");
    expect(env.PYTHONUTF8).toBe("1");
    expect(env.HOME).toBe(join(tempDir, "shell-home"));
    expect(env.TF_PLUGIN_CACHE_DIR).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    await network.resetShellNetwork();
  });
});

describe("what stays on the host", () => {
  it("runs fmt directly: it never loads a provider", async () => {
    probes({ unshare: 0, netns: 0 });
    const { subprocess } = await load();
    finishNext("main.tf");
    await subprocess.runTfAsync(["fmt", "-check"], "/work/repo");
    expect(spawned().cmd).toBe("terraform");
  });

  it("runs everything directly when the workflow set tools_network to open", async () => {
    probes({ unshare: 0, netns: 0 });
    const { subprocess, sandbox, egress } = await load();
    sandbox.configureTerraformSandbox(egress.parseToolsNetwork("allowlist,terraform=open"));
    finishNext("ok");
    await subprocess.runTfAsync(["init"], "/work/repo");
    expect(spawned().cmd).toBe("terraform");
  });

  it("runs directly outside CI, as the shell does", async () => {
    vi.stubEnv("CI", "false");
    probes({ unshare: 1, netns: 1 });
    const { subprocess } = await load();
    finishNext("ok");
    await subprocess.runTfAsync(["init"], "/work/repo");
    expect(spawned().cmd).toBe("terraform");
  });

  it("is on unless the input says open, and an unset input is the allow-list", async () => {
    const { sandbox, egress } = await load();
    expect(sandbox.terraformSandboxed()).toBe(true);
    sandbox.configureTerraformSandbox(egress.parseToolsNetwork(undefined));
    expect(sandbox.terraformSandboxed()).toBe(true);
    sandbox.configureTerraformSandbox(egress.parseToolsNetwork("open"));
    expect(sandbox.terraformSandboxed()).toBe(false);
    sandbox.configureTerraformSandbox(egress.parseToolsNetwork("deny"));
    expect(sandbox.terraformSandboxed()).toBe(true);
  });
});

describe("results", () => {
  it("reports a binary that is not installed as missing, so the caller skips", async () => {
    probes({ unshare: 0, netns: 0 });
    vi.stubEnv("PATH", "/nonexistent");
    const { subprocess } = await load();
    const result = await subprocess.runTfAsync(["validate"], "/work/repo");
    expect(result.missing).toBe(true);
    expect(cp.spawn).not.toHaveBeenCalled();
  });

  it("returns the exit status and the streams of a command that failed", async () => {
    probes({ unshare: 0, netns: 0 });
    const { subprocess } = await load();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    setImmediate(() => {
      proc.stdout.emit("data", Buffer.from('{"valid":false}'));
      proc.stderr.emit("data", Buffer.from("Error: bad"));
      proc.emit("exit", 1);
    });
    const result = await subprocess.runTfAsync(["validate", "-json"], "/work/repo");
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('{"valid":false}');
    expect(result.stderr).toBe("Error: bad");
  });
});

describe("providers schema, which is blocking", () => {
  it("runs in the sandbox with no network", async () => {
    probes({ unshare: 0, netns: 0 });
    cp.spawnSync.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "git") return { status: 0, stdout: "/work/repo\n" };
      if (args.includes("--net") && args.at(-1)?.includes("providers")) {
        return { status: 0, stdout: '{"provider_schemas":{}}', stderr: "" };
      }
      if (args.includes("--net")) return { status: 0 };
      return { status: 0 };
    });
    const { sandbox } = await load();
    const result = sandbox.runTerraformSandboxedSync(
      "terraform",
      ["providers", "schema", "-json"],
      "/work/repo",
      1000,
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("provider_schemas");
    const call = cp.spawnSync.mock.calls.find(([, args]) =>
      (args as string[]).at(-1)?.includes("'providers'"),
    );
    expect(call).toBeDefined();
    expect(((call?.[1] ?? []) as string[]).at(-1)).toContain(
      "'terraform' 'providers' 'schema' '-json'",
    );
  });

  it("is refused where there is no sandbox", async () => {
    probes({ unshare: 1, sudo: 1, netns: 1 });
    const { sandbox } = await load();
    expect(sandbox.terraformRoute(["providers", "schema", "-json"]).kind).toBe("refused");
    const result = sandbox.runTerraformSandboxedSync(
      "terraform",
      ["providers", "schema"],
      "/",
      1000,
    );
    expect(result.refused).toBe(true);
    expect(cp.spawn).not.toHaveBeenCalled();
  });
});
