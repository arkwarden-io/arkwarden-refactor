// REF-41: the three writing modes outside the re-scan gate, driven through `push_branch` to a bare
// remote with the real validate. Opt in with ARKWARDEN_GOLDEN_FIXES=1.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AWS_PROVIDER, OFFICE_SSH, OPEN_SSH } from "../harness/actionScript.ts";
import {
  commitFix,
  GOLDEN_ENABLED,
  type GoldenSession,
  openSession,
} from "../harness/goldenFix.ts";
import { authenticatedGitStandIn } from "../harness/localRemote.ts";

vi.mock("@arkwarden/ci/gitAuth", () => ({
  $git: vi.fn(),
  $gitFetchWithDeepen: vi.fn(),
}));

import { $git } from "@arkwarden/ci/gitAuth";

vi.mocked($git).mockImplementation(authenticatedGitStandIn);

const dirs: string[] = [];
function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ark-modes-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}

let session: GoldenSession | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const BEFORE = { "versions.tf": AWS_PROVIDER, "sg.tf": OFFICE_SSH };

async function push(mode: string, after: Record<string, string>, calls: [string, object][]) {
  session = await openSession(tree(BEFORE), { mode });
  const s = session;
  commitFix(s, "arkwarden/change", tree(after));
  for (const [name, args] of calls) {
    await s.client.call(name, args as Record<string, unknown>);
  }
  // the evidence file is not part of the change: a run leaves it out of the commit
  rmSync(join(s.remote.work, "compliance"), { recursive: true, force: true });
  const result = await s.client.call("push_branch", {});
  return { result, pushed: s.remote.remoteBranches().has("arkwarden/change") };
}

const MODES = ["UpdateDependencies", "ModernizeDeprecated", "CostOptimization"];

describe.skipIf(!GOLDEN_ENABLED)("a writing mode outside the re-scan gate", () => {
  it.each(MODES)("%s refuses a tree that fails validate", { timeout: 600_000 }, async (mode) => {
    const broken = OFFICE_SSH.replace("var.vpc_id", "var.missing");
    const { result, pushed } = await push(mode, { ...BEFORE, "sg.tf": broken }, [
      ["terraform_validate", {}],
    ]);
    expect(result.isError, result.text).toBe(true);
    expect(result.text).toContain("terraform_validate did not pass");
    expect(pushed).toBe(false);
  });

  it.each(MODES)("%s refuses a new high finding", { timeout: 600_000 }, async (mode) => {
    const { result, pushed } = await push(mode, { ...BEFORE, "sg.tf": OPEN_SSH }, [
      ["terraform_validate", {}],
      ...(mode === "CostOptimization"
        ? []
        : ([["terraform_emit_evidence", { proposed_unproven: true }]] as [string, object][])),
    ]);
    expect(result.isError, result.text).toBe(true);
    expect(result.text).toContain("adds finding(s) that fail the gate");
    expect(pushed).toBe(false);
  });

  it.each(MODES)("%s ships a change that adds no finding", { timeout: 600_000 }, async (mode) => {
    const renamed = OFFICE_SSH.replace(
      /description( *)= "[^"]*"/,
      'description$1= "Office access"',
    );
    expect(renamed).not.toBe(OFFICE_SSH);
    const { result, pushed } = await push(mode, { ...BEFORE, "sg.tf": renamed }, [
      ["terraform_validate", {}],
      ...(mode === "CostOptimization"
        ? []
        : ([["terraform_emit_evidence", { proposed_unproven: true }]] as [string, object][])),
    ]);
    expect(result.isError, result.text).toBeFalsy();
    expect(pushed).toBe(true);
  });

  it("scans the commit, not the files on disk", { timeout: 600_000 }, async () => {
    session = await openSession(tree(BEFORE), { mode: "CostOptimization" });
    const s = session;
    commitFix(s, "arkwarden/change", tree({ ...BEFORE, "sg.tf": OPEN_SSH }));
    // the index is told not to report that the open rule is closed again on disk
    execFileSync("git", ["update-index", "--skip-worktree", "sg.tf"], { cwd: s.remote.work });
    writeFileSync(join(s.remote.work, "sg.tf"), OFFICE_SSH);
    await s.client.call("terraform_validate", {});
    const result = await s.client.call("push_branch", {});
    expect(result.isError, result.text).toBe(true);
    expect(result.text).toContain("adds finding(s) that fail the gate");
    expect(s.remote.remoteBranches().has("arkwarden/change")).toBe(false);
  });

  it("UpdateDependencies refuses a provider bump with no proof", { timeout: 600_000 }, async () => {
    const bumped = AWS_PROVIDER.replace("~> 6.0", "~> 6.75");
    const { result, pushed } = await push(
      "UpdateDependencies",
      { ...BEFORE, "versions.tf": bumped },
      [["terraform_validate", {}]],
    );
    expect(result.isError, result.text).toBe(true);
    expect(result.text).toContain("recorded NO proof");
    expect(pushed).toBe(false);
  });
});
