import { describe, expect, it } from "vitest";
import { generateMovedBlocks, parseMovedBlocks } from "#app/mcp/terraform/refactor/movedBlocks";

describe("parseMovedBlocks", () => {
  it("parses from/to addresses (root → module)", () => {
    const hcl = `
moved {
  from = aws_s3_bucket.logs
  to   = module.storage.aws_s3_bucket.logs
}
`;
    expect(parseMovedBlocks(hcl)).toEqual([
      { from: "aws_s3_bucket.logs", to: "module.storage.aws_s3_bucket.logs" },
    ]);
  });

  it("parses indexed target addresses and multiple blocks", () => {
    const hcl = `
moved { from = aws_instance.a  to = module.ec2.aws_instance.a }
moved {
  from = module.security_group.aws_security_group.sg
  to   = module.web.aws_security_group.this[0]
}
`;
    expect(parseMovedBlocks(hcl)).toEqual([
      { from: "aws_instance.a", to: "module.ec2.aws_instance.a" },
      {
        from: "module.security_group.aws_security_group.sg",
        to: "module.web.aws_security_group.this[0]",
      },
    ]);
  });

  it("skips an incomplete block (missing to) and ignores commented braces", () => {
    const hcl = `
moved {
  from = aws_s3_bucket.logs
  # to is intentionally missing
}
`;
    expect(parseMovedBlocks(hcl)).toEqual([]);
  });
});

// --- generateMovedBlocks ------------------------------------------------------

describe("generateMovedBlocks", () => {
  it("maps each root address into the target module, exhaustively", () => {
    const { hcl, expected_moves } = generateMovedBlocks(
      ["aws_s3_bucket.logs", "aws_s3_bucket_policy.logs"],
      "storage",
    );
    expect(expected_moves).toEqual([
      { from: "aws_s3_bucket.logs", to: "module.storage.aws_s3_bucket.logs" },
      {
        from: "aws_s3_bucket_policy.logs",
        to: "module.storage.aws_s3_bucket_policy.logs",
      },
    ]);
    expect(hcl).toContain("from = aws_s3_bucket.logs");
    expect(hcl).toContain("to   = module.storage.aws_s3_bucket.logs");
  });

  it("strips an existing module prefix for module→module relocation", () => {
    const { expected_moves } = generateMovedBlocks(["module.old.aws_vpc.main"], "network");
    expect(expected_moves).toEqual([
      { from: "module.old.aws_vpc.main", to: "module.network.aws_vpc.main" },
    ]);
  });
});

// --- attributeAddresses -------------------------------------------------------
