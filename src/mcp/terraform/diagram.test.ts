import { describe, expect, it } from "vitest";
import { buildResourceDiagram } from "#app/mcp/terraform/diagram";

describe("buildResourceDiagram", () => {
  it("emits a node per resource/data/module declaration", () => {
    const d = buildResourceDiagram([
      {
        path: "main.tf",
        content: [
          'resource "aws_vpc" "main" {',
          "  cidr_block = var.cidr",
          "}",
          'data "aws_ami" "ubuntu" {',
          "  most_recent = true",
          "}",
          'module "network" {',
          '  source = "./modules/network"',
          "}",
        ].join("\n"),
      },
    ]);
    const addresses = d.nodes.map((n) => n.address).sort();
    expect(addresses).toEqual(["aws_ami.ubuntu", "aws_vpc.main", "module.network"]);
    expect(d.nodes.find((n) => n.address === "module.network")?.kind).toBe("module");
    expect(d.mermaid.startsWith("graph LR")).toBe(true);
  });

  it("draws an edge when one block references another's address", () => {
    const d = buildResourceDiagram([
      {
        path: "net.tf",
        content: [
          'resource "aws_vpc" "main" {',
          '  cidr_block = "10.0.0.0/16"',
          "}",
          'resource "aws_subnet" "a" {',
          "  vpc_id = aws_vpc.main.id",
          "}",
        ].join("\n"),
      },
    ]);
    const vpc = d.nodes.find((n) => n.address === "aws_vpc.main");
    const subnet = d.nodes.find((n) => n.address === "aws_subnet.a");
    expect(d.edges).toContainEqual({ from: subnet?.id, to: vpc?.id });
    // edge direction: the referer (subnet) → the referenced (vpc)
    expect(d.edges).toHaveLength(1);
  });

  it("links a module reference (module.network.vpc_id)", () => {
    const d = buildResourceDiagram([
      {
        path: "main.tf",
        content: [
          'module "network" {',
          '  source = "./n"',
          "}",
          'resource "aws_instance" "web" {',
          "  subnet_id = module.network.subnet_id",
          "}",
        ].join("\n"),
      },
    ]);
    const mod = d.nodes.find((n) => n.address === "module.network");
    const web = d.nodes.find((n) => n.address === "aws_instance.web");
    expect(d.edges).toContainEqual({ from: web?.id, to: mod?.id });
  });

  it("ignores references to undeclared addresses + self-references; is deterministic", () => {
    const files = [
      {
        path: "a.tf",
        content: [
          'resource "aws_s3_bucket" "data" {',
          "  bucket = aws_s3_bucket.data.id", // self-ref → no edge
          "  logging_target = aws_s3_bucket.absent.id", // undeclared → no edge
          "}",
        ].join("\n"),
      },
    ];
    const d = buildResourceDiagram(files);
    expect(d.edges).toEqual([]);
    expect(buildResourceDiagram(files).mermaid).toBe(d.mermaid);
  });
});
