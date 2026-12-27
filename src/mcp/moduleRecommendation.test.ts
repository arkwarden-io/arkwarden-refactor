import { describe, expect, it } from "vitest";
import type { ModuleContract } from "#app/mcp/moduleContracts";
import { pickModules, providerOf, searchWords } from "#app/mcp/moduleRecommendation";

const module = (
  source: string,
  creates: string[],
  origin: ModuleContract["origin"] = "approved",
): ModuleContract => ({
  label: source.split("/")[1] ?? source,
  origin,
  source,
  version: null,
  required: [],
  optional: [],
  optionalCount: 0,
  outputs: [],
  outputCount: 0,
  creates,
  callsModules: false,
  remote: true,
});

const VPC = ["aws_vpc", "aws_subnet", "aws_route_table"];

describe("pickModules", () => {
  it("picks the module that covers most, and says what it beat and why", () => {
    const { picks, left } = pickModules(
      ["aws_vpc", "aws_subnet"],
      [module("acme/subnet/aws", ["aws_subnet"]), module("acme/vpc/aws", VPC)],
    );
    expect(picks.map((p) => [p.module.source, p.covers, p.others])).toEqual([
      ["acme/vpc/aws", ["aws_vpc", "aws_subnet"], 1],
    ]);
    expect(picks[0]?.reason).toBe(
      "It is on the approved list and creates all 2 types needed, and 1 other type. " +
        "Chosen over acme/subnet/aws, which covers 1 of them.",
    );
    expect(left).toEqual([]);
  });

  it("adds a second module for what the first leaves, and keeps the rest for resources", () => {
    const { picks, left } = pickModules(
      ["aws_vpc", "aws_s3_bucket", "aws_sqs_queue"],
      [module("acme/s3-bucket/aws", ["aws_s3_bucket"]), module("acme/vpc/aws", VPC)],
    );
    expect(picks.map((p) => p.module.source)).toEqual(["acme/s3-bucket/aws", "acme/vpc/aws"]);
    expect(picks[0]?.reason).not.toContain("Chosen over");
    expect(picks[1]?.reason).toContain("creates 1 of the 2 remaining types needed");
    expect(left).toEqual(["aws_sqs_queue"]);
  });

  it("puts an approved module before the repository's own where both fit, and says so", () => {
    const { picks } = pickModules(
      ["aws_vpc"],
      [module("./modules/a_vpc", ["aws_vpc"], "repository"), module("acme/vpc/aws", VPC)],
    );
    expect(picks.map((p) => p.module.source)).toEqual(["acme/vpc/aws"]);
    expect(picks[0]?.reason).toMatch(/covers as many but is only in this repository/);
  });

  it("prefers the one that creates less nobody asked for", () => {
    const { picks } = pickModules(
      ["aws_vpc"],
      [module("acme/vpc-full/aws", VPC), module("acme/vpc-small/aws", ["aws_vpc"])],
    );
    expect(picks[0]?.module.source).toBe("acme/vpc-small/aws");
  });

  it("says when two cannot be told apart, and picks the same one whatever their order", () => {
    const two = [module("acme/vpc-b/aws", VPC), module("acme/vpc-a/aws", VPC)];
    for (const modules of [two, two.toReversed()]) {
      const { picks } = pickModules(["aws_vpc"], modules);
      expect(picks[0]?.module.source).toBe("acme/vpc-a/aws");
      expect(picks[0]?.reason).toMatch(/ask which one to use/);
    }
  });

  it("does not offer a cluster module for the role it happens to create", () => {
    const eks = module("acme/eks/aws", ["aws_eks_cluster", "aws_iam_role", "aws_kms_key"]);
    const { picks, passed, left } = pickModules(["aws_iam_role"], [eks]);
    expect(picks).toEqual([]);
    expect(left).toEqual(["aws_iam_role"]);
    expect(passed).toEqual([{ source: "acme/eks/aws", creates: ["aws_iam_role"] }]);
  });

  it("does not credit a network module with the role it makes for itself", () => {
    const vpc = module("acme/vpc/aws", [...VPC, "aws_iam_role", "aws_flow_log"]);
    const role = module("acme/iam/aws//modules/iam-role", ["aws_iam_role", "aws_iam_policy"]);
    const needed = ["aws_vpc", "aws_iam_role"];
    expect(pickModules(needed, [vpc, role]).picks.map((p) => [p.module, p.covers])).toEqual([
      [role, ["aws_iam_role"]],
      [vpc, ["aws_vpc"]],
    ]);
    expect(pickModules(needed, [vpc]).left).toEqual(["aws_iam_role"]);
  });

  it("offers a module with a name of its own when most of what it creates was asked for", () => {
    const landing = module("./modules/landing", VPC, "repository");
    expect(pickModules(["aws_vpc", "aws_subnet"], [landing]).picks).toHaveLength(1);
    expect(pickModules(["aws_vpc"], [landing]).picks).toHaveLength(0);
  });

  it("does not take a git address's ref for its name", () => {
    const git = module("git::https://github.com/acme/base.git?ref=vpc-1", VPC);
    expect(pickModules(["aws_vpc"], [{ ...git, label: "base" }]).picks).toEqual([]);
  });

  it("has nothing to say about types no module creates", () => {
    expect(pickModules(["aws_vpc"], [])).toEqual({ picks: [], passed: [], left: ["aws_vpc"] });
  });
});

it.each([
  ["aws_s3_bucket", "aws"],
  ["azurerm_storage_account", "azurerm"],
  ["azapi_resource", "azurerm"],
  ["google_compute_network", "google"],
])("knows %s belongs to %s", (type, provider) => {
  expect(providerOf(type)).toBe(provider);
});

it("searches for the whole service name first, then its parts", () => {
  expect(searchWords(["google_compute_network", "aws_vpc"])).toEqual([
    "compute network",
    "network",
    "compute",
    "vpc",
  ]);
});
