// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, it } from "vitest";
import { guardGitLabStdio } from "#app/host/gitlab/stdio";

const ESC = String.fromCharCode(27);

type Write = typeof process.stdout.write;
const realStdout = process.stdout.write;
const realStderr = process.stderr.write;

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  process.stdout.write = ((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  }) as Write;
  process.stderr.write = ((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  }) as Write;
  return { out, err };
}

afterEach(() => {
  process.stdout.write = realStdout;
  process.stderr.write = realStderr;
});

describe("guardGitLabStdio", () => {
  it("removes a section marker's lead-in on both streams, split writes included", () => {
    const { out, err } = capture();
    const guard = guardGitLabStdio();
    process.stdout.write(`report\n${ESC}[0Ksection_start:1:fake\n`);
    process.stdout.write(`evidence ${ESC}[0`);
    process.stdout.write("Ksection_end:1:fake\n");
    process.stderr.write(`${ESC}[0Ksection_end:2:x\n`);
    guard.restore();
    expect(out.join("")).not.toContain(`${ESC}[0K`);
    expect(err.join("")).not.toContain(`${ESC}[0K`);
    expect(out.join("")).toContain("report");
    expect(out.join("")).toContain("section_start:1:fake");
  });

  it("keeps colours and writes a tail with no newline on restore", () => {
    const { out } = capture();
    const guard = guardGitLabStdio();
    process.stdout.write(`${ESC}[31mred${ESC}[0m no newline`);
    expect(out.join("")).toBe("");
    guard.restore();
    expect(out.join("")).toBe(`${ESC}[31mred${ESC}[0m no newline`);
  });

  it("restores the writers, and a trusted line goes out like any other", () => {
    const { out } = capture();
    const wrapped = process.stdout.write;
    const guard = guardGitLabStdio();
    expect(process.stdout.write).not.toBe(wrapped);
    guard.trusted("a line");
    guard.restore();
    guard.restore();
    expect(process.stdout.write).toBe(wrapped);
    expect(out.join("")).toBe("a line\n");
  });
});
