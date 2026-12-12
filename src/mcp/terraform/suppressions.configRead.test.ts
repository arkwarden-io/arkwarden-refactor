import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadSuppressionPolicy,
  loadSuppressionPolicyForRun,
} from "#app/mcp/terraform/suppressions";
import { resetCheckedOutPrBase } from "#app/utils/config/gateBaseRef";

// The suppression policy lives in the same `.arkwarden.yml` the run's config does, in a tree
// that may be a pull request's own: it is read the same guarded way, never through a symlink,
// only as a regular file, and only up to a size cap.

const POLICY = [
  "suppressions:",
  "  - rule: checkov:CKV_AWS_18",
  "    reason: accepted",
  "    paths: [main.tf]",
].join("\n");

let dir: string;
beforeEach(() => {
  resetCheckedOutPrBase();
  // not a pull request: the checkout is the reviewed state, read directly
  vi.stubEnv("GITHUB_BASE_REF", "");
  vi.stubEnv("GITHUB_EVENT_NAME", "push");
  dir = mkdtempSync(join(tmpdir(), "suppressions-config-read-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("reading the suppression policy", () => {
  it("reads a regular config file", () => {
    writeFileSync(join(dir, ".arkwarden.yml"), POLICY);
    expect(loadSuppressionPolicy(dir).suppressions).toHaveLength(1);
    expect(loadSuppressionPolicyForRun(dir).suppressions).toHaveLength(1);
  });

  // creating a symlink needs a privilege Windows does not grant by default
  it.skipIf(process.platform === "win32")(
    "refuses a symlinked config instead of following it",
    () => {
      writeFileSync(join(dir, "real.yml"), POLICY);
      symlinkSync(join(dir, "real.yml"), join(dir, ".arkwarden.yml"));
      expect(() => loadSuppressionPolicy(dir)).toThrow(/symbolic link/);
      expect(() => loadSuppressionPolicyForRun(dir)).toThrow(/symbolic link/);
    },
  );

  it.skipIf(process.platform === "win32")("refuses a config linked to /dev/zero", () => {
    symlinkSync("/dev/zero", join(dir, ".arkwarden.yml"));
    expect(() => loadSuppressionPolicy(dir)).toThrow(/symbolic link|regular file/);
    expect(() => loadSuppressionPolicyForRun(dir)).toThrow(/symbolic link|regular file/);
  });

  it("refuses an oversized config without reading it", () => {
    writeFileSync(join(dir, ".arkwarden.yml"), `# ${"x".repeat(300 * 1024)}\n${POLICY}`);
    expect(() => loadSuppressionPolicy(dir)).toThrow(/larger than/);
  });

  it("finds no policy when there is no config", () => {
    expect(loadSuppressionPolicy(dir)).toEqual({ suppressions: [], warnings: [] });
  });
});
