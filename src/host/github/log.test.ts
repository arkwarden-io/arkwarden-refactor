// SPDX-License-Identifier: AGPL-3.0-or-later

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "@actions/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHubLog } from "#app/host/github/log";

vi.mock("@actions/core", () => {
  const write = vi.fn(async () => undefined);
  const addRaw = vi.fn(() => ({ write }));
  return {
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    setSecret: vi.fn(),
    setOutput: vi.fn(),
    summary: { addRaw },
  };
});

afterEach(() => vi.clearAllMocks());

describe("GitHubLog", () => {
  it("annotates with a file and line, or without", () => {
    const log = new GitHubLog();
    log.warning("open bucket", { path: "infra/s3.tf", line: 12 });
    log.error("gate failed");
    log.warning("whole file", { path: "main.tf" });
    expect(core.warning).toHaveBeenNthCalledWith(1, "open bucket", {
      file: "infra/s3.tf",
      startLine: 12,
    });
    expect(core.error).toHaveBeenCalledWith("gate failed", {});
    expect(core.warning).toHaveBeenNthCalledWith(2, "whole file", { file: "main.tf" });
  });

  it("passes info, secrets and outputs through, ignoring an empty secret", () => {
    const log = new GitHubLog();
    log.info("hello");
    log.setSecret("tok");
    log.setSecret("");
    log.setOutput("policy-gate", "failed");
    expect(core.info).toHaveBeenCalledWith("hello");
    expect(core.setSecret).toHaveBeenCalledTimes(1);
    expect(core.setOutput).toHaveBeenCalledWith("policy-gate", "failed");
  });

  it("keeps a multi-line info message from forming a workflow command", () => {
    new GitHubLog().info("scan said:\n::save-state name=a::b\n##[error]x");
    const line = String(vi.mocked(core.info).mock.calls.at(-1)?.[0]);
    expect(line).not.toMatch(/(^|\n)\s*::/);
    expect(line).not.toContain("##[");
  });

  it("appends a summary file to the job summary and refuses a relative path", () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-log-"));
    const file = join(dir, "summary.md");
    writeFileSync(file, "# Result\n");
    const log = new GitHubLog();
    log.uploadSummary(file);
    expect(core.summary.addRaw).toHaveBeenCalledWith("# Result\n");
    expect(() => log.uploadSummary("summary.md")).toThrow(/absolute/);
  });
});
