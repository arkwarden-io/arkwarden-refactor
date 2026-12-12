/**
 * Kernel-level egress isolation for denied scanners: the upgrade over the
 * env-level proxy overlay in `scannerEgress.ts`.
 *
 * THE MECHANISM. A denied scanner invocation that needs no network runs inside a
 * fresh network namespace — no interface but a loopback that is down — so its
 * sockets have no route anywhere, whatever the binary does with proxy
 * variables. Two ways in, probed once per process:
 *
 *   - `sudo` (CI only, mirroring the agent shell sandbox): root creates the
 *     namespace, then `setpriv` drops straight back to this user with NO
 *     supplementary groups and `no_new_privs`. Clearing the groups is what keeps
 *     a `docker`-group runner's `/var/run/docker.sock` (`docker run --network
 *     host …`) from being a way out; `no_new_privs` keeps `sudo` from being one.
 *   - `userns`: an unprivileged user namespace owning the network namespace.
 *     Supplementary groups cannot be dropped there, so it is used only when the
 *     probe finds no container-runtime socket this identity could reach.
 *
 * The probe runs the exact wrapper a scanner will get, with a socket check as
 * the command, so "works" means works under the real credentials. Anything else
 * — not Linux, running as root, user namespaces blocked (e.g. by AppArmor), no
 * passwordless sudo, a reachable runtime socket — degrades to the env overlay
 * alone and the outcome says `partial`. Never an error: the overlay is the
 * documented fallback, not a failure.
 *
 * WHAT GOES IN. Only invocations that need no network: the version probe, the
 * tflint scan and the checkov scan. trivy's misconfiguration checks bundle, the
 * ruleset fetch of `tflint --init`, checkov's external-module download and any
 * operator `allow=` host (the input promises every denied tool can reach it)
 * all need a route, so those keep the overlay.
 *
 * HONESTY. A tool's recorded isolation is the weakest execution of its binary
 * this process: one run outside the namespace (an `--init`, an open-policy
 * scan, a probe on a host without namespaces) makes every later outcome for it
 * `partial`. `kernel` means the scanner's own processes could not reach a
 * network. It does not mean the scanner could not leave something behind for a
 * process OUTSIDE the namespace to act on later — a file a later workflow step
 * executes, or a user-owned service it can talk to over a filesystem socket.
 * Root is never offered the namespace, because root owns every such file.
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";
import { resolveEnv } from "@arkwarden/core/secrets";
import { SUBPROCESS_TIMEOUT_MS } from "#app/mcp/terraform/subprocess";
import { log } from "#app/utils/cli";
import { isCiRun, runnerEnv } from "#app/utils/processEnv";
import { engineProgram } from "#app/utils/trustedBinary";

/** The egress bound a scanner outcome ran under, when its policy was deny. */
export type EgressIsolation = "kernel" | "partial";

export type Netns =
  | { method: "none" }
  | { method: "userns" }
  | { method: "sudo"; uid: number; gid: number };

const NONE: Netns = { method: "none" };

/** What detection needs from the host — injected so the decision is testable anywhere. */
export interface NetnsHost {
  platform: NodeJS.Platform;
  ci: boolean;
  uid: number | undefined;
  gid: number | undefined;
  /** `DOCKER_HOST`, whose `unix://` path is one more socket to check. */
  dockerHost: string | undefined;
  /** run a command to completion; its exit status, or null when it could not start. */
  status: (cmd: string, args: string[]) => number | null;
}

// Sockets whose daemon would open a connection on the scanner's behalf from
// outside the namespace. Absent paths are fine: the check only fails on one
// that exists AND is writable by the scanner's identity.
const RUNTIME_SOCKETS = [
  "/var/run/docker.sock",
  "/run/docker.sock",
  "/var/run/podman/podman.sock",
  "/run/podman/podman.sock",
  "/run/containerd/containerd.sock",
  "/var/run/crio/crio.sock",
];

/** exit status the probe script uses for "a runtime socket is reachable". */
const RELAY_REACHABLE = 3;

