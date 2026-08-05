import { describe, expect, it } from "vitest";
import type { ModuleInterface } from "#app/mcp/modules";
import { parseModuleInterface } from "#app/mcp/modules";
import {
  buildModuleReadme,
  readFooterGitHead,
} from "#app/mcp/terraform/moduleDocs";

/** a fixture module interface parsed from real HCL — the same machinery the
 * tool uses, so the table is grounded in variable/output blocks, not fixtures
 * hand-shaped to pass. */
const FIXTURE_HCL = `
variable "bucket_name" {
  type        = string
  description = "Name of the log bucket"
}

variable "retention_days" {
  type    = number
  default = 30
}

output "bucket_arn" {
  description = "ARN of the created bucket"
  value       = aws_s3_bucket.logs.arn
}
`;

function fixtureInterface(): ModuleInterface {
  return parseModuleInterface(FIXTURE_HCL);
}

const BASE = {
  moduleDir: "modules/logging",
  iface: fixtureInterface(),
  version: "0.3.0",
  gitHead: "abc1234def5678",
};

describe("buildModuleReadme", () => {
  it("renders the interface table from parsed HCL — descriptions verbatim, empty when absent", () => {
    const md = buildModuleReadme(BASE);
    expect(md).toContain("# `logging` module");
    // required (no default) vs optional, description verbatim / empty.
    expect(md).toContain(
      "| `bucket_name` | `string` | **yes** | Name of the log bucket |",
    );
    expect(md).toContain("| `retention_days` | `number` | no |  |");
    expect(md).toContain("| `bucket_arn` | ARN of the created bucket |");
    // no refactor input → no provenance section.
    expect(md).not.toContain("## Refactor provenance");
  });

  it("words the verdict exactly as the evidence layer and lists the moves", () => {
    const md = buildModuleReadme({
      ...BASE,
      refactor: {
        verdict: "equivalence-proven",
        moves: [
          {
            from: "aws_s3_bucket.logs",
            to: "module.logging.aws_s3_bucket.logs",
          },
        ],
      },
    });
    expect(md).toContain("Verdict: `equivalence-proven`");
    expect(md).toContain(
      "- `aws_s3_bucket.logs` → `module.logging.aws_s3_bucket.logs`",
    );
    expect(md).toContain("proven behaviour-preserving");
  });

  it("never claims behaviour preservation without a passing proof", () => {
    const failed = buildModuleReadme({
      ...BASE,
      refactor: { verdict: "equivalence-failed", moves: [] },
    });
    expect(failed).toContain("Verdict: `equivalence-failed`");
    expect(failed).toContain("did NOT pass");
    expect(failed).not.toContain("proven behaviour-preserving");

    const unproven = buildModuleReadme({
      ...BASE,
      refactor: { verdict: "proposed-unproven", moves: [] },
    });
    expect(unproven).toContain("Verdict: `proposed-unproven`");
    expect(unproven).toContain("asserts nothing about runtime behaviour");
    expect(unproven).not.toContain("proven behaviour-preserving");
  });

  it("carries the metadata footer with the Infragram diagram placeholder (no built-in diagram)", () => {
    const md = buildModuleReadme(BASE);
    expect(md).toContain("generated-by: infraweaver");
    expect(md).toContain("infraweaver-version: 0.3.0");
    expect(md).toContain("git-head: abc1234def5678");
    expect(md).toContain(
      "diagram: placeholder — link a Infragram-rendered architecture diagram",
    );
    expect(md).not.toContain("```mermaid");
  });

  it("is deterministic — identical inputs produce byte-identical output (snapshot)", () => {
    const args = {
      ...BASE,
      refactor: {
        verdict: "equivalence-proven" as const,
        moves: [
          {
            from: "aws_s3_bucket.logs",
            to: "module.logging.aws_s3_bucket.logs",
          },
        ],
      },
    };
    expect(buildModuleReadme(args)).toBe(buildModuleReadme(args));
    expect(buildModuleReadme(args)).toMatchSnapshot();
  });

  it("records git-head: unknown when git was unavailable", () => {
    const md = buildModuleReadme({ ...BASE, gitHead: null });
    expect(md).toContain("git-head: unknown");
  });
});

describe("readFooterGitHead", () => {
  it("reads the head back from a generated README (the incremental-refresh key)", () => {
    const md = buildModuleReadme(BASE);
    expect(readFooterGitHead(md)).toBe("abc1234def5678");
  });

  it("returns null for a missing / hand-written / head-less README", () => {
    expect(readFooterGitHead(null)).toBeNull();
    expect(readFooterGitHead("# my module\nhand-written docs")).toBeNull();
    expect(
      readFooterGitHead(buildModuleReadme({ ...BASE, gitHead: null })),
    ).toBeNull();
  });
});
