import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ReviewLabels, scoreDelta, scoreReview } from "./reviewScoring.ts";

const labels: ReviewLabels = {
  description: "t",
  introduced_resources: ["aws_security_group.bastion"],
  tolerated_resources: ["aws_s3_bucket.logs"],
  issues: [
    { id: "open-ssh", kind: "scanner", file: "network.tf", resource: "aws_security_group.bastion" },
    {
      id: "pin",
      kind: "judgement",
      file: "versions.tf",
      lines: [4, 7],
      keywords: ["constraint"],
    },
  ],
};

const HEAD: Record<string, string> = {
  "network.tf": 'resource "aws_security_group" "bastion" {\n  name = "b"\n\n  ingress {}\n}\n',
  "versions.tf":
    'terraform {\n  required_providers {\n    aws = {\n      source  = "hashicorp/aws"\n      version = ">= 4.0"\n    }\n  }\n}\n',
};
const read = (f: string) => HEAD[f] ?? null;

describe("scoreDelta", () => {
  it("scores by resource: tolerated is fine, unlabelled is a false positive, a missing one lowers recall", () => {
    const score = scoreDelta(labels, [
      { resource: "aws_security_group.bastion", rule: "trivy:AWS-0107" },
      { resource: "aws_s3_bucket.logs", rule: "checkov:CKV_AWS_18" },
      { resource: "aws_instance.web", rule: "trivy:AWS-0028" },
      { resource: null, rule: "terraform-fmt:fmt" },
    ]);
    expect(score.precision).toBe(0.5);
    expect(score.recall).toBe(1);
    expect(score.falsePositives).toEqual([
      "trivy:AWS-0028 on aws_instance.web",
      "terraform-fmt:fmt on (no resource)",
    ]);
    expect(scoreDelta(labels, []).recall).toBe(0);
  });

  it("scores a finding outside any resource by its file", () => {
    const pin = { ...labels, introduced_resources: [], introduced_files: ["versions.tf"] };
    const found = { resource: null, rule: "infraweaver:unpinned-provider-version" };
    expect(scoreDelta(pin, [{ ...found, file: "versions.tf" }])).toMatchObject({
      precision: 1,
      recall: 1,
    });
    expect(scoreDelta(pin, [{ ...found, file: "main.tf" }])).toMatchObject({
      precision: 0,
      recall: 0,
      missed: ["file:versions.tf"],
    });
  });

  it("reports n/a rather than a perfect score for an empty denominator", () => {
    expect(scoreDelta({ ...labels, introduced_resources: [] }, [])).toMatchObject({
      precision: null,
      recall: null,
    });
  });
});

describe("scoreReview", () => {
  it("matches a comment to an issue by file and resource span, and a judgement by keyword too", () => {
    const score = scoreReview(
      labels,
      [
        {
          path: "network.tf",
          line: 4,
          body: "🚨 SSH open to the world\n\n✅ **Proven by re-scan** — ok",
        },
        { path: "versions.tf", line: 5, body: "⚠️ this loosens the provider pin" },
        { path: "versions.tf", line: 5, body: "⚠️ the constraint now admits 4.x" },
        { path: "network.tf", line: 9, body: "ℹ️ outside the block" },
      ],
      read,
    );
    expect(score.matched).toEqual([
      { issue: "open-ssh", comment: 0 },
      { issue: "pin", comment: 2 },
    ]);
    expect(score.unmatched).toEqual([1, 3]);
    expect(score.precision).toBe(0.5);
    expect(score.recall).toBe(1);
    expect(score.suggestions).toEqual({ proven: 1, unproven: 0, provenRate: 1 });
  });

  it("counts a multi-line comment overlapping the span", () => {
    const score = scoreReview(
      labels,
      [{ path: "network.tf", start_line: 4, line: 8, body: "x" }],
      read,
    );
    expect(score.missed).toEqual(["pin"]);
    expect(score.recall).toBe(0.5);
  });
});

describe("the committed review cases", () => {
  const dir = join(import.meta.dirname, "review-cases");
  const cases = readdirSync(dir);

  it("exist, and every one has a base, a head and labels that parse", () => {
    expect(cases.length).toBeGreaterThanOrEqual(8);
    for (const c of cases) {
      const l = JSON.parse(readFileSync(join(dir, c, "labels.json"), "utf-8")) as ReviewLabels;
      expect(l.description, c).toBeTruthy();
      expect(Array.isArray(l.introduced_resources), c).toBe(true);
      expect(readdirSync(join(dir, c, "base")).length, c).toBeGreaterThan(0);
      expect(readdirSync(join(dir, c, "head")).length, c).toBeGreaterThan(0);
    }
  });

  it("label only resources and spans that exist in the head", () => {
    for (const c of cases) {
      const l = JSON.parse(readFileSync(join(dir, c, "labels.json"), "utf-8")) as ReviewLabels;
      const readCase = (f: string) => {
        try {
          return readFileSync(join(dir, c, "head", f), "utf-8");
        } catch {
          return null;
        }
      };
      for (const issue of l.issues) {
        expect(readCase(issue.file), `${c}: ${issue.file}`).not.toBeNull();
        if (issue.resource) {
          // a comment on the first line of the resource must match its own issue
          const src = readCase(issue.file) ?? "";
          const [type, name] = issue.resource.split(".");
          const line = src.split("\n").findIndex((l) => l.includes(`"${type}" "${name}"`)) + 1;
          expect(line, `${c}: ${issue.resource}`).toBeGreaterThan(0);
          const hit = scoreReview(
            { ...l, issues: [issue] },
            [{ path: issue.file, line, body: (issue.keywords ?? ["x"]).join(" ") }],
            readCase,
          );
          expect(hit.recall, `${c}: ${issue.id}`).toBe(1);
        }
      }
    }
  });
});
