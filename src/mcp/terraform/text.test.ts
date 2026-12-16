import { describe, expect, it } from "vitest";
import { compareText } from "#app/mcp/terraform/text";

describe("compareText", () => {
  it("orders by code unit, whatever the machine's locale", () => {
    const ids = ["checkov:CKV_AZURE_1", "b.tf", "checkov:CKV_AWS_1", "B.tf", "a_b", "a-b"];
    expect([...ids].sort(compareText)).toEqual([
      "B.tf",
      "a-b",
      "a_b",
      "b.tf",
      "checkov:CKV_AWS_1",
      "checkov:CKV_AZURE_1",
    ]);
    expect(compareText("x", "x")).toBe(0);
  });
});
