// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { AzureDevOpsLog, neutralizeCommands, vsoCommand } from "#app/host/azureDevOps/log";

function logger() {
  const lines: string[] = [];
  return { lines, log: new AzureDevOpsLog((line) => lines.push(line)) };
}

describe("vsoCommand", () => {
  it("formats properties and escapes the message", () => {
    expect(vsoCommand("task.logissue", { type: "error" }, "100% bad\nline two\r")).toBe(
      "##vso[task.logissue type=error;]100%AZP25 bad%0Aline two%0D",
    );
  });

  it("escapes separators in property values and drops undefined ones", () => {
    expect(
      vsoCommand(
        "task.logissue",
        { type: "warning", sourcepath: "a;b]c.tf", linenumber: undefined },
        "m",
      ),
    ).toBe("##vso[task.logissue type=warning;sourcepath=a%3Bb%5Dc.tf;]m");
  });

  it("writes no property block when there is none", () => {
    expect(vsoCommand("task.setsecret", {}, "s3cret")).toBe("##vso[task.setsecret]s3cret");
  });
});

describe("AzureDevOpsLog", () => {
  it("annotates a warning and an error with a location", () => {
    const { lines, log } = logger();
    log.warning("open bucket", { path: "infra/s3.tf", line: 12 });
    log.error("gate failed");
    expect(lines).toEqual([
      "##vso[task.logissue type=warning;sourcepath=infra/s3.tf;linenumber=12;]open bucket",
      "##vso[task.logissue type=error;]gate failed",
    ]);
  });

  it("sets an output variable and masks a secret", () => {
    const { lines, log } = logger();
    log.setOutput("policy-gate", "failed");
    log.setSecret("tok");
    log.setSecret("");
    expect(lines).toEqual([
      "##vso[task.setvariable variable=policy_gate;isOutput=true;]failed",
      "##vso[task.setsecret]tok",
    ]);
  });

  it("refuses an output name that could not be a variable", () => {
    const { log } = logger();
    expect(() => log.setOutput("a;b", "x")).toThrow(/variable name/);
    expect(() => log.setOutput("", "x")).toThrow(/variable name/);
  });

  it("uploads a summary by absolute path only", () => {
    const { lines, log } = logger();
    log.uploadSummary("/agent/_work/_temp/summary.md");
    expect(lines).toEqual(["##vso[task.uploadsummary]/agent/_work/_temp/summary.md"]);
    expect(() => log.uploadSummary("summary.md")).toThrow(/absolute/);
  });

  it("cannot be made to run a command by text it prints", () => {
    const { lines, log } = logger();
    log.info("##vso[task.setvariable variable=x;]y");
    log.info("see ##[error]this");
    log.info("##VSO[task.complete result=Succeeded;]done");
    log.info("## [warning]spaced and ###vso[task.setsecret]x");
    for (const line of lines) {
      expect(line).not.toMatch(/##\s*(?:vso)?\[/i);
      expect(line).not.toContain("​");
    }
    expect(neutralizeCommands("##vso[x]")).toBe("# #vso[x]");
    expect(neutralizeCommands("plain # text ## here")).toBe("plain # text ## here");
  });

  it("neutralises a command on any line of multi-line text and in the middle of a line", () => {
    const text =
      "first\n##vso[task.prependpath]/tmp/x\nmid `##vso[task.complete result=Succeeded;]` end\r##[group]x";
    expect(neutralizeCommands(text)).not.toMatch(/##\s*(?:vso)?\[/i);
    expect(neutralizeCommands(text)).toContain("task.prependpath");
  });
});
