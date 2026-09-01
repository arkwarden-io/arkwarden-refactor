import { describe, expect, it } from "vitest";
import {
  findUnpinnedModules,
  scanUnpinnedModules,
} from "#app/mcp/terraform/moduleVersionConstraints";
import type { SourceFile } from "#app/mcp/terraform/tree";

const file = (path: string, hcl: string): SourceFile => ({ path, hcl });

const moduleCall = (name: string, source: string, version?: string): string =>
  [
    `module "${name}" {`,
    `  source = "${source}"`,
    ...(version === undefined ? [] : [`  version = "${version}"`]),
    "}",
  ].join("\n");

describe("unpinned registry module constraints", () => {
  it("reports a constraint that admits more than one major", () => {
    const found = findUnpinnedModules([
      file("main.tf", moduleCall("vpc", "terraform-aws-modules/vpc/aws", ">= 3.0")),
    ]);
    expect(found).toHaveLength(1);
    expect(found[0]?.name).toBe("vpc");
    expect(found[0]?.version).toBe(">= 3.0");
  });

  it("reports a registry module with no `version` at all", () => {
    // the strongest form of the same defect: `init` takes the newest published
    // release, so the repo's next run can adopt a major nobody chose.
    const found = findUnpinnedModules([
      file("main.tf", moduleCall("vpc", "terraform-aws-modules/vpc/aws")),
    ]);
    expect(found).toHaveLength(1);
    expect(found[0]?.version).toBeNull();
    expect(scanUnpinnedModules([file("main.tf", moduleCall("vpc", "a/b/c"))])[0]?.evidence).toMatch(
      /no `version` constraint/,
    );
  });

  it("does NOT report a constraint confined to one major", () => {
    // the same boundary the provider rule and the push guardrail draw. Flagging
    // `~> 5.0` would bury the cases that matter.
    expect(
      findUnpinnedModules([
        file("main.tf", moduleCall("vpc", "terraform-aws-modules/vpc/aws", "~> 5.0")),
        file("exact.tf", moduleCall("db", "terraform-aws-modules/rds/aws", "5.8.1")),
      ]),
    ).toEqual([]);
  });

  it("does NOT judge a git module — a `?ref=` has no major to cross", () => {
    expect(
      findUnpinnedModules([
        file("main.tf", moduleCall("vpc", "git::https://github.com/acme/tf-vpc.git?ref=v1.2.0")),
        file("branch.tf", moduleCall("db", "git::https://github.com/acme/tf-db.git?ref=main")),
      ]),
    ).toEqual([]);
  });

  it("does NOT judge a local module", () => {
    expect(findUnpinnedModules([file("main.tf", moduleCall("vpc", "./modules/vpc"))])).toEqual([]);
  });

  it("reports one finding per source+constraint, not one per call site", () => {
    // a module called from four roots with the same loose pin is one thing to
    // fix; four findings would be four PRs' worth of noise for one edit.
    const found = findUnpinnedModules([
      file("env/dev/main.tf", moduleCall("vpc", "terraform-aws-modules/vpc/aws", ">= 3.0")),
      file("env/prod/main.tf", moduleCall("vpc", "terraform-aws-modules/vpc/aws", ">= 3.0")),
    ]);
    expect(found).toHaveLength(1);
    expect(found[0]?.file).toBe("env/dev/main.tf");
  });

  it("anchors the finding on the module block's own line", () => {
    const hcl = ["# a comment", "", moduleCall("vpc", "a/b/c", ">= 1.0")].join("\n");
    expect(findUnpinnedModules([file("main.tf", hcl)])[0]?.line).toBe(3);
  });

  it("carries the rule id, band severity and an actionable hint", () => {
    const concerns = scanUnpinnedModules([
      file("main.tf", moduleCall("vpc", "terraform-aws-modules/vpc/aws", ">= 3.0")),
    ]);
    expect(concerns).toHaveLength(1);
    expect(concerns[0]?.rule_id).toBe("infraweaver:unpinned-module-version");
    expect(concerns[0]?.remediation_hint).toMatch(/~> 5\.0/);
  });
});
