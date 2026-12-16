// The engine's own Terraform runs in the shell's sandbox: init, validate, plan, show and
// providers schema execute what the agent can write (providers, modules, data sources),
// so they get the shell's namespaces, seals, home and network allow-list, and are never
// run on the host from a CI runner that cannot sandbox them.
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cp = vi.hoisted(() => ({ spawn: vi.fn(), spawnSync: vi.fn() }));
/** every egress proxy the run started: its socket and the hosts it allows. */
const proxies = vi.hoisted(() => [] as Array<{ socketPath: string; hosts: readonly string[] }>);

vi.mock("@arkwarden/sandbox/egressProxy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@arkwarden/sandbox/egressProxy")>();
  return {
    ...actual,
    startEgressProxy: (opts: Parameters<typeof actual.startEgressProxy>[0]) => {
      proxies.push({ socketPath: opts.socketPath, hosts: [...opts.hosts] });
      return actual.startEgressProxy(opts);
    },
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: cp.spawn, spawnSync: cp.spawnSync };
});

// every sandbox program is "found" in /usr/bin: these tests are about the command line
vi.mock("@arkwarden/sandbox/trustedBinary", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@arkwarden/sandbox/trustedBinary")>();
  return { ...actual, trustedBinary: (name: string) => `/usr/bin/${name}` };
});

vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

class FakeProc extends EventEmitter {
  stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  pid: number | undefined = 4242;
  unref = vi.fn();
  kill = vi.fn(() => true);
}

