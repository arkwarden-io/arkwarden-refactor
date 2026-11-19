/**
 * The scanner versions are written out by hand in the Dockerfile, in the CI
 * workflows that build the same toolchain, and in the templates customers copy.
 * No updater reads ARG-shaped pins, so nothing keeps them equal except this
 * test: a bump that lands in one place and not the others fails here instead
 * of leaving the image, CI and the shipped templates on different tools.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string): string => readFileSync(join(repoRoot, rel), "utf8");

const dockerfile = read("Dockerfile");

function dockerArg(name: string): string {
  const value = new RegExp(`^ARG ${name}=(\\S+)`, "m").exec(dockerfile)?.[1];
  if (!value) throw new Error(`Dockerfile has no ARG ${name}`);
  return value;
}

const TF = dockerArg("TF_VERSION");
const TFLINT = dockerArg("TFLINT_VERSION");
const TRIVY = dockerArg("TRIVY_VERSION");
const CHECKOV = dockerArg("CHECKOV_VERSION");

describe("Dockerfile scanner pins match every other place they are written", () => {
  it("reads versions in the shape this test expects (guards the parser)", () => {
    expect(TF).toMatch(/^\d+\.\d+\.\d+$/);
    expect(TFLINT).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(TRIVY).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(CHECKOV).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("eval-scan.yml installs the same terraform, tflint, trivy and checkov", () => {
    const text = read(".github/workflows/eval-scan.yml");
    expect(/TF_VERSION: "([^"]+)"/.exec(text)?.[1]).toBe(TF);
    expect(/tflint_version: (\S+)/.exec(text)?.[1]).toBe(TFLINT);
    expect(/^\s+version: (v[\d.]+)/m.exec(text)?.[1]).toBe(TRIVY);
    expect(/checkov==([\d.]+)/.exec(text)?.[1]).toBe(CHECKOV);
  });

  it("plan-oracle.yml installs the same terraform", () => {
    const text = read(".github/workflows/plan-oracle.yml");
    expect(/TF_VERSION: "([^"]+)"/.exec(text)?.[1]).toBe(TF);
  });

  it("supply-chain.yml scans with the same trivy", () => {
    const text = read(".github/workflows/supply-chain.yml");
    expect(/TRIVY_VERSION: (\S+)/.exec(text)?.[1]).toBe(TRIVY);
  });

  it("the README template pins the same trivy and checkov", () => {
    const text = read("README.md");
    expect(/^\s+version: (v[\d.]+)/m.exec(text)?.[1]).toBe(TRIVY);
    expect(/checkov==([\d.]+)/.exec(text)?.[1]).toBe(CHECKOV);
  });
});
