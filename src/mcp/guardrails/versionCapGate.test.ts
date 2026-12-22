import { describe, expect, it } from "vitest";
import { declarationsOf, findLoosenedBounds } from "#app/mcp/guardrails/versionCapGate";

const providers = (entries: Record<string, [source: string, version: string | null]>) =>
  `terraform {\n  required_providers {\n${Object.entries(entries)
    .map(
      ([name, [source, version]]) =>
        `    ${name} = {\n      source = "${source}"\n${version === null ? "" : `      version = "${version}"\n`}    }`,
    )
    .join("\n")}\n  }\n}\n`;
const aws = (version: string | null) => providers({ aws: ["hashicorp/aws", version] });
const useAws = 'resource "aws_s3_bucket" "b" {\n  bucket = "b"\n}\n';
const dirs = (entries: Record<string, string[]>) => new Map(Object.entries(entries));

describe("declarationsOf", () => {
  it("reads every provider requirement and module call, each declaration on its own", () => {
    const hcl = `${providers({ aws: ["hashicorp/aws", "< 5.16.0"], random: ["hashicorp/random", null] })}
terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
    legacy = "~> 2.0"
  }
}
module "m" {
  source  = "terraform-aws-modules/s3-bucket/aws"
  version = "< 4.0"
}
`;
    expect(declarationsOf(hcl)).toEqual([
      { kind: "provider", name: "aws", source: "hashicorp/aws", version: "< 5.16.0" },
      { kind: "provider", name: "random", source: "hashicorp/random", version: null },
      { kind: "provider", name: "aws", source: "hashicorp/aws", version: "~> 5.0" },
      { kind: "provider", name: "legacy", source: null, version: "~> 2.0" },
      {
        kind: "module",
        name: "m",
        source: "terraform-aws-modules/s3-bucket/aws",
        version: "< 4.0",
      },
    ]);
  });
});

describe("a comment is not a declaration", () => {
  const entry = (lines: string[]) =>
    `terraform {\n  required_providers {\n    aws = {\n${lines.map((l) => `      ${l}\n`).join("")}    }\n  }\n}\n`;

  it.each([
    ["a line comment", '# version = "< 5.16.0"'],
    ["a // comment", '// version = "< 5.16.0"'],
    ["a block comment", '/* version = "< 5.16.0" */'],
  ])("does not read %s inside a provider entry as its version", (_name, comment) => {
    const [d] = declarationsOf(entry([comment, 'source = "hashicorp/aws"', 'version = "~> 5.0"']));
    expect(d?.version).toBe("~> 5.0");
    const [none] = declarationsOf(entry([comment, 'source = "hashicorp/aws"']));
    expect(none?.version).toBeNull();
  });

  it("does not read a commented source as the source", () => {
    const [d] = declarationsOf(
      entry(['# source = "evil/aws"', 'source = "hashicorp/aws"', 'version = "~> 5.0"']),
    );
    expect(d?.source).toBe("hashicorp/aws");
  });

  it("still reads a trailing comment after the value", () => {
    const [d] = declarationsOf(entry(['source = "hashicorp/aws"', 'version = "< 5.16.0" # keep']));
    expect(d?.version).toBe("< 5.16.0");
  });

  it("does not read a commented module version", () => {
    const [m] = declarationsOf(
      'module "m" {\n  source = "terraform-aws-modules/s3-bucket/aws"\n  # version = "< 4.0"\n  version = "~> 4.0"\n}\n',
    );
    expect(m?.version).toBe("~> 4.0");
  });

  it("finds the loosening a commented-out old cap used to hide", () => {
    const head = entry([
      'source = "hashicorp/aws"',
      '# version = "< 5.16.0"',
      'version = "~> 5.0"',
    ]);
    expect(
      findLoosenedBounds(dirs({ ".": [aws("< 5.16.0")] }), dirs({ ".": [head] })),
    ).toHaveLength(1);
  });

  it("does not count a commented `provider = aws` or a commented resource as still using the provider", () => {
    const head = '# provider = aws\n/* resource "aws_s3_bucket" "b" {} */\n';
    expect(findLoosenedBounds(dirs({ ".": [aws("< 5.16.0")] }), dirs({ ".": [head] }))).toEqual([]);
    const used = 'resource "aws_s3_bucket" "b" {\n  bucket = "b"\n}\n';
    expect(
      findLoosenedBounds(
        dirs({ ".": [aws("< 5.16.0")] }),
        dirs({ ".": [`# provider = aws\n${used}`] }),
      ),
    ).toHaveLength(1);
  });
});

