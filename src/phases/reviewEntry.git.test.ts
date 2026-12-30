// SPDX-License-Identifier: AGPL-3.0-only

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configurationMayRead } from "#app/phases/reviewEntry";

// real git: the rule rests on what `ls-files` and `grep` answer
describe("configurationMayRead", () => {
  let repo: string;

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "akw-read-"));
    const files = {
      "infra/main.tf": 'locals {\n  p = file("../shared/policy.json")\n}\n',
      "infra/README.md": "docs\n",
      "shared/policy.json": "{}\n",
      "app/main.go": "package main\n",
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["add", "."], { cwd: repo });
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it.each([
    "infra/user_data.sh",
    "infra/policies/new.json",
    // named by the configuration, outside its directory
    "shared/policy.json",
  ])("counts %s", (file) => expect(configurationMayRead(repo, [file])).toBe(true));

  it.each(["app/main.go", "README.md", "infra/README.md"])("leaves %s", (file) =>
    expect(configurationMayRead(repo, [file])).toBe(false),
  );

  it("reads the whole repository from a subdirectory", () => {
    expect(configurationMayRead(join(repo, "app"), ["infra/user_data.sh"])).toBe(true);
  });

  it("is a yes when git cannot say", () => {
    expect(configurationMayRead(join(repo, "missing"), ["app/main.go"])).toBe(true);
  });
});