async function load() {
  vi.resetModules();
  const network = await import("@arkwarden/sandbox/network");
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
  proxies.length = 0;
  tempDir = mkdtempSync(join(tmpdir(), "iw-tfsandbox-"));
  binDir = join(tempDir, "bin");
  mkdirSync(binDir);
  const fake = join(binDir, "terraform");
  writeFileSync(fake, "#!/bin/sh\n");
  chmodSync(fake, 0o755);
  vi.stubEnv("ARKWARDEN_TEMP_DIR", tempDir);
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
    expect(proxies).toHaveLength(1);
    expect(script).toContain(`'${proxies[0]?.socketPath}'`);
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

  it("gives it none of the federation variables, even ones the workflow allow-listed, and hides the token file", async () => {
    const names = [
      "ANTHROPIC_FEDERATION_RULE_ID",
      "ANTHROPIC_ORGANIZATION_ID",
      "ANTHROPIC_IDENTITY_TOKEN_FILE",
      "ANTHROPIC_SERVICE_ACCOUNT_ID",
      "ANTHROPIC_WORKSPACE_ID",
    ];
    const token = join(tempDir, "identity-token");
    writeFileSync(token, "x");
    for (const name of names)
      vi.stubEnv(name, name.endsWith("_FILE") ? token : "canary-federation");
    const { setEnvAllowlist } = await import("@arkwarden/core/secrets");
    setEnvAllowlist(names.join("\n"));
    try {
      probes({ unshare: 0, netns: 0 });
      const { network, subprocess } = await load();
      finishNext("ok");
      await subprocess.runTfAsync(["init"], "/work/repo");
      const { env, args } = spawned();
      for (const name of names) expect(env, name).not.toHaveProperty(name);
      expect(JSON.stringify(env)).not.toContain("canary-federation");
      expect(args.at(-1)).toContain(`--bind /dev/null '${token}'`);
      await network.resetShellNetwork();
    } finally {
      setEnvAllowlist("");
    }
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

describe("the GitHub hosts of init and plan", () => {
  const GITHUB_HOSTS = [
    "github.com",
    "api.github.com",
    "codeload.github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
  ];

  /** a root with one file, under the temp dir the sandbox is pointed at. */
  function root(main: string): string {
    const dir = join(tempDir, "root");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "main.tf"), main);
    return dir;
  }

  it("gives init no GitHub host when the tree names none, api.github.com least of all", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, subprocess } = await load();
    finishNext("ok");
    await subprocess.runTfAsync(["init"], root('resource "null_resource" "x" {}\n'));
    expect(proxies).toHaveLength(1);
    const hosts = proxies[0]?.hosts ?? [];
    expect(hosts).toContain("registry.terraform.io");
    expect(hosts).toContain("releases.hashicorp.com");
    for (const github of GITHUB_HOSTS) expect(hosts).not.toContain(github);
    await network.resetShellNetwork();
  });

  it("gives plan no GitHub host even one the repo allow-listed", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, subprocess } = await load();
    const { resolveShellNetwork } = await import("#app/mcp/allowListDefaults");
    network.configureShellNetwork(
      resolveShellNetwork("api.github.com, artifacts.corp.example.com", undefined).policy,
    );
    finishNext("{}");
    await subprocess.runTfAsync(
      ["plan", "-input=false"],
      root('resource "null_resource" "x" {}\n'),
      { AWS_ACCESS_KEY_ID: "AKIA" },
    );
    expect(proxies).toHaveLength(1);
    const hosts = proxies[0]?.hosts ?? [];
    expect(hosts).toContain("artifacts.corp.example.com");
    for (const github of GITHUB_HOSTS) expect(hosts).not.toContain(github);
    await network.resetShellNetwork();
  });

  it("gives init github.com, and only that, for a git:: module source, and plan no GitHub host", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, subprocess } = await load();
    const dir = root(
      'module "m" {\n  source = "git::https://github.com/acme/mod.git?ref=v1.0.0"\n}\n',
    );
    finishNext("ok");
    await subprocess.runTfAsync(["init"], dir);
    finishNext("{}");
    await subprocess.runTfAsync(["plan", "-input=false"], dir, { AWS_ACCESS_KEY_ID: "AKIA" });
    // the two commands get different lists, so each has its own proxy
    expect(proxies).toHaveLength(2);
    const initHosts = proxies[0]?.hosts ?? [];
    expect(initHosts).toContain("github.com");
    for (const github of GITHUB_HOSTS.filter((h) => h !== "github.com")) {
      expect(initHosts).not.toContain(github);
    }
    const planHosts = proxies[1]?.hosts ?? [];
    expect(planHosts).toContain("registry.terraform.io");
    for (const github of GITHUB_HOSTS) expect(planHosts).not.toContain(github);
    await network.resetShellNetwork();
  });

  it("gives the agent's shell the GitHub download hosts but neither github.com nor api.github.com", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, sandbox } = await load();
    finishNext("ok");
    await sandbox.runToolSandboxed("terraform", ["fmt"], "/work/repo", undefined, "shell", 1000);
    expect(proxies).toHaveLength(1);
    for (const github of GITHUB_HOSTS.filter(
      (h) => !["api.github.com", "github.com"].includes(h),
    )) {
      expect(proxies[0]?.hosts).toContain(github);
    }
    expect(proxies[0]?.hosts).not.toContain("github.com");
    expect(proxies[0]?.hosts).not.toContain("api.github.com");
    expect(proxies[0]?.hosts).not.toContain("pypi.org");
    await network.resetShellNetwork();
  });

  it("gives a tool that names its hosts exactly those, in a proxy of their own", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, sandbox } = await load();
    finishNext("{}");
    await sandbox.runToolSandboxed(
      "terraform",
      ["version"],
      "/work/repo",
      undefined,
      "shell",
      1000,
      false,
      undefined,
      ["pricing.api.infracost.io"],
    );
    expect(proxies).toHaveLength(1);
    expect(proxies[0]?.hosts).toEqual(["pricing.api.infracost.io"]);
    await network.resetShellNetwork();
  });

  it("gives the agent's shell github.com and pypi.org when the workflow restored them", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, sandbox } = await load();
    const { resolveShellNetwork } = await import("#app/mcp/allowListDefaults");
    network.configureShellNetwork(
      resolveShellNetwork(undefined, undefined, "github.com, pypi.org").policy,
    );
    finishNext("ok");
    await sandbox.runToolSandboxed("terraform", ["fmt"], "/work/repo", undefined, "shell", 1000);
    expect(proxies[0]?.hosts).toContain("github.com");
    expect(proxies[0]?.hosts).toContain("pypi.org");
    await network.resetShellNetwork();
  });

  it("keeps a GitHub host the repo itself allow-listed", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, subprocess } = await load();
    const { resolveShellNetwork } = await import("#app/mcp/allowListDefaults");
    network.configureShellNetwork(resolveShellNetwork("api.github.com", undefined).policy);
    finishNext("ok");
    await subprocess.runTfAsync(["init"], root('resource "null_resource" "x" {}\n'));
    expect(proxies[0]?.hosts).toContain("api.github.com");
    expect(proxies[0]?.hosts).not.toContain("github.com");
    await network.resetShellNetwork();
  });

  it("leaves shell_network: open as it is", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, subprocess } = await load();
    network.configureShellNetwork({ mode: "open", hosts: [] });
    finishNext("ok");
    await subprocess.runTfAsync(["init"], root('resource "null_resource" "x" {}\n'));
    expect(proxies).toHaveLength(0);
    expect(spawned().args.at(-1)).not.toContain("node:net");
    await network.resetShellNetwork();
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

