// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

interface Step {
  id?: string;
  uses?: string;
  if?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
}

/**
 * ArkWarden Scan is the scanner; Refactor fixes. A workflow that only wants findings, the SARIF
 * and the gate runs Scan's Action, which needs no model, so the example must not run Refactor's
 * `mode: assess` or hand a model key to the scan.
 */
describe("examples/code-scanning-pr-checks.yml", () => {
  const text = read("examples/code-scanning-pr-checks.yml");
  const doc = parse(text) as { jobs: Record<string, { steps: Step[] }> };
  const steps = Object.values(doc.jobs).flatMap((job) => job.steps);
  const scan = steps.find((s) => (s.uses ?? "").startsWith("arkwarden-io/arkwarden-scan@"));

  it("scans with ArkWarden Scan, not Refactor's assess mode", () => {
    expect(scan?.id).toBe("arkwarden");
    expect(steps.some((s) => (s.uses ?? "").includes("arkwarden-refactor"))).toBe(false);
    expect(steps.filter((s) => s.with?.mode !== undefined)).toEqual([]);
    expect(scan?.env).toBeUndefined();
    expect(text).not.toMatch(/ANTHROPIC_API_KEY|secrets\./);
  });

  it("pins Scan by a full commit SHA with its version comment, or by the marked placeholder", () => {
    const line = text.split("\n").find((l) => l.includes("uses: arkwarden-io/arkwarden-scan@"));
    expect(line).toMatch(/arkwarden-scan@(<sha>|[0-9a-f]{40}) # v0\.\d+\b/);
    if (line?.includes("<sha>")) {
      // a placeholder no one can miss: the header says to replace it at Scan's release
      expect(text).toMatch(/<sha>[^\n]*placeholder/i);
      expect(text).toContain("Replace `<sha>`");
    }
  });

  it("uploads the scan's SARIF and gates on its findings-gate output", () => {
    const upload = steps.find((s) =>
      (s.uses ?? "").startsWith("github/codeql-action/upload-sarif@"),
    );
    expect(String(upload?.with?.sarif_file)).toContain(
      "steps.arkwarden.outputs.findings-sarif-path",
    );
    const gate = steps.find((s) => (s.if ?? "").includes("findings-gate"));
    expect(gate?.if).toBe("steps.arkwarden.outputs.findings-gate != 'pass'");
  });
});

/**
 * The Azure Pipelines and GitLab CI findings gates keep running `akw assess`, and point new
 * users at Scan's own templates.
 */
describe.each([
  ["examples/azure-pipelines/findings-gate.yml", "templates/azure-pipelines.yml"],
  ["docs/azure-devops.md", "templates/azure-pipelines.yml"],
  ["examples/gitlab-ci/findings-gate.gitlab-ci.yml", "templates/gitlab-ci.yml"],
  ["docs/gitlab.md", "templates/gitlab-ci.yml"],
])("%s", (file, template) => {
  it("points at ArkWarden Scan's template", () => {
    expect(read(file)).toContain(
      `https://github.com/arkwarden-io/arkwarden-scan/blob/main/${template}`,
    );
  });
});

describe("README.md", () => {
  it("names ArkWarden Scan as the scanner and keeps assess documented", () => {
    const text = read("README.md");
    expect(text).toContain("https://github.com/arkwarden-io/arkwarden-scan");
    expect(text).toMatch(/`mode: assess`/);
  });
});
