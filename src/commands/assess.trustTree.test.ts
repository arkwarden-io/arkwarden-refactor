import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#app/mcp/assess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/mcp/assess")>()),
  runAssessmentPipeline: vi.fn(async (ctx: { payload: { cwd: string } }) => ({
    cwd: ctx.payload.cwd,
    concerns: [],
    outcomes: [],
    selection: { enabled: () => true },
    scorecard: { posture: "clean", total: 0 },
  })),
}));

const { runAssessCli } = await import("#app/commands/assess");
const { resetTreeTrust, untrustedTreeReason } = await import("#app/mcp/terraform/treeTrust");

describe("arkwarden assess — the directory is untrusted unless the operator says otherwise", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "assess-trust-"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    resetTreeTrust();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("marks the tree untrusted by default, so init/validate and tree-owned scanner config are not used", async () => {
    await runAssessCli({ args: [dir, "--quiet"], prog: "arkwarden-refactor" });
    expect(untrustedTreeReason()).toMatch(/--trust-tree/);
  });

  it("leaves the tree trusted when --trust-tree is passed", async () => {
    await runAssessCli({ args: [dir, "--quiet", "--trust-tree"], prog: "arkwarden-refactor" });
    expect(untrustedTreeReason()).toBeUndefined();
  });
});
