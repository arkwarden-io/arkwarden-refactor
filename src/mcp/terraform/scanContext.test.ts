import { existsSync, rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { buildLocalScanContext, localScanPayload } from "#app/mcp/terraform/scanContext";
import { readSuppliedPlan } from "#app/mcp/terraform/suppliedPlan";

const tmpdirs: string[] = [];
afterEach(() => {
  for (const d of tmpdirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("localScanPayload", () => {
  it("parses the flags and leaves the action-only settings off", () => {
    const payload = localScanPayload({
      cwd: "/repo",
      iacLanguages: "terraform",
      toolsEnabled: "tflint",
      toolsNetwork: "terraform=open",
      moduleFetchToken: "t",
      moduleFetchSshKey: "k",
      registryToken: "r",
      registryHost: "registry.example.com",
    });
    expect(payload).toMatchObject({
      cwd: "/repo",
      iacLanguages: "terraform",
      gitleaks: false,
      terratest: false,
      terraformMcp: false,
      opentofuMcp: false,
      moduleFetchToken: "t",
      moduleFetchSshKey: "k",
      registryToken: "r",
      registryHost: "registry.example.com",
      repeatedLiteralThreshold: undefined,
      identifierStyle: "off",
      naming: null,
      varFiles: undefined,
    });
    expect(payload.toolsEnabled?.explicit.get("tflint")).toBe(true);
    expect(payload.toolsNetwork.perTool.get("terraform")).toBe("open");
  });
});

describe("buildLocalScanContext", () => {
  it("builds a context with no session and a real tmpdir", () => {
    const ctx = buildLocalScanContext({ cwd: "/repo" });
    tmpdirs.push(ctx.tmpdir);
    expect(ctx.payload).toEqual(localScanPayload({ cwd: "/repo" }));
    expect(Object.keys(ctx).sort()).toEqual(["payload", "tmpdir"]);
    expect(existsSync(ctx.tmpdir)).toBe(true);
    // no `naming:` block, so no plan is read
    expect(readSuppliedPlan(ctx)).toBeUndefined();
  });

  it("gives every context its own tmpdir", () => {
    const a = buildLocalScanContext({ cwd: "/repo" });
    const b = buildLocalScanContext({ cwd: "/repo" });
    tmpdirs.push(a.tmpdir, b.tmpdir);
    expect(a.tmpdir).not.toBe(b.tmpdir);
  });
});
