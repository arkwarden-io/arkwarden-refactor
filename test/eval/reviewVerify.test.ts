import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";
import { verifyProvenSuggestions } from "./reviewVerify.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const TF = 'resource "aws_s3_bucket" "b" {\n  bucket = "b"\n}\n';

/** flags a bucket line unless the file says `sse = true`; flags any `acl` line. */
async function scan(cwd: string): Promise<Concern[]> {
  const text = readFileSync(join(cwd, "main.tf"), "utf-8");
  const out: Concern[] = [];
  text.split("\n").forEach((l, i) => {
    const flag = (rule: string) =>
      out.push(
        buildConcern({
          source: "trivy",
          rule,
          file: "main.tf",
          line: i + 1,
          severity: "high",
          category: "security",
          evidence: rule,
          remediation_hint: null,
        }),
      );
    if (l.includes("bucket =") && !text.includes("sse = true")) flag("AWS-0088");
    if (l.includes("acl")) flag("AWS-0092");
  });
  return out;
}

function head(): string {
  const d = mkdtempSync(join(tmpdir(), "iw-verify-"));
  dirs.push(d);
  writeFileSync(join(d, "main.tf"), TF);
  return d;
}

const proven = (suggestion: string) =>
  `🚨 x\n\n\`\`\`suggestion\n${suggestion}\n\`\`\`\n\n✅ **Proven by re-scan** — y\n\n<sub>**Scanner:** \`trivy:AWS-0088\` (high)</sub>`;

describe("verifyProvenSuggestions", () => {
  it("accepts a proof that holds", async () => {
    const failures = await verifyProvenSuggestions(
      head(),
      [{ path: "main.tf", line: 2, body: proven('  bucket = "b"\n  sse = true') }],
      scan,
    );
    expect(failures).toEqual([]);
  });

  it("rejects a proof whose rule still fires, and one that adds a finding", async () => {
    const failures = await verifyProvenSuggestions(
      head(),
      [
        { path: "main.tf", line: 2, body: proven('  bucket = "c"') },
        {
          path: "main.tf",
          line: 2,
          body: proven('  bucket = "b"\n  sse = true\n  acl = "public-read"'),
        },
      ],
      scan,
    );
    expect(failures.map((f) => f.comment)).toEqual([0, 1]);
    expect(failures[0]?.reason).toContain("still fires");
    expect(failures[1]?.reason).toContain("new finding");
  });

  it("never scans the case's own head, which terraform init would write into", async () => {
    const dir = head();
    const scanned: string[] = [];
    await verifyProvenSuggestions(
      dir,
      [{ path: "main.tf", line: 2, body: proven('  bucket = "b"\n  sse = true') }],
      async (d) => {
        scanned.push(d);
        return scan(d);
      },
    );
    expect(scanned).toHaveLength(2);
    expect(scanned).not.toContain(dir);
  });

  it("ignores unproven suggestions and scans nothing when there are none", async () => {
    let calls = 0;
    const failures = await verifyProvenSuggestions(
      head(),
      [{ path: "main.tf", line: 2, body: "**Unproven** — ```hcl\nx\n```" }],
      async (d) => {
        calls++;
        return scan(d);
      },
    );
    expect(failures).toEqual([]);
    expect(calls).toBe(0);
  });
});
