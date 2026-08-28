import { describe, expect, it } from "vitest";
import {
  findSupersededResources,
  scanSupersededResources,
} from "#app/mcp/terraform/supersededResources";

describe("findSupersededResources", () => {
  it("finds all three superseded forms with their header lines", () => {
    const hcl = `resource "aws_launch_configuration" "web" {
  image_id = "ami-1"
}
resource "aws_elb" "classic" {
  listener {
    instance_port = 80
  }
}
data "template_file" "init" {
  template = "x"
}`;
    const hits = findSupersededResources(hcl);
    expect(hits.map((h) => `${h.supersession.type}:${h.line}`)).toEqual([
      "aws_launch_configuration:1",
      "aws_elb:4",
      "template_file:9",
    ]);
  });

  it("keyword matters — a RESOURCE named template_file is not the data source", () => {
    expect(findSupersededResources(`resource "template_file" "x" {}`)).toEqual([]);
    expect(findSupersededResources(`data "aws_elb" "x" {}`)).toEqual([]);
  });

  it("says nothing about the modern forms", () => {
    const hcl = `resource "aws_launch_template" "web" {}
resource "aws_lb" "app" {}`;
    expect(findSupersededResources(hcl)).toEqual([]);
  });
});

describe("scanSupersededResources (the native rule)", () => {
  it("emits one advisory concern per site, naming the replacement", () => {
    const concerns = scanSupersededResources([
      { path: "asg.tf", hcl: `resource "aws_launch_configuration" "web" {}` },
    ]);
    expect(concerns).toHaveLength(1);
    expect(concerns[0]).toMatchObject({
      rule_id: "infraweaver:superseded-resource-type",
      severity: "low",
      category: "correctness",
      location: { file: "asg.tf", line: 1 },
    });
    expect(concerns[0]?.remediation_hint).toContain("aws_launch_template");
    // the migration alters the resource set — the hint must say so rather than
    // inviting an equivalence-proven rewrite.
    expect(concerns[0]?.remediation_hint).toMatch(/ALTERS the resource set/);
  });

  it("is silent on a clean tree", () => {
    expect(
      scanSupersededResources([{ path: "main.tf", hcl: `resource "aws_lb" "app" {}` }]),
    ).toEqual([]);
  });
});
