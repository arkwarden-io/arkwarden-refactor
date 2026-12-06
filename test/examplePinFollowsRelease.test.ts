// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const EXAMPLE = "examples/azure-pipelines/findings-gate.yml";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/**
 * The Azure Pipelines example installs the CLI from npm at an exact version. A hand-edited pin
 * went stale (it named a release that did not exist), so release-please owns it: the line
 * carries its marker and the file is listed in `extra-files`, so every release PR moves the pin
 * to the version it publishes.
 */
describe(`${EXAMPLE} version pin`, () => {
  it("is updated by release-please", () => {
    const config = JSON.parse(read("release-please-config.json")) as {
      packages: Record<string, { "extra-files": string[] }>;
    };
    expect(config.packages["."]?.["extra-files"]).toContain(EXAMPLE);
    const line = read(EXAMPLE)
      .split("\n")
      .find((l) => l.includes("ARKWARDEN_VERSION:"));
    expect(line).toMatch(/"\d+\.\d+\.\d+"/);
    expect(line).toContain("x-release-please-version");
  });
});
