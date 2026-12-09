// The root-side steps that bind a command's egress proxy socket onto its mountpoint, run in a
// real bash with a stand-in `mount`. Both paths sit where another process of the engine's own
// user can swap them, so each swap below must fail the launch (status 125) instead of binding
// the wrong file, and none may reach `mount` with a handle that is not the run's mountpoint.
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { egressBindScript } from "#app/mcp/shell";
import { recordEgressSocket, resetShellNetwork } from "#app/mcp/shellNetwork";

const STAT = "/usr/bin/stat";
const BASH = "/bin/bash";

let dir: string;
let bound: string;
let socket: string;
let wider: string;
let mountpointId: string;
let bins: { mount: string; stat: string };
let log: string;
let servers: Server[] = [];

const listen = (path: string) =>
  new Promise<void>((resolve) => {
    const server = createServer();
    servers.push(server);
    server.listen(path, resolve);
  });

const idOf = (path: string) => execFileSync(STAT, ["-L", "-c", "%d:%i", path]).toString().trim();

/**
 * A stand-in for `mount -c --bind <source> /dev/fd/9`: writes down which file the handle is on
 * (the mountpoint the launcher opened) and what it was asked to bind, then does what a bind
 * does to the path, which is to make it serve the source (a hard link stands in for that).
 * `BEFORE_BIND` runs first, to put a swap exactly between the checks and the mount.
 */
function fakeMount(): string {
  const path = join(dir, "mount");
  writeFileSync(
    path,
    [
      "#!/bin/bash",
      `echo "$(${STAT} -L -c %d:%i /dev/fd/9) $3" >> ${log}`,
      'if [ -n "$BEFORE_BIND" ]; then eval "$BEFORE_BIND"; fi',
      'ln -sf "$3" "$BOUND"',
      "",
    ].join("\n"),
  );
  chmodSync(path, 0o755);
  return path;
}

function run(env: Record<string, string> = {}): Promise<number | null> {
  const script = egressBindScript(bins, bound, mountpointId, socket);
  return new Promise((resolve) => {
    const child = spawn(BASH, ["-c", `${script} exit 0`], {
      env: { PATH: "/usr/bin:/bin", BOUND: bound, ...env },
      stdio: "ignore",
    });
    child.on("close", resolve);
  });
}

const bindings = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean);

