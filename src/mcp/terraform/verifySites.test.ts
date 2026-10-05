import { describe, expect, it } from "vitest";
import { resolvedAtSite } from "#app/mcp/terraform/verifySites";

const declared = () => new Set(["aws_security_group.a", "aws_security_group.b"]);
const first = new Map([
  ["K", new Set<string | null>(["aws_security_group.a", "aws_security_group.b"])],
]);

describe("resolvedAtSite", () => {
  it("resolves a finding whose resource the rule left, when it only fires on known ones", () => {
    expect(
      resolvedAtSite({
        requested: [{ id: "a", key: "K", site: "aws_security_group.a", file: "main.tf" }],
        current: [{ key: "K", site: "aws_security_group.b" }],
        firstSites: first,
        declared,
      }),
    ).toEqual(["a"]);
  });

  it("keeps the file-level answer when the finding was not in a resource", () => {
    expect(
      resolvedAtSite({
        requested: [{ id: "a", key: "K", site: null, file: "main.tf" }],
        current: [{ key: "K", site: "aws_security_group.b" }],
        firstSites: first,
        declared,
      }),
    ).toEqual([]);
  });

  it("keeps it when the rule now fires outside any resource", () => {
    expect(
      resolvedAtSite({
        requested: [{ id: "a", key: "K", site: "aws_security_group.a", file: "main.tf" }],
        current: [
          { key: "K", site: "aws_security_group.b" },
          { key: "K", site: null },
        ],
        firstSites: first,
        declared,
      }),
    ).toEqual([]);
  });

  it("keeps it when the run never recorded where the rule first fired", () => {
    expect(
      resolvedAtSite({
        requested: [{ id: "a", key: "K", site: "aws_security_group.a", file: "main.tf" }],
        current: [{ key: "K", site: "aws_security_group.b" }],
        firstSites: new Map(),
        declared,
      }),
    ).toEqual([]);
  });
});