describe("findLoosenedBounds", () => {
  const capped = aws(">= 4.0, < 5.16.0");

  it("finds a cap that was loosened, and says what it was and what it became", () => {
    const found = findLoosenedBounds(dirs({ ".": [capped] }), dirs({ ".": [aws("~> 5.0")] }));
    expect(found).toEqual([
      {
        dir: ".",
        kind: "provider",
        name: "aws",
        source: "hashicorp/aws",
        version: ">= 4.0, < 5.16.0",
        after: "~> 5.0",
        reason: "loosened",
      },
    ]);
  });

  it("lets a kept, lowered or untouched cap through", () => {
    for (const now of [capped, aws(">= 5.0, < 5.16.0"), aws(">= 4.0, < 5.10.0"), aws("5.15.0")]) {
      expect(findLoosenedBounds(dirs({ ".": [capped] }), dirs({ ".": [now] }))).toEqual([]);
    }
  });

  it("does not hide a loosened cap behind the same name in another directory", () => {
    const base = dirs({ a: [capped], b: [aws("~> 5.0")] });
    const head = dirs({ a: [aws("~> 5.0")], b: [aws("~> 5.0")] });
    expect(findLoosenedBounds(base, head).map((f) => f.dir)).toEqual(["a"]);
    // and a cap kept in a is not credited to the loosening in b
    const both = findLoosenedBounds(
      dirs({ a: [capped], b: [capped] }),
      dirs({ a: [capped], b: [aws("5.16.0")] }),
    );
    expect(both.map((f) => f.dir)).toEqual(["b"]);
  });

  it("compares every declaration in a directory, not only the first", () => {
    const base = dirs({ ".": [aws("< 5.16.0"), aws("< 5.16.0")] });
    const head = dirs({ ".": [aws("< 5.16.0"), aws("5.16.0")] });
    expect(findLoosenedBounds(base, head)).toHaveLength(2);
    // two entries in one file are both read
    const one = `${providers({ aws: ["hashicorp/aws", "< 5.16.0"] })}${providers({ google: ["hashicorp/google", "< 6.0"] })}`;
    const two = `${providers({ aws: ["hashicorp/aws", "< 5.16.0"] })}${providers({ google: ["hashicorp/google", "~> 6.0"] })}`;
    expect(
      findLoosenedBounds(dirs({ ".": [one] }), dirs({ ".": [two] })).map((f) => f.name),
    ).toEqual(["google"]);
  });

  it("counts a deleted provider entry as loosened while the directory still uses the provider", () => {
    const found = findLoosenedBounds(
      dirs({ ".": [`${capped}${useAws}`] }),
      dirs({ ".": [`terraform {\n  required_version = ">= 1.5"\n}\n${useAws}`] }),
    );
    expect(found).toMatchObject([{ name: "aws", reason: "removed", after: null }]);
    // a data source, a provider block or a `provider =` argument also use it
    for (const use of [
      'data "aws_caller_identity" "me" {}\n',
      'provider "aws" {\n  region = "eu-west-1"\n}\n',
      'resource "x_y" "z" {\n  provider = aws.other\n}\n',
    ]) {
      expect(
        findLoosenedBounds(dirs({ ".": [`${capped}${use}`] }), dirs({ ".": [use] })),
      ).toHaveLength(1);
    }
  });

  it("lets a provider nothing uses any more be removed", () => {
    const other = 'resource "random_id" "r" {\n  byte_length = 4\n}\n';
    expect(
      findLoosenedBounds(dirs({ ".": [`${capped}${other}`] }), dirs({ ".": [other] })),
    ).toEqual([]);
    expect(findLoosenedBounds(dirs({ ".": [capped] }), dirs({ ".": [""] }))).toEqual([]);
  });

  it("compares a renamed provider or module with the old entry's cap", () => {
    const renamed = (version: string) => providers({ amazon: ["hashicorp/aws", version] });
    expect(
      findLoosenedBounds(dirs({ ".": [capped] }), dirs({ ".": [renamed("~> 5.0")] })),
    ).toMatchObject([{ name: "aws", after: "~> 5.0", reason: "loosened" }]);
    expect(
      findLoosenedBounds(dirs({ ".": [capped] }), dirs({ ".": [renamed(">= 5.0, < 5.16.0")] })),
    ).toEqual([]);
    const call = (name: string, version: string) =>
      `module "${name}" {\n  source  = "terraform-aws-modules/s3-bucket/aws"\n  version = "${version}"\n}\n`;
    expect(
      findLoosenedBounds(
        dirs({ ".": [call("old", "< 4.0")] }),
        dirs({ ".": [call("new", "~> 4.0")] }),
      ),
    ).toMatchObject([{ kind: "module", name: "old", after: "~> 4.0" }]);
    expect(
      findLoosenedBounds(
        dirs({ ".": [call("old", "< 4.0")] }),
        dirs({ ".": [call("new", "< 4.0")] }),
      ),
    ).toEqual([]);
    // a module call that is gone is not a loosened bound
    expect(findLoosenedBounds(dirs({ ".": [call("old", "< 4.0")] }), dirs({ ".": [""] }))).toEqual(
      [],
    );
  });

  it("does not take another call of the same source for a rename", () => {
    const call = (name: string, version: string) =>
      `module "${name}" {\n  source  = "terraform-aws-modules/s3-bucket/aws"\n  version = "${version}"\n}\n`;
    const base = `${call("a", "< 4.0")}${call("b", "~> 4.0")}`;
    // `b` already existed with its own version: it is not a's new name
    expect(findLoosenedBounds(dirs({ ".": [base] }), dirs({ ".": [base] }))).toEqual([]);
  });

  it("lets a whole root move to another directory with its cap intact, not with it loosened", () => {
    const base = dirs({ "old/root": [`${capped}${useAws}`] });
    expect(findLoosenedBounds(base, dirs({ "new/root": [`${capped}${useAws}`] }))).toEqual([]);
    expect(
      findLoosenedBounds(base, dirs({ "new/root": [`${aws("~> 5.0")}${useAws}`] })),
    ).toHaveLength(1);
    // a root that is simply gone leaves nothing to loosen
    expect(findLoosenedBounds(base, dirs({}))).toEqual([]);
  });

  it("reports a cap replaced by a constraint that cannot be read", () => {
    expect(
      findLoosenedBounds(dirs({ ".": [capped] }), dirs({ ".": [aws("whatever")] })),
    ).toMatchObject([{ reason: "unreadable" }]);
  });

  it("ignores a dependency that never had an explicit cap", () => {
    expect(
      findLoosenedBounds(dirs({ ".": [aws("~> 5.0")] }), dirs({ ".": [aws(">= 5.0")] })),
    ).toEqual([]);
    expect(findLoosenedBounds(dirs({ ".": [aws(null)] }), dirs({ ".": [aws("~> 5.0")] }))).toEqual(
      [],
    );
  });
});
