import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compareText } from "#app/mcp/terraform/text";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

/**
 * `localeCompare` calls the scanner code keeps, by file, with why. Each names its locale ("en"),
 * so it does not follow the machine's.
 */
const KEPT: Record<string, { count: number; why: string }> = {
  "src/mcp/terraform/findings.ts": {
    count: 1,
    why: "numbers same-line duplicates inside a lineage fingerprint; reordering would renumber fingerprints baselines already hold",
  },
};

describe("compareText", () => {
  it("orders by code unit, whatever the machine's locale", () => {
    const ids = ["checkov:CKV_AZURE_1", "b.tf", "checkov:CKV_AWS_1", "B.tf", "a_b", "a-b"];
    expect([...ids].sort(compareText)).toEqual([
      "B.tf",
      "a-b",
      "a_b",
      "b.tf",
      "checkov:CKV_AWS_1",
      "checkov:CKV_AZURE_1",
    ]);
    expect(compareText("x", "x")).toBe(0);
  });
});

describe("the scanner code sorts without the machine's locale", () => {
  const scanFiles = execFileSync(process.execPath, ["scripts/check-scan-boundary.ts", "--list"], {
    cwd: repoRoot,
    encoding: "utf8",
  })
    .split("\n")
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));

  it("lists the scanner files (guards the listing itself)", () => {
    expect(scanFiles).toContain("src/mcp/terraform/findings.ts");
    expect(scanFiles.length).toBeGreaterThan(100);
  });

  it("calls localeCompare only where KEPT says why, and always with a locale", () => {
    const found: Record<string, number> = {};
    const unpinned: string[] = [];
    for (const file of scanFiles) {
      const text = readFileSync(join(repoRoot, file), "utf8");
      for (const m of text.matchAll(/\.localeCompare\(([^()]|\([^()]*\))*\)/g)) {
        found[file] = (found[file] ?? 0) + 1;
        if (!/,\s*"en"\s*\)$/.test(m[0])) unpinned.push(`${file}: ${m[0]}`);
      }
    }
    expect(unpinned).toEqual([]);
    expect(found).toEqual(Object.fromEntries(Object.entries(KEPT).map(([f, k]) => [f, k.count])));
  });
});
