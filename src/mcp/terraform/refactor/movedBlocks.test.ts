import { describe, expect, it } from "vitest";
import { addressKey, isModuleAddress } from "#app/mcp/terraform/refactor/addresses";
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

  it("survives a module instance key containing a DOT", () => {
    // `[^.]+` split the quoted key in half and produced the leaf
    // `west"].aws_s3_bucket.b` — a moved block pointing at an address no
    // configuration declares.
    const { expected_moves } = generateMovedBlocks(
      ['module.env["eu.west"].aws_s3_bucket.b'],
      "storage",
    );
    expect(expected_moves).toEqual([
      { from: 'module.env["eu.west"].aws_s3_bucket.b', to: "module.storage.aws_s3_bucket.b" },
    ]);
  });

  it("writes one block per key when the repetition moves onto the module call", () => {
    // The default unindexed shape is a destroy here: `aws_s3_bucket.data` is not
    // an address that exists once the collection is expanded, so Terraform would
    // recreate every instance. The key moves from the resource to the module
    // call, which is the relocation being declared.
    const { expected_moves, hcl } = generateMovedBlocks(["aws_s3_bucket.data"], "data", {
      instanceKeys: ["logs", "artifacts"],
      repetition: "for_each",
    });
    expect(expected_moves).toEqual([
      { from: 'aws_s3_bucket.data["logs"]', to: 'module.data["logs"].aws_s3_bucket.data' },
      {
        from: 'aws_s3_bucket.data["artifacts"]',
        to: 'module.data["artifacts"].aws_s3_bucket.data',
      },
    ]);
    expect(hcl).toContain('from = aws_s3_bucket.data["logs"]');
  });

  it("writes numeric keys unquoted, as `count` addresses them", () => {
    const { expected_moves } = generateMovedBlocks(["aws_instance.web"], "web", {
      instanceKeys: ["0", "1"],
      repetition: "count",
    });
    expect(expected_moves).toEqual([
      { from: "aws_instance.web[0]", to: "module.web[0].aws_instance.web" },
      { from: "aws_instance.web[1]", to: "module.web[1].aws_instance.web" },
    ]);
  });

  it("quotes a numeric-looking for_each key — the kind decides the form, not the key", () => {
    // `for_each = toset(["80", "443"])` addresses `["80"]`. `[80]` is a count
    // index that names no instance of it: the block is a no-op and Terraform
    // destroys and recreates both ports.
    const { expected_moves } = generateMovedBlocks(["aws_security_group_rule.port"], "port", {
      instanceKeys: ["80", "443"],
      repetition: "for_each",
    });
    expect(expected_moves).toEqual([
      {
        from: 'aws_security_group_rule.port["80"]',
        to: 'module.port["80"].aws_security_group_rule.port',
      },
      {
        from: 'aws_security_group_rule.port["443"]',
        to: 'module.port["443"].aws_security_group_rule.port',
      },
    ]);
  });

  it("escapes a for_each key into a valid HCL string literal", () => {
    const { expected_moves } = generateMovedBlocks(["aws_s3_bucket.data"], "data", {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a key that looks like HCL interpolation
      instanceKeys: ['a"b\\c${x}'],
      repetition: "for_each",
    });
    expect(expected_moves[0]?.from).toBe('aws_s3_bucket.data["a\\"b\\\\c$${x}"]');
  });

  it("refuses keys without a repetition kind, and a non-integer count index", () => {
    expect(() => generateMovedBlocks(["aws_instance.web"], "web", { instanceKeys: ["0"] })).toThrow(
      /repetition/,
    );
    expect(() =>
      generateMovedBlocks(["aws_instance.web"], "web", {
        instanceKeys: ["logs"],
        repetition: "count",
      }),
    ).toThrow(/whole number/);
  });

  it("keeps the unindexed block when no keys are given", () => {
    // The repetition staying on the resource is equally correct and commoner —
    // one block covers the whole collection there, and demanding keys would
    // reject it.
    const { expected_moves } = generateMovedBlocks(["aws_s3_bucket.data"], "data", {
      instanceKeys: [],
    });
    expect(expected_moves).toEqual([
      { from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.data" },
    ]);
  });
});

// --- address helpers (bracket-aware) ------------------------------------------

describe("addressKey / isModuleAddress with bracketed keys", () => {
  it("addressKey strips keyed module hops, dots in the key included", () => {
    expect(addressKey('module.env["eu.west"].aws_db_instance.main[0]')).toBe(
      "aws_db_instance.main",
    );
    expect(addressKey("module.db.aws_db_instance.main")).toBe("aws_db_instance.main");
  });

  it("isModuleAddress recognises keyed module calls", () => {
    expect(isModuleAddress('module.env["eu.west"]')).toBe(true);
    expect(isModuleAddress('module.env["eu.west"].module.db')).toBe(true);
    expect(isModuleAddress('module.env["eu.west"].aws_s3_bucket.b')).toBe(false);
  });
});

// --- attributeAddresses -------------------------------------------------------
