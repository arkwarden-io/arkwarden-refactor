// SPDX-License-Identifier: AGPL-3.0-only

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evidenceForEgress,
  redactForModel,
  snippetForEgress,
} from "#app/mcp/terraform/egressRedaction";
import { captureProvenFix } from "#app/mcp/terraform/fixMemory";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { scanNative } from "#app/scan/index";
import type { ToolState } from "#app/toolState";
import { buildReportBody } from "#app/utils/cloud/cloudReport";

// a made-up value with no shape a secret detector knows
const DUMMY = "Marker2026Value";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repeatedConcern(hcl: string) {
  const dir = mkdtempSync(join(tmpdir(), "akw-repeated-"));
  dirs.push(dir);
  writeFileSync(join(dir, "main.tf"), hcl);
  const found = scanNative(dir).concerns.find((c) => c.rule_id.endsWith(":repeated-literal"));
  if (!found) throw new Error("expected a repeated-literal concern");
  return found;
}

describe("a repeated literal that is a password", () => {
  const hcl = ["a", "b", "c"]
    .map((n) => `resource "aws_db_instance" "${n}" {\n  password = "${DUMMY}"\n}\n`)
    .join("");

  it("is not quoted in the report or the proven-fix pattern", () => {
    const concern = repeatedConcern(hcl);
    expect(concern.evidence).not.toContain(DUMMY);
    const toolState = {} as ToolState;
    scanSessionOf(toolState).lastScanConcerns = [{ ...concern, code_snippet: `["${DUMMY}"]` }];
    expect(JSON.stringify(buildReportBody(toolState))).not.toContain(DUMMY);
    const pattern = captureProvenFix({ ...concern, code_snippet: `["${DUMMY}"]` });
    expect(JSON.stringify(pattern)).not.toContain(DUMMY);
    expect(pattern.description).toContain("main.tf:2");
  });
});

describe("a repeated literal quoted in its evidence", () => {
  it("is masked", () => {
    const quoted = {
      rule_id: "arkwarden:repeated-literal",
      evidence: `\`"${DUMMY}"\` is written 3 times`,
    };
    expect(evidenceForEgress(quoted)).toBe('`"***"` is written 3 times');
  });
});

describe("a value beside a credential's name", () => {
  it("is masked", () => {
    const snippet = `{\n  name  = "DB_PASSWORD"\n  value = "${DUMMY}"\n}`;
    const sent = snippetForEgress({ source: "trivy", rule_id: "trivy:X", code_snippet: snippet });
    expect(sent ?? "").not.toContain(DUMMY);
  });

  it("leaves the value of another block alone", () => {
    const text = `env {\n  name  = "DB_PASSWORD"\n  value = "${DUMMY}"\n}\nenv {\n  name  = "REGION"\n  value = "eu-west-2"\n}`;
    const sent = redactForModel(text);
    expect(sent).not.toContain(DUMMY);
    expect(sent).toContain("eu-west-2");
  });

  it("is kept beside any other name", () => {
    const snippet = '{\n  name  = "REGION"\n  value = "eu-west-2"\n}';
    const sent = snippetForEgress({ source: "trivy", rule_id: "trivy:X", code_snippet: snippet });
    expect(sent).toContain("eu-west-2");
  });
});
