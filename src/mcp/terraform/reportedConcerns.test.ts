import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { annotateConcerns, inChangedFiles } from "#app/mcp/terraform/reportedConcerns";
import { type Concern, SEVERITY_RANK } from "#app/mcp/terraform/types";

function concern(overrides: Partial<Concern> = {}): Concern {
  return {
    id: "abc123def456",
    source: "trivy",
    rule_id: "trivy:AVD-AWS-0088",
    severity: "high",
    category: "security",
    evidence: "S3 bucket is not encrypted",
    location: { file: "main.tf", line: 12 },
    remediation_hint: null,
    ...overrides,
  };
}

const dirs: string[] = [];
const tmpCwd = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "reported-concerns-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("annotateConcerns", () => {
  it("keeps in-scope Terraform concerns at or above the threshold, deduped and sorted", () => {
    const raw = [
      concern({ id: "low", severity: "low", location: { file: "a.tf", line: 1 } }),
      concern({ id: "crit", severity: "critical", location: { file: "b.tf", line: 1 } }),
      concern({ id: "crit", severity: "critical", location: { file: "b.tf", line: 1 } }),
      concern({ id: "md", severity: "high", location: { file: "README.md", line: 1 } }),
      concern({ id: "out", severity: "high", location: { file: "c.tf", line: 1 } }),
    ];
    const kept = annotateConcerns(raw, {
      cwd: tmpCwd(),
      minRank: SEVERITY_RANK.medium,
      inScope: (c) => c.location.file !== "c.tf",
    });
    expect(kept.map((c) => c.id)).toEqual(["crit"]);
  });

  it("takes the caller's notion of a Terraform file", () => {
    const raw = [concern({ id: "md", location: { file: "README.md", line: 1 } })];
    const kept = annotateConcerns(raw, {
      cwd: tmpCwd(),
      minRank: SEVERITY_RANK.low,
      isTerraform: () => true,
    });
    expect(kept.map((c) => c.id)).toEqual(["md"]);
  });
});

describe("inChangedFiles", () => {
  it("keeps every concern when there is no changed-file set", () => {
    expect(inChangedFiles(null)(concern())).toBe(true);
  });

  it("matches a concern's file against the changed set, whatever its separators", () => {
    const keep = inChangedFiles(new Set(["infra/main.tf"]));
    expect(keep(concern({ location: { file: "./infra/main.tf", line: 1 } }))).toBe(true);
    expect(keep(concern({ location: { file: "infra\\main.tf", line: 1 } }))).toBe(true);
    expect(keep(concern({ location: { file: "infra/other.tf", line: 1 } }))).toBe(false);
  });
});
