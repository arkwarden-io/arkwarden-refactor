import { describe, expect, it } from "vitest";
import {
  LEARNINGS_SHRINK_BUDGET,
  MAX_LEARNINGS_LENGTH,
  truncateAtLineBoundary,
  truncateKeepingNew,
} from "#app/utils/cloud/learningsTruncate";

describe("truncateAtLineBoundary", () => {
  it("returns the body unchanged when within the cap", () => {
    expect(truncateAtLineBoundary("short body", 100)).toBe("short body");
    expect(truncateAtLineBoundary("exact", 5)).toBe("exact");
  });

  it("truncates at the last newline before the cap", () => {
    const body = "line one\nline two\nline three tail beyond";
    const result = truncateAtLineBoundary(body, 25);
    expect(result).toBe("line one\nline two");
  });

  it("hard-slices when the head contains no newline", () => {
    const body = "x".repeat(50);
    expect(truncateAtLineBoundary(body, 10)).toBe("x".repeat(10));
  });

  it("hard-slices when the head starts with a newline (lastNewline at 0)", () => {
    const body = `\n${"y".repeat(50)}`;
    expect(truncateAtLineBoundary(body, 10)).toBe(`\n${"y".repeat(9)}`);
  });

  it("hard-slices instead of discarding a giant trailing line", () => {
    // one short line, then a single line far longer than the 4096 tolerance
    const body = `header\n${"z".repeat(10_000)}`;
    const cap = 6000;
    const result = truncateAtLineBoundary(body, cap);
    // keeping only "header" would discard ~6KB; the hard slice is preferred
    expect(result).toHaveLength(cap);
    expect(result.startsWith("header\n")).toBe(true);
  });

  it("exports a six-figure cap for the learnings body", () => {
    expect(MAX_LEARNINGS_LENGTH).toBe(100_000);
  });
});

describe("truncateKeepingNew", () => {
  const seedLines = ["## Build", ...Array.from({ length: 10 }, (_, i) => `- old fact ${i}`)];
  const seed = seedLines.join("\n");

  it("returns a body that fits untouched", () => {
    expect(truncateKeepingNew(seed, 1000, seed)).toBe(seed);
  });

  it("keeps what the run appended and drops the oldest tail instead", () => {
    const body = `${seed}\n- new fact A\n- new fact B`;
    const result = truncateKeepingNew(body, body.length - 25, seed);
    expect(result.length).toBeLessThanOrEqual(body.length - 25);
    expect(result).toContain("- new fact A");
    expect(result).toContain("- new fact B");
    expect(result).toContain("## Build");
    expect(result).toContain("- old fact 0");
    expect(result).not.toContain("- old fact 9");
  });

  it("keeps a heading the run added, and every heading", () => {
    const body = `${seed}\n## Deploy\n- new fact`;
    const result = truncateKeepingNew(body, 60, seed);
    expect(result).toContain("## Deploy");
    expect(result).toContain("- new fact");
  });

  it("falls back to the tail cut when the run's own text exceeds the cap", () => {
    const fresh = `${"- new line\n".repeat(50)}`;
    const body = `${seed}\n${fresh}`;
    const result = truncateKeepingNew(body, 100, seed);
    expect(result.length).toBeLessThanOrEqual(100);
  });

  it("sets the shrink budget at half the hard cap", () => {
    expect(LEARNINGS_SHRINK_BUDGET).toBe(50_000);
    expect(LEARNINGS_SHRINK_BUDGET).toBeLessThan(MAX_LEARNINGS_LENGTH);
  });
});
