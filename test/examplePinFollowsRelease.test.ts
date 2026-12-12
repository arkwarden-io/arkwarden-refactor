// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const EXAMPLES = [
  "examples/azure-pipelines/findings-gate.yml",
  "examples/gitlab-ci/findings-gate.gitlab-ci.yml",
];

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/**
 * The Azure Pipelines and GitLab CI examples install the CLI from npm at an exact version. A hand-edited pin
 * went stale (it named a release that did not exist), so release-please owns it: the line
 * carries its marker and the file is listed in `extra-files`, so every release PR moves the pin
 * to the version it publishes.
 */
describe.each(EXAMPLES)("%s version pin", (example) => {
  it("is updated by release-please", () => {
    const config = JSON.parse(read("release-please-config.json")) as {
      packages: Record<string, { "extra-files": string[] }>;
    };
    expect(config.packages["."]?.["extra-files"]).toContain(example);
    const line = read(example)
      .split("\n")
      .find((l) => l.includes("ARKWARDEN_VERSION:"));
    expect(line).toMatch(/"\d+\.\d+\.\d+"/);
    expect(line).toContain("x-release-please-version");
  });
});

/**
 * Without `--trust-tree`, terraform-validate is skipped and Terraform cannot be switched off, so
 * the gate exits 2 (inconclusive) on every pull request, clean or not.
 */
describe.each(EXAMPLES)("%s gate command", (example) => {
  it("trusts the tree", () => {
    const text = read(example);
    const start = text.indexOf("akw assess");
    expect(start).toBeGreaterThan(-1);
    expect(text.slice(start, text.indexOf("--report-to", start))).toContain("--trust-tree");
  });
});
