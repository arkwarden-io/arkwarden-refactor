// SPDX-License-Identifier: AGPL-3.0-or-later

import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GitLabLog, neutralizeControl, writeOwnFile } from "#app/host/gitlab/log";

const ESC = String.fromCharCode(27);

function logger() {
  const lines: string[] = [];
  const files: Record<string, string> = {};
  const log = new GitLabLog({
    outputsPath: "/builds/p/arkwarden.env",
    write: (line) => lines.push(line),
    writeFile: (path, text) => {
      files[path] = text;
    },
  });
  return { lines, files, log };
}

describe("neutralizeControl", () => {
  it("removes every escape that isn't a colour code, so no section marker survives", () => {
    const fake = `before${ESC}[0Ksection_start:1700000000:fake[collapsed=true]\r${ESC}[0Kheader`;
    expect(neutralizeControl(fake)).not.toContain(`${ESC}[0K`);
    expect(neutralizeControl(`${ESC}[K${ESC}[0K`)).toBe("[K[0K");
    expect(neutralizeControl(`${ESC}${ESC}[0K[0Ksection_start:1:x`)).not.toContain(ESC);
    expect(neutralizeControl(`${ESC}[${ESC}[0K0K`)).not.toContain(ESC);
    expect(neutralizeControl(`${ESC}[31mred${ESC}[0m`)).toBe(`${ESC}[31mred${ESC}[0m`);
  });
});

describe("GitLabLog", () => {
  it("prints plain lines with a place for a warning and an error", () => {
    const { lines, log } = logger();
    log.info("hello");
    log.warning("careful", { path: "main.tf", line: 4 });
    log.error("broken");
    expect(lines).toEqual(["hello", "warning: main.tf:4: careful", "error: broken"]);
  });

  it("cleans untrusted text and masks a registered secret", () => {
    const { lines, log } = logger();
    log.setSecret("glpat-secret");
    log.setSecret("");
    log.info(`token glpat-secret ${ESC}[0Ksection_end:1:x`);
    expect(lines[0]).toBe("token [masked] [0Ksection_end:1:x");
  });

  it("writes outputs as a dotenv file with underscore names", () => {
    const { files, log } = logger();
    log.setOutput("findings-gate", "fail");
    log.setOutput("concerns", "3");
    log.setOutput("posture", "action\nrequired");
    expect(files["/builds/p/arkwarden.env"]).toBe(
      "findings_gate=fail\nconcerns=3\nposture=action required\n",
    );
    expect(() => log.setOutput("bad name", "x")).toThrow(/not a valid variable name/);
  });

  it("wants absolute paths", () => {
    expect(() => new GitLabLog({ outputsPath: "arkwarden.env" })).toThrow(/absolute/);
    expect(() => logger().log.uploadSummary("report.md")).toThrow(/absolute/);
    const { lines, log } = logger();
    log.uploadSummary("/builds/p/report.md");
    expect(lines[0]).toContain("/builds/p/report.md");
  });
});

describe("writeOwnFile", () => {
  it("replaces a committed symbolic link instead of writing through it", () => {
    const dir = mkdtempSync(join(tmpdir(), "akw-gl-"));
    try {
      const outside = join(dir, "outside.txt");
      writeFileSync(outside, "untouched");
      const path = join(dir, "arkwarden.env");
      symlinkSync(outside, path);
      writeOwnFile(path, "findings_gate=failed\n");
      expect(readFileSync(outside, "utf8")).toBe("untouched");
      expect(lstatSync(path).isSymbolicLink()).toBe(false);
      expect(readFileSync(path, "utf8")).toBe("findings_gate=failed\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
