import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ sandboxed: [] as boolean[] }));

vi.mock("#app/mcp/assess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/assess")>();
  const { buildCrosswalkReport } = await import("#app/mcp/crosswalk");
  const { buildVerificationSummary } = await import("#app/mcp/terraform/verification");
  const { terraformSandboxed } = await import("#app/mcp/terraform/tfSandbox");
  return {
    ...actual,
    runAssessmentPipeline: vi.fn(async (ctx: { payload: { cwd: string } }) => {
      // what the Terraform steps of the scan would be told, at the moment they would run
      seen.sandboxed.push(terraformSandboxed());
      return {
        cwd: ctx.payload.cwd,
        concerns: [],
        outcomes: [],
        selection: { enabled: () => true },
        scorecard: {
          ...actual.buildAssessment([], buildCrosswalkReport([]), buildVerificationSummary([], [])),
          posture: "clean" as const,
        },
      };
    }),
  };
});

const { runAssessCli } = await import("#app/commands/assess");
const { configureTerraformSandbox } = await import("#app/mcp/terraform/tfSandbox");

describe("arkwarden assess --tools-network", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "assess-network-"));
    seen.sandboxed.length = 0;
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    configureTerraformSandbox(undefined);
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("sandboxes the scan's Terraform by default", async () => {
    await runAssessCli({ args: [dir], prog: "arkwarden-refactor" });
    expect(seen.sandboxed).toEqual([true]);
  });

  it("turns the Terraform sandbox off for `terraform=open`, as the action's input does", async () => {
    await runAssessCli({
      args: [dir, "--tools-network", "terraform=open"],
      prog: "arkwarden-refactor",
    });
    expect(seen.sandboxed).toEqual([false]);
  });

  it("does not turn it off for a scanner's own policy", async () => {
    await runAssessCli({
      args: [dir, "--tools-network", "trivy=open"],
      prog: "arkwarden-refactor",
    });
    expect(seen.sandboxed).toEqual([true]);
  });
});
