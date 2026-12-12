import { spawnSync } from "node:child_process";
import { resolveEnv } from "@arkwarden/core/secrets";
import { beforeEach, describe, expect, it } from "vitest";
import {
  detectNetns,
  egressIsolationOf,
  type NetnsHost,
  netnsCommand,
  resetScannerNetns,
  scannerSpawn,
} from "#app/mcp/terraform/scannerNetns";

type Call = { cmd: string; args: string[] };

/** a Linux CI host whose probes answer from `answer` (by wrapper). */
function host(
  over: Partial<NetnsHost> = {},
  answer: (call: Call) => number | null = () => 0,
): { host: NetnsHost; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    host: {
      platform: "linux",
      ci: true,
      uid: 1001,
      gid: 118,
      dockerHost: undefined,
      status: (cmd, args) => {
        calls.push({ cmd, args });
        return answer({ cmd, args });
      },
      ...over,
    },
  };
}

const bySudo = (c: Call) => c.cmd === "sudo";

describe("detectNetns", () => {
  it("never probes off Linux — Windows and macOS keep today's behaviour", () => {
    for (const platform of ["win32", "darwin"] as const) {
      const h = host({ platform });
      expect(detectNetns(h.host)).toEqual({ method: "none" });
      expect(h.calls).toEqual([]);
    }
  });

  it("never offers root the namespace: root owns what runs outside it", () => {
    const h = host({ uid: 0, gid: 0 });
    expect(detectNetns(h.host)).toEqual({ method: "none" });
    expect(h.calls).toEqual([]);
  });

  it("prefers sudo in CI, carrying the identity setpriv drops back to", () => {
    const h = host();
    expect(detectNetns(h.host)).toEqual({ method: "sudo", uid: 1001, gid: 118 });
    expect(h.calls).toHaveLength(1);
  });

  it("probes the exact wrapper a scanner gets, with the socket check as its command", () => {
    const h = host();
    detectNetns(h.host);
    const probe = h.calls[0]!;
    expect(probe.cmd).toBe("sudo");
    const argv = probe.args;
    // the drop: no supplementary groups (the docker group), no regaining privilege.
    expect(argv.slice(0, 10)).toEqual([
      "-n",
      "unshare",
      "--net",
      "--",
      "setpriv",
      "--reuid=1001",
      "--regid=118",
      "--clear-groups",
      "--no-new-privs",
      "--",
    ]);
    const sh = argv.indexOf("/bin/sh");
    expect(argv.slice(sh + 1, sh + 2)).toEqual(["-c"]);
    expect(argv).toContain("/var/run/docker.sock");
  });

  it("checks rootless and DOCKER_HOST sockets too — the user owns those outright", () => {
    const h = host({ dockerHost: "unix:///home/runner/.docker/run/docker.sock" });
    detectNetns(h.host);
    const argv = h.calls[0]!.args;
    expect(argv).toContain("/run/user/1001/docker.sock");
    expect(argv).toContain("/run/user/1001/podman/podman.sock");
    expect(argv).toContain("/home/runner/.docker/run/docker.sock");
  });

  it("checks no path for a DOCKER_HOST that is not a unix socket", () => {
    const h = host({ dockerHost: "tcp://10.0.0.5:2375" });
    detectNetns(h.host);
    const argv = h.calls[0]!.args;
    expect(argv.some((a) => a.includes("10.0.0.5"))).toBe(false);
  });

  it("never probes when this process's uid or gid cannot be told", () => {
    for (const ids of [{ uid: undefined }, { gid: undefined }]) {
      const h = host(ids);
      expect(detectNetns(h.host)).toEqual({ method: "none" });
      expect(h.calls).toEqual([]);
    }
  });

  it("falls back to an unprivileged user namespace when sudo is unavailable", () => {
    const h = host({}, (c) => (bySudo(c) ? 1 : 0));
    expect(detectNetns(h.host)).toEqual({ method: "userns" });
    expect(h.calls.map((c) => c.cmd)).toEqual(["sudo", "unshare"]);
    expect(h.calls[1]!.args.slice(0, 4)).toEqual(["--user", "--map-root-user", "--net", "--"]);
  });

  it("does not try sudo outside CI", () => {
    const h = host({ ci: false });
    expect(detectNetns(h.host)).toEqual({ method: "userns" });
    expect(h.calls.some(bySudo)).toBe(false);
  });

  it("rejects a namespace a reachable runtime socket could route around", () => {
    // exit 3 = the probe shell, under the scanner's own credentials, could
    // write a container-runtime socket (`docker run --network host …`).
    const h = host({}, () => 3);
    expect(detectNetns(h.host)).toEqual({ method: "none" });
  });

  it("degrades to none when user namespaces are blocked and there is no sudo (e.g. AppArmor)", () => {
    const h = host({}, () => 1);
    expect(detectNetns(h.host)).toEqual({ method: "none" });
    const failedToStart = host({}, () => null);
    expect(detectNetns(failedToStart.host)).toEqual({ method: "none" });
  });
});

