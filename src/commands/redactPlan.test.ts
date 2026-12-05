import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runRedactPlanCli } from "#app/commands/redactPlan";
import { REDACTED } from "#app/mcp/terraform/planRedact";

const SECRET = "canary-cli-secret";
const PLAN = {
  format_version: "1.2",
  resource_changes: [
    {
      address: "aws_x.y",
      change: {
        actions: ["update"],
        before: { password: SECRET, size: 1 },
        after: { password: SECRET, size: 2 },
        before_sensitive: { password: true },
        after_sensitive: { password: true },
      },
    },
  ],
};

let dir: string;
let errSpy: ReturnType<typeof vi.spyOn>;
let logSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "redact-plan-"));
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
  process.exitCode = undefined;
});

describe("runRedactPlanCli", () => {
  it("writes the redacted plan to --out and leaves the input alone", async () => {
    const input = join(dir, "plan.json");
    const output = join(dir, "redacted.json");
    writeFileSync(input, JSON.stringify(PLAN));
    await runRedactPlanCli({ args: [input, "--out", output], prog: "arkwarden-refactor" });
    const written = readFileSync(output, "utf8");
    expect(written).not.toContain(SECRET);
    expect(JSON.parse(written).resource_changes[0].change.before.password).toBe(REDACTED);
    expect(readFileSync(input, "utf8")).toContain(SECRET);
    expect(process.exitCode).toBeUndefined();
  });

  it("writes no output and fails on a plan that is not JSON", async () => {
    const input = join(dir, "plan.json");
    const output = join(dir, "redacted.json");
    writeFileSync(input, `{"password": "${SECRET}"`);
    await runRedactPlanCli({ args: [input, "--out", output], prog: "arkwarden-refactor" });
    expect(existsSync(output)).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(errSpy.mock.calls.join("\n")).not.toContain(SECRET);
  });

  it("fails on a missing input file without writing anything", async () => {
    const output = join(dir, "redacted.json");
    await runRedactPlanCli({
      args: [join(dir, "nope.json"), "--out", output],
      prog: "arkwarden-refactor",
    });
    expect(existsSync(output)).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  it("requires exactly one plan file", async () => {
    await runRedactPlanCli({ args: [], prog: "arkwarden-refactor" });
    expect(process.exitCode).toBe(2);
    process.exitCode = undefined;
    await runRedactPlanCli({ args: ["a.json", "b.json"], prog: "arkwarden-refactor" });
    expect(process.exitCode).toBe(2);
  });

  it("rejects an unknown flag", async () => {
    await runRedactPlanCli({ args: ["--keep-secrets", "plan.json"], prog: "arkwarden-refactor" });
    expect(process.exitCode).toBe(2);
  });

  it("prints usage for --help", async () => {
    await runRedactPlanCli({ args: ["--help"], prog: "arkwarden-refactor" });
    expect(logSpy.mock.calls.join("\n")).toContain("usage: arkwarden-refactor redact-plan");
  });
});
