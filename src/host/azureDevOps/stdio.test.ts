// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, it } from "vitest";
import { guardStdio } from "#app/host/azureDevOps/stdio";

/**
 * The agent scans a step's whole stdout for `##vso[` and `##[`, and it reads the match from
 * anywhere in the line (Microsoft's own troubleshooting page shows `+ echo '##vso[...'` from
 * `set -x` being run as a command). Anything the scan prints from the scanned tree must
 * therefore reach the log with no such sequence in it, on stdout and on stderr.
 */

const COMMAND = /##\s*(?:vso)?\[/i;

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

describe("guardStdio", () => {
  it("neutralises a command at the start of a line, mid-line and after the first line, on both streams", () => {
    const { out, err } = capture();
    const guard = guardStdio();
    process.stdout.write("report line\n##vso[task.setvariable variable=x;]y\nend\n");
    process.stdout.write("evidence: foo ##vso[task.prependpath]/tmp/evil bar\n");
    process.stderr.write("##vso[task.complete result=Succeeded;]done\n");
    process.stderr.write("noise ##[error]fake\n");
    guard.restore();
    expect(out.join("")).not.toMatch(COMMAND);
    expect(err.join("")).not.toMatch(COMMAND);
    expect(out.join("")).toContain("report line");
    expect(out.join("")).toContain("task.prependpath");
  });

  it("catches a command split across two writes", () => {
    const { out } = capture();
    const guard = guardStdio();
    process.stdout.write("text ##");
    process.stdout.write("vso[task.setvariable variable=x;]y\n");
    guard.restore();
    expect(out.join("")).not.toMatch(COMMAND);
  });

  it("flushes an unterminated tail on restore, neutralised", () => {
    const { out } = capture();
    const guard = guardStdio();
    process.stdout.write("no newline ##vso[task.complete result=Succeeded;]");
    guard.restore();
    expect(out.join("")).not.toMatch(COMMAND);
    expect(out.join("")).toContain("no newline");
  });

  it("lets only the trusted writer print a real command", () => {
    const { out } = capture();
    const guard = guardStdio();
    guard.trusted("##vso[task.setvariable variable=posture;isOutput=true;]clean");
    process.stdout.write("##vso[task.setvariable variable=posture;isOutput=true;]clean\n");
    guard.restore();
    const lines = out.join("").split("\n");
    expect(lines[0]).toBe("##vso[task.setvariable variable=posture;isOutput=true;]clean");
    expect(lines[1]).not.toMatch(COMMAND);
  });

  it("puts a trusted command on a line of its own after a pending partial line", () => {
    const { out } = capture();
    const guard = guardStdio();
    process.stdout.write("partial ");
    guard.trusted("##vso[task.uploadsummary]/tmp/s.md");
    guard.restore();
    expect(out.join("")).toBe("partial \n##vso[task.uploadsummary]/tmp/s.md\n");
  });

  it("catches a command that straddles the point where a very long line is flushed", () => {
    // a line with no newline is flushed once it passes 64 KiB; the cut must not fall inside a marker
    const LIMIT = 65_536;
    const markers = [
      "##vso[task.setvariable variable=x;]y",
      "##[error]x",
      "##vso[task.complete result=Succeeded;]",
    ];
    for (const marker of markers) {
      for (const size of [1, 2, 3, 5, 7]) {
        for (let start = LIMIT - 40; start <= LIMIT + 2; start++) {
          const { out } = capture();
          const guard = guardStdio();
          const text = `${"a".repeat(start)}${marker}${"b".repeat(8)}`;
          // the filler in one write, then the marker and what follows in small odd-sized pieces
          process.stdout.write(text.slice(0, start - 3));
          for (let i = start - 3; i < text.length; i += size) {
            process.stdout.write(text.slice(i, i + size));
          }
          guard.restore();
          const written = out.join("");
          expect(written.length).toBeGreaterThanOrEqual(text.length);
          expect(written).not.toMatch(COMMAND);
          process.stdout.write = realStdout;
          process.stderr.write = realStderr;
        }
      }
    }
  });

  it("calls the write callback and restores the previous writers", async () => {
    capture();
    const installed = process.stdout.write;
    const guard = guardStdio();
    let called = false;
    process.stdout.write("x\n", () => {
      called = true;
    });
    guard.restore();
    await new Promise((resolve) => process.nextTick(resolve));
    expect(called).toBe(true);
    expect(process.stdout.write).toBe(installed);
  });
});
