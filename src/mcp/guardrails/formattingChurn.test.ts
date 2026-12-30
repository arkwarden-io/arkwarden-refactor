// A fix must not drag formatting-only rewrites of other files into its diff.
import { beforeEach, describe, expect, it, vi } from "vitest";

const shellMock = vi.hoisted(() => vi.fn());
vi.mock("@arkwarden/sandbox/shell", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@arkwarden/sandbox/shell")>();
  // the mocks list names one per line; `-z` git ends each with a NUL instead
  const $ = (...call: [string, string[], ...unknown[]]) => {
    const out = shellMock(...call);
    return call[1].includes("-z") && call[1].includes("--name-only") && typeof out === "string"
      ? out.replaceAll("\n", "\0")
      : out;
  };
  return { ...actual, $ };
});

// what each file held at the run's start (`base`) and now (`HEAD`); absent = the file did not exist
const trees = vi.hoisted(() => ({
  base: {} as Record<string, string>,
  head: {} as Record<string, string>,
}));
vi.mock("#app/mcp/gitShow", () => ({
  gitShowManyOrNull: (ref: string, paths: string[]) =>
    new Map(
      paths.map((p) => [p, (ref === "HEAD" ? trees.head : trees.base)[p]?.trim() ?? null] as const),
    ),
}));

import {
  assertNoFormattingChurn,
  REFACTOR_MODE,
  REMEDIATE_AND_REFACTOR_MODE,
  REMEDIATE_MODE,
  UPDATE_DEPENDENCIES_MODE,
} from "#app/mcp/guardrails";
import { prRefusalSummary } from "#app/mcp/guardrails/prRefusal";
import type { ToolContext } from "#app/mcp/server";

function ctx(mode: string, changed: string[]) {
  shellMock.mockImplementation((_bin: string, args: string[]) =>
    args[0] === "rev-parse" ? "basesha" : changed.join("\n"),
  );
  return {
    toolState: { selectedMode: mode, initialHead: { kind: "branch", name: "main" } },
    payload: {},
  } as unknown as ToolContext;
}

const UNFORMATTED = `resource "aws_s3_bucket" "logs" {
bucket = "logs"
  acl     = "private"
}
`;
const FORMATTED = `resource "aws_s3_bucket" "logs" {
  bucket = "logs"
  acl    = "private"
}
`;

beforeEach(() => {
  trees.base = {};
  trees.head = {};
});

describe("formatting guardrail", () => {
  it("refuses a clean, unrelated file that was only reformatted, and names it", () => {
    trees.base = { "other.tf": UNFORMATTED, "main.tf": 'bucket = "a"' };
    trees.head = { "other.tf": FORMATTED, "main.tf": 'bucket = "b"' };
    const c = ctx(REMEDIATE_MODE, ["main.tf", "other.tf"]);
    expect(() => assertNoFormattingChurn(c)).toThrow(/formatting guardrail/);
    expect(() => assertNoFormattingChurn(c)).toThrow(/other\.tf/);
    expect(() => assertNoFormattingChurn(c)).not.toThrow(/main\.tf/);
  });

  it("allows a real change, even one that also re-indents", () => {
    trees.base = { "main.tf": UNFORMATTED };
    trees.head = { "main.tf": FORMATTED.replace('"private"', '"log-delivery-write"') };
    expect(() => assertNoFormattingChurn(ctx(REMEDIATE_MODE, ["main.tf"]))).not.toThrow();
  });

  it('a change inside a string is not formatting: "a b" → "ab"', () => {
    trees.base = { "main.tf": 'name = "a b"' };
    trees.head = { "main.tf": 'name = "ab"' };
    expect(() => assertNoFormattingChurn(ctx(REMEDIATE_MODE, ["main.tf"]))).not.toThrow();
  });

  it("allows a new file and a deleted file", () => {
    trees.head = { "new.tf": FORMATTED };
    trees.base = { "old.tf": UNFORMATTED };
    expect(() => assertNoFormattingChurn(ctx(REMEDIATE_MODE, ["new.tf", "old.tf"]))).not.toThrow();
  });

  it("looks at Terraform sources only", () => {
    trees.base = { "README.md": "a   b" };
    trees.head = { "README.md": "a b" };
    expect(() => assertNoFormattingChurn(ctx(REMEDIATE_MODE, ["README.md"]))).not.toThrow();
  });

  it("applies to UpdateDependencies as well", () => {
    trees.base = { "versions.tf": UNFORMATTED };
    trees.head = { "versions.tf": FORMATTED };
    expect(() => assertNoFormattingChurn(ctx(UPDATE_DEPENDENCIES_MODE, ["versions.tf"]))).toThrow(
      /formatting guardrail/,
    );
  });

  it.each([REFACTOR_MODE, REMEDIATE_AND_REFACTOR_MODE])(
    "%s formats as part of its job and is exempt",
    (mode) => {
      trees.base = { "main.tf": UNFORMATTED };
      trees.head = { "main.tf": FORMATTED };
      expect(() => assertNoFormattingChurn(ctx(mode, ["main.tf"]))).not.toThrow();
    },
  );

  // REF-81
  const A = `resource "aws_s3_bucket" "a" {\n  bucket = "a"\n}\n`;
  const B = `# the second bucket\nresource "aws_s3_bucket" "b" {\n  bucket = "}"\n}\n`;

  it("refuses a file whose top-level blocks were only reordered", () => {
    trees.base = { "other.tf": `${A}\n${B}` };
    trees.head = { "other.tf": `${B}\n${A}` };
    expect(() => assertNoFormattingChurn(ctx(REMEDIATE_MODE, ["other.tf"]))).toThrow(
      /order of top-level blocks/,
    );
  });

  it("allows a reorder that comes with a real change, and a swap of what two blocks hold", () => {
    trees.base = { "main.tf": `${A}\n${B}`, "swap.tf": `${A}\n${B}` };
    trees.head = {
      "main.tf": `${B}\n${A.replace('"a"\n', '"c"\n')}`,
      "swap.tf": `${A.replace('"a"\n', '"}"\n')}\n${B.replace('"}"', '"a"')}`,
    };
    expect(() =>
      assertNoFormattingChurn(ctx(REMEDIATE_MODE, ["main.tf", "swap.tf"])),
    ).not.toThrow();
  });

  it("records the refusal for the run summary, once, and drops it when the push is put right", () => {
    const c = ctx(REMEDIATE_MODE, ["other.tf"]);
    trees.base = { "other.tf": UNFORMATTED };
    trees.head = { "other.tf": FORMATTED };
    const push = () => assertNoFormattingChurn(c, () => "remediate/x");
    expect(push).toThrow();
    expect(push).toThrow();
    expect(prRefusalSummary(c.toolState)?.match(/Formatting-only/g)).toHaveLength(1);
    expect(prRefusalSummary(c.toolState)).toContain("other.tf");
    trees.head = { "other.tf": UNFORMATTED };
    expect(push).not.toThrow();
    expect(prRefusalSummary(c.toolState)).toBeUndefined();
  });

  it("is a no-op outside a guarded mode", () => {
    trees.base = { "main.tf": UNFORMATTED };
    trees.head = { "main.tf": FORMATTED };
    expect(() => assertNoFormattingChurn(ctx("Build", ["main.tf"]))).not.toThrow();
  });
});