// `[ -w ]` is evaluated by the probe's own shell, inside the wrapper, so it sees
// the credentials a scanner will actually have (the sudo path's cleared groups,
// the userns path's retained ones) rather than this process's.
const RELAY_CHECK = `for s in "$@"; do if [ -S "$s" ] && [ -w "$s" ]; then exit ${RELAY_REACHABLE}; fi; done; exit 0`;

function runtimeSockets(uid: number, dockerHost: string | undefined): string[] {
  const sockets = [
    ...RUNTIME_SOCKETS,
    // rootless daemons listen on a socket the user owns outright.
    `/run/user/${uid}/docker.sock`,
    `/run/user/${uid}/podman/podman.sock`,
  ];
  if (dockerHost?.startsWith("unix://")) sockets.push(dockerHost.slice("unix://".length));
  return sockets;
}

/**
 * The argv that runs `absCmd` inside the namespace. `env` is what the scanner
 * would otherwise have been spawned with: the userns path inherits it through
 * `spawn`, but sudo resets the environment, so that path re-states it with
 * `env -i` after the privilege drop (on the command line, as the agent shell's
 * sudo path does — the restricted env carries no secrets unless the operator
 * allowlisted one). The sudo path also enforces the timeout INSIDE, as this
 * user: the process it leaves behind descends from a root-owned `sudo`, which
 * the unprivileged parent may not be able to signal. Every program is named as
 * {@link engineProgram} resolves it: on CI an absolute path, so neither this
 * process's PATH nor sudo's `secure_path` (which lists the runner's world-writable
 * `/usr/local/bin`) picks a planted copy.
 */
export function netnsCommand(
  netns: Exclude<Netns, { method: "none" }>,
  absCmd: string,
  args: string[],
  env: Record<string, string | undefined>,
): { cmd: string; args: string[] } {
  if (netns.method === "userns") {
    return {
      cmd: engineProgram("unshare"),
      args: ["--user", "--map-root-user", "--net", "--", absCmd, ...args],
    };
  }
  const envPairs = Object.entries(env)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([k, v]) => `${k}=${v}`);
  return {
    cmd: engineProgram("sudo"),
    args: [
      "-n",
      engineProgram("unshare"),
      "--net",
      "--",
      engineProgram("setpriv"),
      `--reuid=${netns.uid}`,
      `--regid=${netns.gid}`,
      "--clear-groups",
      "--no-new-privs",
      "--",
      engineProgram("env"),
      "-i",
      ...envPairs,
      engineProgram("timeout"),
      "--kill-after=5",
      `${Math.ceil(SUBPROCESS_TIMEOUT_MS / 1000)}s`,
      absCmd,
      ...args,
    ],
  };
}

/**
 * Pick how denied scanners get a network namespace on this host, or `none`.
 * Each candidate is probed by running its real wrapper around the socket check.
 */
export function detectNetns(host: NetnsHost): Netns {
  if (host.platform !== "linux") return NONE;
  const { uid, gid } = host;
  if (uid === undefined || gid === undefined) return NONE;
  if (uid === 0) {
    log.info("» tools_network: running as root — no kernel egress isolation; overlay only");
    return NONE;
  }
  const candidates: Exclude<Netns, { method: "none" }>[] = [
    ...(host.ci ? [{ method: "sudo" as const, uid, gid }] : []),
    { method: "userns" },
  ];
  const probeArgs = ["-c", RELAY_CHECK, "sh", ...runtimeSockets(uid, host.dockerHost)];
  for (const candidate of candidates) {
    const probe = netnsCommand(candidate, "/bin/sh", probeArgs, {});
    const status = host.status(probe.cmd, probe.args);
    if (status === 0) {
      log.info(
        `» tools_network: denied scanners that need no network run in a fresh network namespace (${candidate.method})`,
      );
      return candidate;
    }
    if (status === RELAY_REACHABLE) {
      log.info(
        `» tools_network: a container-runtime socket is reachable under ${candidate.method} — not a boundary there`,
      );
    }
  }
  log.info(
    "» tools_network: no network namespace available on this runner — denied scanners keep the env overlay (egress_isolation: partial)",
  );
  return NONE;
}

