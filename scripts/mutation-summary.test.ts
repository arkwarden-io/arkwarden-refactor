import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_BYTES, type MutationReport, renderSummary } from "./mutation-summary.ts";

function mutants(counts: Record<string, number>): { status: string }[] {
  return Object.entries(counts).flatMap(([status, n]) =>
    Array.from({ length: n }, () => ({ status })),
  );
}

describe("mutation summary", () => {
  it("scores the way Stryker does: errors and ignored mutants count on neither side", () => {
    const report: MutationReport = {
      files: {
        "src/a.ts": {
          mutants: mutants({
            Killed: 6,
            Timeout: 1,
            Survived: 2,
            NoCoverage: 1,
            Ignored: 5,
            RuntimeError: 3,
          }),
        },
      },
      thresholds: { break: 72 },
    };
    const out = renderSummary(report);
    expect(out).toContain("## Mutation score: 70.00%");
    expect(out).toContain("- killed: 6 · timeout: 1 · survived: 2 · no coverage: 1");
    expect(out).toContain("- break threshold: 72%");
    expect(out).toContain("| `src/a.ts` | 70.00% | 2 | 1 |");
  });

  it("lists the weakest module first", () => {
    const out = renderSummary({
      files: {
        "src/strong.ts": { mutants: mutants({ Killed: 9, Survived: 1 }) },
        "src/weak.ts": { mutants: mutants({ Killed: 1, Survived: 9 }) },
      },
    });
    expect(out.indexOf("src/weak.ts")).toBeLessThan(out.indexOf("src/strong.ts"));
  });

  it("stays under the byte cap however large the report, and says what it left out", () => {
    // A report far beyond anything real: the cap, not the input, bounds the output.
    const files: MutationReport["files"] = {};
    for (let i = 0; i < 20_000; i++) {
      files[`src/some/deeply/nested/module-${i}.ts`] = {
        mutants: mutants({ Killed: i % 7, Survived: 1 }),
      };
    }
    const out = renderSummary({ files });
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
    expect(out).toMatch(/_\d+ more module\(s\) omitted to stay under the summary size limit\._/);
    expect(out.startsWith("## Mutation score: ")).toBe(true);

    const tight = renderSummary({ files }, 2_000);
    expect(Buffer.byteLength(tight)).toBeLessThanOrEqual(2_000);
  });

  it("reports n/a rather than dividing by zero on an empty report", () => {
    expect(renderSummary({ files: {} })).toContain("## Mutation score: n/a");
  });
});
