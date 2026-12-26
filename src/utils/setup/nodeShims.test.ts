// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeLauncher, relinkCopiedShims } from "#app/utils/setup/nodeShims";

let root: string;
let workspace: string;
let binDir: string;

function file(path: string, body: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

/** a node prefix with npm installed, `bin/npm` either a copy of the script or a link to it */
function prefix(kind: "copy" | "link"): string {
  const home = join(root, kind);
  const script = `#!${process.execPath}\nrequire("../lib/cli.js")\n`;
  const real = file(join(home, "lib/node_modules/npm/bin/npm-cli.js"), script);
  file(join(home, "lib/node_modules/npm/lib/cli.js"), 'process.stdout.write("loaded")\n');
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  if (kind === "copy") file(join(bin, "npm"), script);
  else symlinkSync(real, join(bin, "npm"));
  return bin;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "node-shims-")));
  workspace = join(root, "workspace");
  binDir = join(root, "pm-bin");
  mkdirSync(workspace);
  vi.stubEnv("CI", "true");
  vi.stubEnv("GITHUB_ACTIONS", "true");
  vi.stubEnv("GITHUB_WORKSPACE", workspace);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("relinkCopiedShims", () => {
  it("makes a copied npm load by name", () => {
    const bin = prefix("copy");
    vi.stubEnv("PATH", bin);
    expect(spawnSync("npm", { env: { PATH: bin } }).status).not.toBe(0);

    expect(relinkCopiedShims(binDir)).toEqual(["npm"]);

    expect(process.env.PATH).toBe(`${binDir}${delimiter}${bin}`);
    const run = spawnSync("npm", { env: { PATH: process.env.PATH }, encoding: "utf-8" });
    expect(run.stdout).toBe("loaded");
  });

  it("leaves a standalone pnpm beside node's corepack alone", () => {
    const bin = prefix("copy");
    file(join(bin, "../lib/node_modules/corepack/dist/pnpm.js"), "#!/usr/bin/env node\n");
    file(join(bin, "pnpm"), "#!/bin/sh\necho standalone\n");
    vi.stubEnv("PATH", bin);
    expect(relinkCopiedShims(binDir)).toEqual(["npm"]);
    expect(existsSync(join(binDir, "pnpm"))).toBe(false);
  });

  it("keeps an entry binDir already holds", () => {
    const bin = prefix("copy");
    const existing = file(join(binDir, "npm"), "#!/bin/sh\n");
    vi.stubEnv("PATH", bin);
    expect(relinkCopiedShims(binDir)).toEqual(["npm"]);
    expect(lstatSync(existing).isSymbolicLink()).toBe(false);
  });

  it("leaves a linked npm and PATH alone", () => {
    const bin = prefix("link");
    vi.stubEnv("PATH", bin);
    expect(relinkCopiedShims(binDir)).toEqual([]);
    expect(process.env.PATH).toBe(bin);
  });
});

describe.skipIf(process.platform === "win32")("nodeLauncher", () => {
  it("passes over a launcher planted in the checkout", () => {
    const planted = dirname(file(join(workspace, "node_modules/.bin/npm"), "#!/bin/sh\n"));
    const real = prefix("link");
    vi.stubEnv("PATH", [planted, real].join(delimiter));
    expect(nodeLauncher("npm")).toBe(join(real, "npm"));
  });

  it("refuses one found only in the checkout, and leaves other names alone", () => {
    vi.stubEnv("PATH", dirname(file(join(workspace, "bin/pnpm"), "#!/bin/sh\n")));
    expect(() => nodeLauncher("pnpm")).toThrow("only inside the checkout");
    expect(nodeLauncher("yarn")).toBe("yarn");
    expect(nodeLauncher("pip")).toBe("pip");
  });
});