function realHost(): NetnsHost {
  return {
    platform: process.platform,
    ci: isCiRun(),
    uid: process.getuid?.(),
    gid: process.getgid?.(),
    dockerHost: runnerEnv.DOCKER_HOST,
    status: (cmd, args) => {
      try {
        return spawnSync(cmd, args, { stdio: "ignore", timeout: 5000 }).status;
      } catch {
        return null;
      }
    },
  };
}

/** absolute path of an executable `cmd` on `path`, or null. */
function whichOnPath(cmd: string, path: string | undefined): string | null {
  const candidates = cmd.includes("/")
    ? [cmd]
    : (path ?? "")
        .split(":")
        .filter(Boolean)
        .map((dir) => join(dir, cmd));
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here — keep looking
    }
  }
  return null;
}

let cachedNetns: Netns | undefined;
/** {@link engineProgram}'s absolute path where it gives one (CI), else the PATH lookup. */
function scannerBinary(cmd: string, path: string | undefined): string | null {
  const program = engineProgram(cmd);
  return program.startsWith("/") ? program : whichOnPath(cmd, path);
}

let resolveBinary: (cmd: string, path: string | undefined) => string | null = scannerBinary;
/** tools whose binary has executed outside a network namespace this process. */
const exposed = new Set<string>();

function scannerNetns(): Netns {
  cachedNetns ??= detectNetns(realHost());
  return cachedNetns;
}

/**
 * Test seam: forget the probe and every recorded execution, optionally pinning
 * the namespace method and the PATH lookup so no real probe or binary is needed.
 */
export function resetScannerNetns(
  pin: { netns?: Netns; which?: (cmd: string, path: string | undefined) => string | null } = {},
): void {
  cachedNetns = pin.netns;
  resolveBinary = pin.which ?? scannerBinary;
  exposed.clear();
}

/**
 * How to spawn one execution of `tool` (argv `args`) under its egress `overlay`
 * (null = open policy). Inside a network namespace when the policy is deny, the
 * invocation needs no network and the host has one; otherwise unchanged. The
 * caller still passes the overlay as the spawn env either way — kept inside the
 * namespace as defence in depth.
 *
 * A binary that is not on PATH is returned unwrapped, so spawning it still fails
 * with ENOENT and the scanner keeps its "not installed" skip. On CI the binary is
 * named by absolute path, never by one found inside the checkout ({@link engineProgram}).
 */
export function scannerSpawn(
  tool: string,
  args: string[],
  overlay: Record<string, string> | null,
  needsNetwork: boolean,
): { cmd: string; args: string[] } {
  const bare = { cmd: engineProgram(tool), args };
  const netns = overlay && !needsNetwork ? scannerNetns() : NONE;
  if (netns.method === "none") {
    exposed.add(tool);
    return bare;
  }
  const env = resolveEnv(overlay ?? "restricted");
  const abs = resolveBinary(tool, env.PATH);
  if (!abs) return bare;
  return netnsCommand(netns, abs, args, env);
}

/** The integrity probe's spawn under `tool`'s egress policy. `--version` needs
 * no network, so under deny it runs in the namespace whenever the host has one. */
export function probeUnder(tool: string, egress: Record<string, string> | null) {
  return (args: string[]) => ({
    ...scannerSpawn(tool, args, egress, false),
    env: egress ?? undefined,
  });
}

/** The isolation to record for a denied tool's outcome: the weakest execution so far. */
export function egressIsolationOf(tool: string): EgressIsolation {
  return exposed.has(tool) ? "partial" : "kernel";
}

/** record that `tool` ran with a route to the network (a sandboxed run given the shell's allow-list). */
export function noteScannerExposed(tool: string): void {
  exposed.add(tool);
}
