// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { bundledNpmCli } from "#app/utils/npmCli";

describe.skipIf(process.platform === "win32")("bundledNpmCli", () => {
  // the toolchain this repo pins (and the runner's own) ships npm beside node
  it.each(["npm", "npx"] as const)("finds node's own %s script, and node runs it", (name) => {
    const cli = bundledNpmCli(name);
    expect(cli).toBeDefined();
    expect(
      execFileSync(process.execPath, [cli as string, "--version"], { encoding: "utf8" }),
    ).toMatch(/^\d+\.\d+\.\d+/);
  });
});