describe.skipIf(process.platform !== "linux")("binding the egress proxy socket", () => {
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "bind-"));
    bound = join(dir, "bound");
    socket = join(dir, "proxy-0.sock");
    wider = join(dir, "proxy-1.sock");
    log = join(dir, "log");
    for (const path of [bound, log]) writeFileSync(path, "");
    await listen(socket);
    await listen(wider);
    mountpointId = idOf(bound);
    recordEgressSocket(socket);
    recordEgressSocket(wider);
    bins = { mount: fakeMount(), stat: STAT };
  });

  afterEach(async () => {
    await Promise.all(servers.map((server) => new Promise((done) => server.close(done))));
    servers = [];
    await resetShellNetwork();
    // a process of the killed flipper's group may still be exiting; rm retries if it is
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("binds the recorded socket onto the file the run made", async () => {
    expect(await run()).toBe(0);
    expect(bindings()).toEqual([`${mountpointId} ${socket}`]);
  });

  it("will not write a launch for a socket the run did not make", () => {
    expect(() => egressBindScript(bins, bound, mountpointId, join(dir, "other.sock"))).toThrow(
      /was not made by this run/,
    );
    expect(() => egressBindScript(bins, bound, "", socket)).toThrow(/was not made by this run/);
  });

  it("refuses a mountpoint swapped for a link, and never mounts", async () => {
    rmSync(bound);
    symlinkSync(wider, bound);
    expect(await run()).toBe(125);
    expect(bindings()).toEqual([]);
  });

  it("refuses a link to the real mountpoint, which the handle would be right about", async () => {
    const real = join(dir, "real");
    renameSync(bound, real);
    symlinkSync(real, bound);
    expect(await run()).toBe(125);
    expect(bindings()).toEqual([]);
  });

  it("refuses a mountpoint swapped for another regular file, and never mounts", async () => {
    const other = join(dir, "other");
    writeFileSync(other, "");
    renameSync(other, bound);
    expect(await run()).toBe(125);
    expect(bindings()).toEqual([]);
  });

  it("refuses a mountpoint swapped for a hard link to some other file", async () => {
    rmSync(bound);
    linkSync(wider, bound);
    expect(await run()).toBe(125);
    expect(bindings()).toEqual([]);
  });

  it("refuses a socket path swapped for a link to a wider proxy's socket, and never mounts", async () => {
    rmSync(socket);
    symlinkSync(wider, socket);
    expect(await run()).toBe(125);
    expect(bindings()).toEqual([]);
  });

  it("refuses a socket path swapped for another file, and never mounts", async () => {
    rmSync(socket);
    writeFileSync(socket, "");
    expect(await run()).toBe(125);
    expect(bindings()).toEqual([]);
  });

  it("refuses a socket path swapped for a new socket, and never mounts", async () => {
    rmSync(socket);
    await listen(socket);
    expect(await run()).toBe(125);
    expect(bindings()).toEqual([]);
  });

  it("binds the capability probe's stand-in, a regular file, and refuses a socket put in its place", async () => {
    const stand = join(dir, "probe.sock");
    writeFileSync(stand, "");
    recordEgressSocket(stand);
    const script = egressBindScript(bins, bound, mountpointId, stand);
    const launch = () =>
      new Promise<number | null>((resolve) => {
        spawn(BASH, ["-c", `${script} exit 0`], {
          env: { PATH: "/usr/bin:/bin", BOUND: bound },
          stdio: "ignore",
        }).on("close", resolve);
      });
    expect(await launch()).toBe(0);
    rmSync(bound);
    writeFileSync(bound, "");
    mountpointId = idOf(bound);
    rmSync(stand);
    await listen(stand);
    expect(await launch()).toBe(125);
  });

  it("fails the launch when the socket is swapped between the checks and the mount", async () => {
    const swap = `rm -f '${socket}'; ln '${wider}' '${socket}'`;
    expect(await run({ BEFORE_BIND: swap })).toBe(125);
  });

  it("fails the launch when the mountpoint is swapped for a link between the checks and the open", async () => {
    // the handle opens whatever the path names at that moment: here a file that is not the
    // run's, so the identity check, not the earlier look at the path, is what refuses it
    const script = egressBindScript(bins, bound, mountpointId, socket);
    const open = script.indexOf("exec 9<");
    const raced = `${script.slice(0, open)}rm -f '${bound}'; ln -s '${wider}' '${bound}'; ${script.slice(open)}`;
    const code = await new Promise<number | null>((resolve) => {
      spawn(BASH, ["-c", `${raced} exit 0`], {
        env: { PATH: "/usr/bin:/bin", BOUND: bound },
        stdio: "ignore",
      }).on("close", resolve);
    });
    expect(code).toBe(125);
    expect(bindings()).toEqual([]);
  });

  it("never binds a handle that is not the run's mountpoint, while the path is swapped under it", async () => {
    // another process flips the path between the run's file and a decoy as fast as it can
    // while the launcher runs over and over: every run either fails or mounts onto the run's file
    const real = join(dir, "real");
    const decoy = join(dir, "decoy");
    linkSync(bound, real);
    writeFileSync(decoy, "");
    const flipper = spawn(
      BASH,
      [
        "-c",
        `while :; do ln -f '${decoy}' '${dir}/flip' && mv -f '${dir}/flip' '${bound}'; ln -f '${real}' '${dir}/flip' && mv -f '${dir}/flip' '${bound}'; done`,
      ],
      // its own process group, so the whole group (the loop and the `ln`/`mv` it is running) can be stopped
      { stdio: "ignore", env: { PATH: "/usr/bin:/bin" }, detached: true },
    );
    const flipperGone = new Promise((done) => flipper.once("close", done));
    try {
      const codes = new Set<number | null>();
      for (let i = 0; i < 40; i++) codes.add(await run());
      for (const code of codes) expect([0, 125]).toContain(code);
    } finally {
      // killing only the loop's shell would leave the `ln`/`mv` it just started running, free to
      // create `flip` inside `dir` while the teardown empties it (ENOTEMPTY)
      if (flipper.pid) process.kill(-flipper.pid, "SIGKILL");
      await flipperGone;
    }
    // the flipper's links and renames move the run's file's change time, so most runs fail on that
    // alone; what may never happen is a mount onto any other file (compared by device:inode)
    const inode = (id: string) => id.split(":").slice(0, 2).join(":");
    for (const line of bindings())
      expect(inode(line.split(" ")[0] ?? "")).toBe(inode(mountpointId));
  });
});