/** the `device:inode` of a path, as the launcher's `stat -c %d:%i` prints it. */
const statId = (path: string) => {
  const st = lstatSync(path, { bigint: true });
  return `${st.dev}:${st.ino}`;
};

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
    expect(proxies[0]?.socketPath.startsWith(`${covered}/`)).toBe(true);
    await network.resetShellNetwork();
  });

  it("is bound to the one socket a proxied command may use, and the directory is covered", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, subprocess } = await load();
    finishNext("ok");
    await subprocess.runTfAsync(["init"], "/work/repo");
    const script = spawned().args.at(-1) ?? "";
    const dir = network.egressSocketDir();
    const bound = network.egressBoundSocketPath();
    const socket = proxies[0]?.socketPath ?? "";
    // the mountpoint is outside the covered directory, so the cover does not hide it
    expect(bound.startsWith(`${dir}/`)).toBe(false);
    const bind = `'/usr/bin/mount' -c --bind '${socket}' /dev/fd/9 || exit 125;`;
    const cover = `'/usr/bin/mount' -t tmpfs tmpfs '${dir}' || exit 125;`;
    expect(script).toContain(bind);
    expect(script).toContain(cover);
    // the socket is bound while it is still visible, then the directory is covered, both
    // before the command gets its own PATH back, so nothing it runs can undo either
    expect(script.indexOf(bind)).toBeLessThan(script.indexOf(cover));
    expect(script.indexOf(cover)).toBeLessThan(script.indexOf("SANDBOX_PATH:-"));
    // the mountpoint is where the sandboxed user can write: checked as a plain file first, then
    // opened once (read-write, so a FIFO swapped in does not block root), checked through that
    // handle (never a link, and the very file the handle is on), and the bind is made onto the
    // handle, so a swap of the path after the check cannot move it
    const open = `exec 9<'${bound}' || exit 125;`;
    const pre = `[ -f '${bound}' ] && [ ! -L '${bound}' ] || exit 125;`;
    const guard = `[ ! -L '${bound}' ] && [ '${bound}' -ef /dev/fd/9 ] && [ -f /dev/fd/9 ] || exit 125;`;
    expect(script).toContain(pre);
    expect(script).toContain(open);
    expect(script).toContain(guard);
    expect(script.indexOf(pre)).toBeLessThan(script.indexOf(open));
    expect(script.indexOf(open)).toBeLessThan(script.indexOf(guard));
    expect(script.indexOf(guard)).toBeLessThan(script.indexOf(bind));
    // and the handle must be the very file the run made, the socket the one the run's proxy
    // listens on, before the bind; and the mountpoint must serve that socket after it
    const mountpointId = `[ "$('/usr/bin/stat' -L -c %d:%i /dev/fd/9)" = '${statId(bound)}' ] || exit 125;`;
    const socketId = `[ ! -L '${socket}' ] && [ -S '${socket}' ] && [ "$('/usr/bin/stat' -c %d:%i '${socket}')" = '${statId(socket)}' ] || exit 125;`;
    const served = `[ "$('/usr/bin/stat' -L -c %d:%i '${bound}')" = '${statId(socket)}' ] || exit 125;`;
    for (const line of [mountpointId, socketId, served]) expect(script).toContain(line);
    expect(script.indexOf(guard)).toBeLessThan(script.indexOf(mountpointId));
    expect(script.indexOf(mountpointId)).toBeLessThan(script.indexOf(socketId));
    expect(script.indexOf(socketId)).toBeLessThan(script.indexOf(bind));
    expect(script.indexOf(bind)).toBeLessThan(script.indexOf(served));
    expect(script.indexOf(served)).toBeLessThan(script.indexOf(cover));
    expect(script).not.toContain(`' '${bound}' || exit 125;`);
    // the relay connects to the bound path, never to the socket in the covered directory
    expect(script).toContain(` 3128 '${bound}' `);
    expect(script).not.toContain(` 3128 '${socket}' `);
    await network.resetShellNetwork();
  });

  it("gives each command only its own proxy: init's is not plan's, and plan cannot reach init's", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, subprocess } = await load();
    const dir = join(tempDir, "root");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "main.tf"),
      'module "m" {\n  source = "git::https://github.com/acme/mod.git?ref=v1.0.0"\n}\n',
    );
    finishNext("ok");
    await subprocess.runTfAsync(["init"], dir);
    finishNext("{}");
    await subprocess.runTfAsync(["plan", "-input=false"], dir);
    expect(proxies).toHaveLength(2);
    const bound = network.egressBoundSocketPath();
    const covered = network.egressSocketDir();
    for (const [index, proxy] of proxies.entries()) {
      const script = spawned(index).args.at(-1) ?? "";
      expect(script).toContain(`exec 9<'${bound}' || exit 125;`);
      expect(script).toContain(`-c --bind '${proxy.socketPath}' /dev/fd/9 || exit 125;`);
      expect(script).toContain(`-t tmpfs tmpfs '${covered}' || exit 125;`);
      // never the other proxy's socket: it is not bound anywhere
      for (const other of proxies) {
        if (other !== proxy) expect(script).not.toContain(other.socketPath);
      }
    }
    await network.resetShellNetwork();
  });

  it("is bound and covered the same way when the sandbox runs through sudo", async () => {
    probes({ unshare: 1, sudo: 0, netns: 0 });
    const { network, subprocess } = await load();
    finishNext("ok");
    await subprocess.runTfAsync(["init"], "/work/repo");
    const call = spawned();
    expect(call.cmd).toBe("/usr/bin/sudo");
    const script = call.args.at(-1) ?? "";
    const dir = network.egressSocketDir();
    const bound = network.egressBoundSocketPath();
    const bind = `-c --bind '${proxies[0]?.socketPath}' /dev/fd/9 || exit 125;`;
    expect(script).toContain(bind);
    expect(script).toContain(`-t tmpfs tmpfs '${dir}' || exit 125;`);
    // as root, before the privilege drop, and the relay (started as the user) uses the bound path
    expect(script.indexOf(bind)).toBeLessThan(script.indexOf("setpriv"));
    expect(script).toContain(`' -e `);
    expect(script).toContain(` 3128 '${bound}' `);
    await network.resetShellNetwork();
  });

  it("is covered, with nothing bound, for a command that has no route", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, subprocess } = await load();
    finishNext("{}");
    await subprocess.runTfAsync(["validate"], "/work/repo");
    const script = spawned().args.at(-1) ?? "";
    expect(script).toContain(
      `'/usr/bin/mount' -t tmpfs tmpfs '${network.egressSocketDir()}' || exit 125;`,
    );
    expect(script).not.toContain(`' '${network.egressBoundSocketPath()}' || exit 125;`);
    expect(script).not.toContain(network.egressBoundSocketPath());
    await network.resetShellNetwork();
  });

  it("is a mountpoint made before any command starts, next to the directory", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network } = await load();
    const dir = network.egressSocketDir();
    const bound = network.egressBoundSocketPath();
    expect(statSync(bound).isFile()).toBe(true);
    // owner-only, and asking again names the same file rather than making another
    expect(statSync(bound).mode & 0o777).toBe(0o600);
    expect(network.egressBoundSocketPath()).toBe(bound);
    expect(network.egressSocketDir()).toBe(dir);
    // the identity the launcher holds the opened handle to is the file the run made
    expect(network.egressBoundIdentity()).toBe(statId(bound));
    expect(dirname(bound)).toBe(dirname(dir));
    // the run holds the mountpoint open, so its inode is not freed (and handed to another file) when the path is unlinked
    rmSync(bound);
    const other = join(dirname(bound), "other-file");
    writeFileSync(other, "");
    expect(statId(other)).not.toBe(network.egressBoundIdentity());
    rmSync(other);
    await network.resetShellNetwork();
    expect(existsSync(bound)).toBe(false);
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

