import { describe, expect, it } from "vitest";
import { parseModuleBlocks } from "#app/mcp/modules";
import { tfJsonToHcl } from "#app/mcp/terraform/jsonConfig";
import { parseMovedBlocks } from "#app/mcp/terraform/refactor/movedBlocks";
import { parseResourcesWithArgs } from "#app/mcp/terraform/refactor/resources";
import { guardVersionConstraints } from "#app/mcp/terraform/versionGuard";

describe("tfJsonToHcl", () => {
  it("keeps resources with their count and for_each", () => {
    const hcl = tfJsonToHcl(
      JSON.stringify({
        resource: {
          aws_db_instance: {
            main: { count: 3, engine: "postgres" },
            other: [{ for_each: "$" + "{var.dbs}" }],
          },
          aws_s3_bucket: { b: { count: "2" } },
        },
      }),
    );
    expect(hcl).not.toBeNull();
    const found = parseResourcesWithArgs(hcl ?? "").map((r) => [
      r.type,
      r.name,
      r.multiplicity?.kind,
      r.multiplicity?.expression,
    ]);
    expect(found).toEqual([
      ["aws_db_instance", "main", "count", "3"],
      ["aws_db_instance", "other", "for_each", "var.dbs"],
      ["aws_s3_bucket", "b", "count", '"2"'],
    ]);
  });

  it("keeps module calls, moved blocks and required providers", () => {
    const hcl =
      tfJsonToHcl(
        JSON.stringify({
          module: { db: { source: "terraform-aws-modules/rds/aws", version: "6.0.0", count: 0 } },
          moved: [{ from: "aws_db_instance.a", to: "aws_db_instance.b" }],
          terraform: [
            { required_providers: { aws: { source: "hashicorp/aws", version: "~> 5.0" } } },
          ],
        }),
      ) ?? "";
    expect(parseModuleBlocks(hcl).map((m) => [m.name, m.version])).toEqual([["db", "6.0.0"]]);
    expect(parseMovedBlocks(hcl)).toEqual([{ from: "aws_db_instance.a", to: "aws_db_instance.b" }]);
    const bumped = tfJsonToHcl(
      JSON.stringify({
        terraform: [
          { required_providers: { aws: { source: "hashicorp/aws", version: "~> 6.0" } } },
        ],
      }),
    );
    const verdict = guardVersionConstraints(
      [{ path: "a.tf.json", hcl }],
      [{ path: "a.tf.json", hcl: bumped ?? "" }],
    );
    expect(verdict.crossing.map((c) => c.name)).toEqual(["aws"]);
  });

  it("returns null for what it cannot read, never an empty config", () => {
    expect(tfJsonToHcl("{ not json")).toBeNull();
    expect(tfJsonToHcl("[]")).toBeNull();
    expect(tfJsonToHcl(JSON.stringify({ resource: { 'a"b': { x: {} } } }))).toBeNull();
    expect(tfJsonToHcl(JSON.stringify({ resource: "x" }))).toBeNull();
  });
});
