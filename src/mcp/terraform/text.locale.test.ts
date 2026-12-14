/**
 * The scanner's output does not depend on the machine's locale. Each test runs with
 * `localeCompare` collating as Estonian does (et-EE puts `z` before `w`, so `CKV_AZURE_1` sorts
 * before `CKV_AWS_1`, and folds case), which is what an unpinned sort would do on such a runner.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectEnvironmentTwins, discoverTerraformRoots, groupFilesByDir } from "#app/mcp/roots";
import { nextBaseline } from "#app/mcp/terraform/baseline";
import { buildSarifReport } from "#app/mcp/terraform/findings";
import { computeScanDelta } from "#app/mcp/terraform/scanDelta";
import { treeLayout } from "#app/mcp/terraform/treeLayout";
import { type Concern, sortConcerns } from "#app/mcp/terraform/types";
import { collateAs } from "../../../test/collation.ts";

let restore: () => void = () => {};
const dirs: string[] = [];
beforeEach(() => {
  restore = collateAs("et-EE");
});
afterEach(() => {
  restore();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function concern(rule: string, file = "main.tf", line = 1): Concern {
  return {
    id: `checkov|${rule}|${file}|${line}`,
    source: "checkov",
    rule_id: `checkov:${rule}`,
    severity: "high",
    category: "security",
    evidence: "e",
    location: { file, line },
    remediation_hint: null,
  };
}

function tree(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), "locale-"));
  dirs.push(d);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(d, rel)), { recursive: true });
    writeFileSync(join(d, rel), text);
  }
  return d;
}

const PROVIDER = 'provider "aws" {\n  region = "eu-west-1"\n}\n';

describe("scanner output under a non-English locale", () => {
  it("the collation stand-in really differs from code-unit order (guards the test)", () => {
    expect("CKV_AZURE_1".localeCompare("CKV_AWS_1")).toBeLessThan(0);
  });

  it("orders the SARIF rules by code unit", () => {
    const rules = buildSarifReport([
      concern("CKV_AZURE_1"),
      concern("CKV_AWS_1"),
      concern("CKV2_AWS_6"),
    ]).runs?.[0]?.tool?.driver?.rules?.map((r) => r.id);
    expect(rules).toEqual(["checkov:CKV2_AWS_6", "checkov:CKV_AWS_1", "checkov:CKV_AZURE_1"]);
  });

  it("writes the baseline's index and resolved ledger in code-unit order, like its keys", () => {
    // keys are hex digests, which sort alike either way; a ledger key carried over from an older
    // or hand-written file need not be
    const previous = { version: 1 as const, created: "2026-01-01", keys: ["key-AZURE", "key-AWS"] };
    const next = nextBaseline(
      [concern("CKV_AZURE_1"), concern("CKV_AWS_1")],
      previous,
      "2026-02-01",
    );
    expect(Object.keys(next.index ?? {})).toEqual(next.keys);
    expect((next.resolved ?? []).map((r) => r.key)).toEqual(["key-AWS", "key-AZURE"]);
  });

  it("orders the root modules, the files by directory and the environment twins by code unit", () => {
    const cwd = tree({ "azure/main.tf": PROVIDER, "aws/main.tf": PROVIDER, "B/main.tf": PROVIDER });
    expect(discoverTerraformRoots(cwd).map((r) => r.dir)).toEqual(["B", "aws", "azure"]);
    const files = ["azure/a.tf", "aws/a.tf"].map((path) => ({ path, hcl: "" }));
    expect(groupFilesByDir(files).map(([dir]) => dir)).toEqual(["aws", "azure"]);
    const twins = detectEnvironmentTwins([
      "stacks/zone/dev",
      "stacks/zone/prod",
      "stacks/web/dev",
      "stacks/web/prod",
      "envs/qa/app",
      "envs/dev/app",
    ]);
    expect(twins.map((g) => g.pattern)).toEqual([
      "envs/{env}/app",
      "stacks/web/{env}",
      "stacks/zone/{env}",
    ]);
  });

  it("lists a scan delta's findings by file and rule in code-unit order", () => {
    const headConcerns = [concern("CKV_AZURE_1"), concern("CKV_AWS_1")];
    const d = computeScanDelta({
      base: [],
      head: headConcerns,
      readBase: () => null,
      readHead: () => null,
      moved: new Map(),
      moduleSources: () => new Map(),
      headAddresses: () => new Set(),
      baseAddresses: () => new Set(),
    });
    expect(d.introduced.map((f) => f.concern.rule_id)).toEqual([
      "checkov:CKV_AWS_1",
      "checkov:CKV_AZURE_1",
    ]);
  });

  it("loads *.auto.tfvars in Terraform's own order, which is by byte, not by collation", () => {
    const cwd = tree({
      "main.tf": PROVIDER,
      "b.auto.tfvars": "",
      "B.auto.tfvars": "",
      "a.auto.tfvars": "",
    });
    const root = treeLayout(cwd).roots.find((r) => r.dir === "");
    expect(root?.autoVarFiles).toEqual(["B.auto.tfvars", "a.auto.tfvars", "b.auto.tfvars"]);
  });

  it("orders concerns of one severity by id in code-unit order", () => {
    expect(
      sortConcerns([concern("CKV_AZURE_1"), concern("CKV_AWS_1")]).map((c) => c.rule_id),
    ).toEqual(["checkov:CKV_AWS_1", "checkov:CKV_AZURE_1"]);
  });
});
