// An object key written as a template (`"${local.env}-owner"`) is the same text
// on both sides of a module boundary while resolving to a different key on
// each. The value check read it as a literal key and reported the value as
// verified, so a refactor that changed a tag key carried a false "match".
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL interpolation is the subject under test, not a JS template
import { expect, it } from "vitest";
import type { MovedBlock } from "#app/mcp/terraform/refactor/movedBlocks";
import { verifyParameterSubstitution } from "#app/mcp/terraform/refactor/substitution";
import type { SourceFile } from "#app/mcp/terraform/tree";

const tagged = (envLocal: string) => `
locals {
  env = ${envLocal}
}

resource "aws_s3_bucket" "logs" {
  bucket = "acme-dev-logs"
  tags = {
    "\${local.env}-owner" = "platform"
  }
}
`;

const before: SourceFile[] = [{ path: "env/dev/main.tf", hcl: tagged('"dev"') }];
const after: SourceFile[] = [
  {
    path: "modules/logging/main.tf",
    hcl: `variable "env" {\n  type = string\n}\n${tagged("var.env")}`,
  },
  {
    path: "env/dev/main.tf",
    hcl: 'module "logging" {\n  source = "../../modules/logging"\n  env    = "prod"\n}\n',
  },
];
const moves: MovedBlock[] = [
  { root: "env/dev", from: "aws_s3_bucket.logs", to: "module.logging.aws_s3_bucket.logs" },
];

it("never reports a template key as verified when it resolves differently after the move", () => {
  const result = verifyParameterSubstitution(before, after, moves);
  const tags = result.value_substitutions?.find((s) => s.argument === "tags");
  // `dev-owner` before, `prod-owner` after: not a match, and not silently passed
  expect(tags?.match).not.toBe(true);
  expect(tags?.not_checked).toBeTruthy();
  // the plain value beside it is still checked and still matches
  expect(result.value_substitutions?.find((s) => s.argument === "bucket")?.match).toBe(true);
});