describe("netnsCommand", () => {
  it("userns: the scanner itself after unshare, env inherited through spawn", () => {
    expect(netnsCommand({ method: "userns" }, "/usr/bin/checkov", ["-d", "."], {})).toEqual({
      cmd: "unshare",
      args: ["--user", "--map-root-user", "--net", "--", "/usr/bin/checkov", "-d", "."],
    });
  });

  it("sudo: re-states the env after the drop and bounds the run with an inner timeout", () => {
    const { cmd, args } = netnsCommand(
      { method: "sudo", uid: 1001, gid: 118 },
      "/usr/local/bin/tflint",
      ["--format", "json"],
      { PATH: "/usr/bin", HOME: "/home/runner", UNSET: undefined },
    );
    expect(cmd).toBe("sudo");
    const envAt = args.indexOf("env");
    // env comes AFTER setpriv: nothing past the drop runs as root.
    expect(envAt).toBeGreaterThan(args.indexOf("--no-new-privs"));
    expect(args.slice(envAt)).toEqual([
      "env",
      "-i",
      "PATH=/usr/bin",
      "HOME=/home/runner",
      "timeout",
      "--kill-after=5",
      "300s",
      "/usr/local/bin/tflint",
      "--format",
      "json",
    ]);
  });
});

describe("scannerSpawn / egressIsolationOf", () => {
  const DENY = { HTTPS_PROXY: "http://127.0.0.1:9" };
  const which = (cmd: string) => `/opt/bin/${cmd}`;

  beforeEach(() => resetScannerNetns());

  it("wraps a denied invocation that needs no network, and records kernel", () => {
    resetScannerNetns({ netns: { method: "userns" }, which });
    const spawn = scannerSpawn("checkov", ["-d", "."], DENY, false);
    expect(spawn.cmd).toBe("unshare");
    expect(spawn.args.slice(-3)).toEqual(["/opt/bin/checkov", "-d", "."]);
    expect(egressIsolationOf("checkov")).toBe("kernel");
  });

  it("leaves an invocation that needs a route alone, and records partial", () => {
    resetScannerNetns({ netns: { method: "userns" }, which });
    expect(scannerSpawn("trivy", ["config", "."], DENY, true)).toEqual({
      cmd: "trivy",
      args: ["config", "."],
    });
    expect(egressIsolationOf("trivy")).toBe("partial");
  });

  it("records partial when the host has no namespace", () => {
    resetScannerNetns({ netns: { method: "none" }, which });
    expect(scannerSpawn("checkov", ["-d", "."], DENY, false).cmd).toBe("checkov");
    expect(egressIsolationOf("checkov")).toBe("partial");
  });

  it("is sticky: one execution outside the namespace makes the tool partial for the process", () => {
    // tflint --init needs GitHub, so it runs outside; the scan after it runs
    // inside — but the binary already had a route this process.
    resetScannerNetns({ netns: { method: "userns" }, which });
    scannerSpawn("tflint", ["--init"], DENY, true);
    expect(scannerSpawn("tflint", ["--format", "json"], DENY, false).cmd).toBe("unshare");
    expect(egressIsolationOf("tflint")).toBe("partial");
  });

  it("an open-policy run counts as an execution outside", () => {
    resetScannerNetns({ netns: { method: "userns" }, which });
    expect(scannerSpawn("checkov", ["-d", "."], null, false).cmd).toBe("checkov");
    scannerSpawn("checkov", ["-d", "."], DENY, false);
    expect(egressIsolationOf("checkov")).toBe("partial");
  });

  it("spawns an absent binary bare, so ENOENT still reads as 'not installed'", () => {
    resetScannerNetns({ netns: { method: "userns" }, which: () => null });
    expect(scannerSpawn("checkov", ["-d", "."], DENY, false)).toEqual({
      cmd: "checkov",
      args: ["-d", "."],
    });
  });

  it("never probes the host for an open policy", () => {
    // no pin: a probe here would spawn real processes.
    expect(scannerSpawn("trivy", ["config", "."], null, false).cmd).toBe("trivy");
  });
});

// The mechanism itself, on a real Linux kernel (the repo's CI runners). A fresh
// network namespace lists only a loopback in /proc/net/dev, which is per-netns.
// Skips where the host grants no namespace — that degrade is the unit tests' job.
describe.runIf(process.platform === "linux")("real network namespace (Linux only)", () => {
  it("a wrapped command sees no interface but loopback", (ctx) => {
    resetScannerNetns();
    const spawn = scannerSpawn("cat", ["/proc/net/dev"], {}, false);
    if (egressIsolationOf("cat") !== "kernel" || spawn.cmd === "cat") ctx.skip();
    const r = spawnSync(spawn.cmd, spawn.args, {
      encoding: "utf-8",
      env: resolveEnv({}) as NodeJS.ProcessEnv,
      timeout: 10_000,
    });
    expect(r.status, r.stderr).toBe(0);
    const interfaces = r.stdout
      .split("\n")
      .slice(2)
      .map((line) => line.split(":")[0]?.trim())
      .filter(Boolean);
    expect(interfaces).toEqual(["lo"]);
    resetScannerNetns();
  });
});
