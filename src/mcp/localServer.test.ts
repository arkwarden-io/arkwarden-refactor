import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildLocalContext } from "#app/mcp/buildLocalContext";
import { buildLocalTools } from "#app/mcp/localServer";
import { log, setLogSink } from "#app/utils/log";

afterEach(() => {
  setLogSink("actions");
  vi.restoreAllMocks();
});

describe("buildLocalTools", () => {
  it("exposes exactly the read-only terraform tool set — no GitHub/git/PR/shell surface", () => {
    const ctx = buildLocalContext({ cwd: process.cwd() });
    const names = buildLocalTools(ctx)
      .map((t) => t.name)
      .sort();
    // append-only review gate: a tool that pushes, comments, or opens PRs must
    // never appear here. Update deliberately, with the localServer.ts doc rule.
    expect(names).toEqual([
      "detect_plan_drift",
      "infracost_diff",
      "ingest_external_findings",
      "list_modules",
      "module_extraction_candidates",
      "read_findings",
      "recommend_module",
      // pre-edit dossier: reads waivers, the baseline and fix memory; writes nothing.
      "terraform_advise",
      "terraform_assess",
      // cross-directory duplicate-shape detection: pure reads, proposes nothing
      // and writes nothing — the agent acts on it through the Refactor mode.
      "terraform_consolidation_candidates",
      "terraform_emit_cost",
      "terraform_emit_evidence",
      "terraform_emit_oscal",
      "terraform_emit_sarif",
      "terraform_emit_vex",
      "terraform_equivalence_check",
      "terraform_fix_memory",
      // folds same-type resources into one for_each with moved blocks, keeping only what a plan shows as moves; writes .tf files.
      "terraform_fold_for_each",
      "terraform_generate_moved",
      "terraform_module_docs",
      "terraform_module_graph",
      "terraform_module_interface",
      "terraform_module_lookup",
      "terraform_module_search",
      "terraform_module_tests",
      "terraform_normalization_candidates",
      "terraform_plan",
      "terraform_provider_schema",
      "terraform_provider_upgrade",
      // read-only discovery inventory of `*.tfquery.hcl`; produces no findings
      // and, by three independent barriers, can never reach remediation.
      "terraform_query_inventory",
      "terraform_roots",
      "terraform_scan",
      "terraform_standards_report",
      // the one external tool that WRITES: gated by licence (MPL-2.0 terratag,
      // off until named) and by allowed_paths before it runs.
      "terraform_tag",
      "terraform_validate",
      "terraform_verify_remediation",
      "terraform_version_currency",
    ]);
  });
});

describe("buildLocalContext", () => {
  it("builds a cwd-scoped context with initialized tool state and a real tmpdir", () => {
    const ctx = buildLocalContext({
      cwd: "/repo",
      severityThreshold: "medium",
      scanScope: "diff",
      moduleCatalogue: "terraform-aws-modules/vpc/aws ~> 5.0",
    });
    expect(ctx.payload).toMatchObject({
      cwd: "/repo",
      severityThreshold: "medium",
      scanScope: "diff",
      moduleCatalogue: "terraform-aws-modules/vpc/aws ~> 5.0",
    });
    expect(ctx.toolState.backgroundProcesses.size).toBe(0);
    expect(ctx.toolState.usageEntries).toEqual([]);
    expect(existsSync(ctx.tmpdir)).toBe(true);
  });
});

describe("setLogSink", () => {
  it("routes log output to stderr (stdout must stay clean for stdio JSON-RPC)", () => {
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    setLogSink("stderr");
    log.info("diagnostic line");
    log.warning("careful");
    log.error("broken");

    const stderrText = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
    expect(stderrText).toContain("diagnostic line");
    expect(stderrText).toContain("warning: careful");
    expect(stderrText).toContain("error: broken");
    expect(stdoutWrite).not.toHaveBeenCalled();
  });
});