describe("a program given on stdin", () => {
  it("runs by its path in a namespace with no route, with the bytes on a pipe it then closes", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, sandbox } = await load();
    const proc = finishNext("flowchart TB");
    const bytes = new TextEncoder().encode("export {};");
    const result = await sandbox.runToolSandboxed(
      process.execPath,
      ["--input-type=module", "-", "graph", "g.json"],
      "/work/repo",
      undefined,
      "none",
      1000,
      false,
      bytes,
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("flowchart TB");
    const [, , options] = cp.spawn.mock.calls[0] as [string, string[], { stdio: unknown[] }];
    expect(options.stdio).toEqual(["pipe", "pipe", "pipe"]);
    expect(proc.stdin.end).toHaveBeenCalledWith(bytes);
    const call = spawned();
    expect(call.args).toContain("--net");
    expect(call.args.at(-1)).toContain(`'${process.execPath}' '--input-type=module' '-'`);
    await network.resetShellNetwork();
  });

  it("leaves stdin empty for a command that has no input", async () => {
    probes({ unshare: 0, netns: 0 });
    const { network, sandbox } = await load();
    const proc = finishNext("{}");
    await sandbox.runToolSandboxed("terraform", ["version"], "/work/repo", undefined, "none", 1000);
    const [, , options] = cp.spawn.mock.calls[0] as [string, string[], { stdio: unknown[] }];
    expect(options.stdio[0]).toBe("ignore");
    expect(proc.stdin.end).not.toHaveBeenCalled();
    await network.resetShellNetwork();
  });

  it("reports a program that is not there as missing", async () => {
    probes({ unshare: 0, netns: 0 });
    const { sandbox } = await load();
    const result = await sandbox.runToolSandboxed(
      join(tempDir, "no-such-node"),
      [],
      "/work/repo",
      undefined,
      "none",
      1000,
    );
    expect(result.missing).toBe(true);
    expect(cp.spawn).not.toHaveBeenCalled();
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
