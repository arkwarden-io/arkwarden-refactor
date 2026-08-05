import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadProvidersSchema:
    vi.fn<
      (
        cwd: string,
      ) => Map<string, { attributes: Set<string>; blocks: Set<string> }> | null
    >(),
}));

// The persisted-secret rule is defined by what the INSTALLED provider declares,
// so the schema is the one input worth controlling directly. Mocking it keeps
// these tests off a real `terraform providers schema` subprocess without weakening
// what they assert.
vi.mock("#app/mcp/providerSchema", () => ({
  loadProvidersSchema: mocks.loadProvidersSchema,
}));

const { scanNative } = await import("#app/mcp/terraform/nativeScan");
const { buildVerificationSummary } =
  await import("#app/mcp/terraform/verification");
const { NATIVE_SOURCE } = await import("#app/mcp/terraform/nativeRules");

function makeDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "infraweaver-native-"));
  for (const [name, body] of Object.entries(files))
    writeFileSync(join(dir, name), body);
  return dir;
}

const RDS_SCHEMA = new Map([
  [
    "aws_db_instance",
    {
      attributes: new Set([
        "password",
        "password_wo",
        "password_wo_version",
        "engine",
      ]),
      blocks: new Set<string>(),
    },
  ],
]);

const DB_TF = `resource "aws_db_instance" "main" {\n  engine   = "postgres"\n  password = var.db_password\n}\n`;
const TRIGGER_TF = `resource "aws_instance" "web" {\n  lifecycle {\n    action_trigger {\n      events  = [after_create]\n      actions = [action.a.b]\n    }\n  }\n}\n`;

beforeEach(() => {
  mocks.loadProvidersSchema.mockReset();
});

describe("scanNative", () => {
  it("produces both rule families as one `infraweaver` outcome", () => {
    mocks.loadProvidersSchema.mockReturnValue(RDS_SCHEMA);
    const outcome = scanNative(
      makeDir({ "db.tf": DB_TF, "web.tf": TRIGGER_TF }),
    );
    expect(outcome.source).toBe(NATIVE_SOURCE);
    expect(outcome.ran).toBe(true);
    expect(
      outcome.concerns.map((c: { rule_id: string }) => c.rule_id).sort(),
    ).toEqual([
      "infraweaver:imperative-action-trigger",
      "infraweaver:secret-persisted-to-state",
    ]);
    expect(outcome.partial).toBeUndefined();
  });

  it("still RUNS without a provider schema, but says which half went blind", () => {
    // This is the distinction that matters: `ran: true` with zero persisted-secret
    // findings would otherwise read as "checked and clean" when nothing was checked.
    mocks.loadProvidersSchema.mockReturnValue(null);
    const outcome = scanNative(
      makeDir({ "db.tf": DB_TF, "web.tf": TRIGGER_TF }),
    );
    expect(outcome.ran).toBe(true);
    expect(outcome.concerns.map((c: { rule_id: string }) => c.rule_id)).toEqual(
      ["infraweaver:imperative-action-trigger"],
    );
    expect(outcome.partial?.check).toBe("infraweaver:write-only");
    expect(outcome.partial?.reason).toMatch(/provider schema unavailable/);
  });

  it("says nothing about a block that has already migrated", () => {
    // The rule declining to fire here is the whole of what we claim about
    // already-migrated resources. We deliberately do NOT go on to suppress other
    // scanners' stale findings on the same block: that would mean guessing at
    // their message text, and waving away a real finding is worse than leaving a
    // stale one visible.
    mocks.loadProvidersSchema.mockReturnValue(RDS_SCHEMA);
    const outcome = scanNative(
      makeDir({
        "db.tf": `resource "aws_db_instance" "main" {\n  password_wo         = var.p\n  password_wo_version = 1\n}\n`,
      }),
    );
    expect(outcome.concerns).toEqual([]);
  });

  it("is deterministic — the same tree yields the same concern ids (the ✗→✓ contract)", () => {
    mocks.loadProvidersSchema.mockReturnValue(RDS_SCHEMA);
    const dir = makeDir({ "db.tf": DB_TF });
    const ids = () => scanNative(dir).concerns.map((c: { id: string }) => c.id);
    expect(ids()).toEqual(ids());
  });
});

describe("buildVerificationSummary with a partial scanner", () => {
  it("lists a partially-blind scanner's gap alongside the ones that never ran", () => {
    const summary = buildVerificationSummary(
      [],
      [
        {
          source: NATIVE_SOURCE,
          ran: true,
          concerns: [],
          partial: { check: "x", reason: "why" },
        },
        {
          source: "trivy",
          ran: false,
          skipped_reason: "not installed",
          concerns: [],
        },
      ],
    );
    // "verified" has to stay a truthful word: the native pack ran, but one of its
    // checks did not, and that gap is reported rather than absorbed.
    expect(summary.coverage.verified).toEqual([NATIVE_SOURCE]);
    expect(summary.coverage.inconclusive).toEqual([
      { source: "x", reason: "why" },
      { source: "trivy", reason: "not installed" },
    ]);
    expect(summary.counts.inconclusive).toBe(2);
  });
});
