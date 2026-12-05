import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeGitHubUsageSummaryToFile } from "#app/utils/github/github";

// Real filesystem, no mocks: the staging file sits at a predictable name in a directory the
// sandboxed shell can write to, so the point is what happens when something is planted there.
describe("writeGitHubUsageSummaryToFile — against a directory the shell can write", () => {
  let dir: string;
  let outside: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "arkwarden-usage-"));
    outside = mkdtempSync(join(tmpdir(), "arkwarden-usage-outside-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("writes the summary to the target and leaves no staging file behind", async () => {
    const target = join(dir, "usage.json");
    await writeGitHubUsageSummaryToFile(target);
    expect(JSON.parse(readFileSync(target, "utf8")).version).toBe(1);
    expect(existsSync(join(dir, `.usage-summary-${process.pid}.tmp`))).toBe(false);
  });

  it("does not write through a link planted at the staging name", async () => {
    const victim = join(outside, "victim.txt");
    writeFileSync(victim, "keep me");
    symlinkSync(victim, join(dir, `.usage-summary-${process.pid}.tmp`));

    const target = join(dir, "usage.json");
    await writeGitHubUsageSummaryToFile(target);

    expect(readFileSync(victim, "utf8")).toBe("keep me");
    expect(JSON.parse(readFileSync(target, "utf8")).version).toBe(1);
  });

  it("does not create a file through a dangling link at the staging name", async () => {
    const missing = join(outside, "not-yet.txt");
    symlinkSync(missing, join(dir, `.usage-summary-${process.pid}.tmp`));

    await writeGitHubUsageSummaryToFile(join(dir, "usage.json"));

    expect(existsSync(missing)).toBe(false);
  });
});
