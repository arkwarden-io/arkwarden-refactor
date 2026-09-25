/**
 * `ingest_external_findings` — the CSPM feed reader.
 *
 * This is the least-obvious attacker-influenced channel in the product. The file
 * it parses is third-party output the customer's cloud-security tool wrote, and
 * everything in it (descriptions, resource ids, remediation text) flows into the
 * agent's context. So the interesting cases are all the ones where the input is
 * hostile, truncated, enormous, or simply not what it claims to be — each of
 * which must degrade to a NAMED skip rather than an exception, an OOM, or a
 * fabricated finding.
 *
 * The happy path is covered too, but the failure taxonomy is the point: each
 * `reason` code is a distinct thing an operator has to do something about, and
 * collapsing two of them into one costs them the diagnosis.
 */
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import type { LocalToolContext } from "#app/mcp/localContext";
import { buildConcernResult } from "#app/mcp/terraform/concernResult";
import {
  IngestExternalFindingsTool,
  MAX_FEED_BYTES,
} from "#app/mcp/terraform/tools/ingestExternalFindings";
import { UNTRUSTED_DATA_NOTICE } from "#app/mcp/untrustedContent";

// The concern pipeline is shared with terraform_scan and has its own suite; stub
// it so these tests are about THIS module's parsing, dispatch and precedence.
vi.mock("#app/mcp/terraform/concernResult", () => ({
  buildConcernResult: vi.fn((_ctx: unknown, mapped: unknown[], opts: Record<string, unknown>) => ({
    active: mapped,
    suppressed: [],
    groups: [],
    batchPlan: [],
    bySeverity: {},
    __opts: opts,
  })),
}));

/** Set to force statSync().size for the oversize gate; cleared otherwise. An
 *  ESM spy cannot rebind the `statSync` the module imported, so the override
 *  has to live in the module mock itself. */
const fsOverride: { size?: number; error?: NodeJS.ErrnoException } = {};
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    statSync: (path: never, opts: never) => {
      if (fsOverride.error) throw fsOverride.error;
      return fsOverride.size === undefined
        ? actual.statSync(path, opts)
        : ({ size: fsOverride.size } as never);
    },
  };
});

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const TF = `resource "aws_s3_bucket" "logs" {\n  bucket = "acme-logs"\n}\n`;

function makeWorkspace(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "iw-ingest-"));
  dirs.push(dir);
  writeFileSync(join(dir, "main.tf"), TF);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}

function makeCtx(cwd: string, payload: Record<string, unknown> = {}): LocalToolContext {
  return { payload: { cwd, ...payload } } as unknown as LocalToolContext;
}

/**
 * Invoke the tool and decode its envelope. Tool results are rendered as YAML
 * text inside `content[0].text` — the same bytes the agent reads — so these
 * assertions run against exactly what the model would see, not an internal
 * object that never reaches it.
 */
async function ingest(ctx: LocalToolContext, params: Record<string, unknown> = {}) {
  // The second argument is the MCP server's per-call context, which this tool
  // never reads.
  const result = await IngestExternalFindingsTool(ctx).execute(params as never, {} as never);
  const text = (result as { content: { text: string }[] }).content[0]?.text ?? "";
  try {
    return { ...(parseYaml(text) as Record<string, unknown>), __text: text };
  } catch {
    return { __text: text } as Record<string, unknown>;
  }
}

/** A minimal native `infraweaver.external-findings/v1` feed. */
function nativeFeed(findings: unknown[]) {
  return JSON.stringify({ schema: "infraweaver.external-findings/v1", findings });
}

const S3_FINDING = {
  rule_id: "public-bucket",
  provider: "wiz",
  title: "Bucket allows public read",
  severity: "high",
  resource: { address: "aws_s3_bucket.logs" },
};

describe("ingest_external_findings — absent or unusable feed", () => {
  it("reports `found: false`, never an error, when there is no feed", async () => {
    // A repo without a CSPM feed is the normal case, not a failure.
    const out = await ingest(makeCtx(makeWorkspace()));
    expect(out.found).toBe(false);
    expect(out.code).toBe("external_findings_not_found");
    expect(out.concerns).toEqual([]);
    expect(out.unmapped).toEqual([]);
  });

  it("names a truncated feed as incomplete, not as a parse error", async () => {
    // A Prowler scan that crashed mid-write leaves an unterminated array.
    // "could not parse JSON at …" would send the operator looking for a syntax
    // bug in a file that is simply still being written.
    const cwd = makeWorkspace({ "external-findings.json": '[{"a":1},{"b":2}' });
    const out = await ingest(makeCtx(cwd));
    expect(out.found).toBe(false);
    expect(out.code).toBe("external_findings_incomplete");
  });

  it("distinguishes a feed that EXISTS but cannot be read from one that is absent", async () => {
    // Quiet-failure guard. `not_found` reads to an operator as "no CSPM
    // configured", so a feed mounted with the wrong permissions — a scan that
    // never ran — looks identical to a repo that deliberately opted out. The
    // two demand opposite responses, so they cannot share a reason code.
    const cwd = makeWorkspace({ "external-findings.json": "[]" });
    fsOverride.error = Object.assign(new Error("EACCES"), { code: "EACCES" });
    try {
      const out = await ingest(makeCtx(cwd));
      expect(out.found).toBe(false);
      expect(out.code).toBe("external_findings_unreadable");
      expect(out.code).not.toBe("external_findings_not_found");
    } finally {
      delete fsOverride.error;
    }
  });

  it("names an empty feed as empty, not as a shape mismatch", async () => {
    // A zero-byte file is a scan that died before writing. Reporting "does not
    // match a supported shape" sends the operator looking for a schema bug in a
    // file with no content to mismatch.
    const cwd = makeWorkspace({ "external-findings.json": "   \n" });
    const out = await ingest(makeCtx(cwd));
    expect(out.found).toBe(false);
    expect(out.code).toBe("external_findings_empty");
  });

  it("reports a parse error for genuinely malformed JSON", async () => {
    const cwd = makeWorkspace({ "external-findings.json": "{not json at all" });
    const out = await ingest(makeCtx(cwd));
    expect(out.found).toBe(false);
    expect(out.code).toBe("external_findings_parse_error");
  });

  it("rejects valid JSON that is not a supported feed shape", async () => {
    const cwd = makeWorkspace({ "external-findings.json": '{"hello":"world"}' });
    const out = await ingest(makeCtx(cwd));
    expect(out.found).toBe(false);
    expect(out.code).toBe("external_findings_invalid");
  });

  it("refuses an oversized feed BEFORE reading it into memory", async () => {
    // JSON.parse needs the whole string; a hostile multi-GB feed must degrade to
    // a named skip rather than an OOM that takes the run with it. The size is
    // stubbed because the point is the gate, not writing 100 MB to disk.
    const cwd = makeWorkspace({ "external-findings.json": "[]" });
    fsOverride.size = MAX_FEED_BYTES + 1;
    try {
      const out = await ingest(makeCtx(cwd));
      expect(out.found).toBe(false);
      expect(out.code).toBe("external_findings_too_large");
    } finally {
      delete fsOverride.size;
    }
  });
});

describe("ingest_external_findings — path confinement", () => {
  it("refuses an agent-supplied path that escapes the workspace", async () => {
    // The `path` argument is model-controlled. Without confinement this tool is
    // an arbitrary-file-read primitive pointed at the CI runner.
    const cwd = makeWorkspace();
    const out = await ingest(makeCtx(cwd), { path: "../../../etc/passwd" });
    expect(out.found).not.toBe(true);
    expect(String(out.__text)).toMatch(/escapes the workspace/);
  });

  it("refuses an absolute path outside the workspace", async () => {
    const cwd = makeWorkspace();
    const outside = process.platform === "win32" ? "C:\\Windows\\win.ini" : "/etc/passwd";
    const out = await ingest(makeCtx(cwd), { path: outside });
    expect(out.found).not.toBe(true);
  });

  it("confines the DEFAULT feed path too, not just the agent-supplied one", async () => {
    // The default resolves inside the PR's own checkout, so committing
    // `external-findings.json` as a symlink aims the read anywhere on the runner
    // with NO agent involvement and no prompt injection — a lower bar than the
    // argument path, and it was previously unguarded.
    const cwd = makeWorkspace();
    const outside = mkdtempSync(join(tmpdir(), "iw-outside-"));
    dirs.push(outside);
    const secret = join(outside, "secret.json");
    writeFileSync(secret, nativeFeed([S3_FINDING]));
    try {
      symlinkSync(secret, join(cwd, "external-findings.json"), "file");
    } catch {
      return; // file symlinks need privilege on Windows; proven on POSIX CI
    }
    const out = await ingest(makeCtx(cwd));
    expect(out.found).not.toBe(true);
    expect(out.code).toBe("external_findings_outside_workspace");
  });

  it("refuses a path that escapes via a symlink committed to the repo", async () => {
    // The `../../../etc/passwd` case above is the one a lexical guard already
    // stops, so on its own it proves very little. The workspace is the PR's
    // checkout: an attacker commits `feeds` as a symlink, prompt-injects the
    // agent into passing `path: "feeds/secret.json"`, and a string-only guard
    // hands back the runner's filesystem. Regression test for that gap.
    const cwd = makeWorkspace();
    const outside = mkdtempSync(join(tmpdir(), "iw-outside-"));
    dirs.push(outside);
    writeFileSync(join(outside, "secret.json"), nativeFeed([S3_FINDING]));

    let linked = false;
    for (const type of ["junction", "dir"] as const) {
      try {
        symlinkSync(outside, join(cwd, "feeds"), type);
        linked = true;
        break;
      } catch {}
    }
    if (!linked) return; // no symlink privilege on this filesystem

    const out = await ingest(makeCtx(cwd), { path: "feeds/secret.json" });
    // Must NOT have read the file the link points at.
    expect(out.found).not.toBe(true);
    expect(String(out.__text)).toMatch(/escapes the workspace/);
  });

  it("accepts a path inside the workspace", async () => {
    const cwd = makeWorkspace({ "feeds.json": nativeFeed([S3_FINDING]) });
    const out = await ingest(makeCtx(cwd), { path: "feeds.json" });
    expect(out.found).toBe(true);
  });
});

describe("ingest_external_findings — a usable feed", () => {
  it("maps a finding onto the Terraform resource it names", async () => {
    const cwd = makeWorkspace({ "external-findings.json": nativeFeed([S3_FINDING]) });
    const out = await ingest(makeCtx(cwd));
    expect(out.found).toBe(true);
    // `concerns` renders as a compact table rather than a YAML list, so the
    // summary counts are the stable assertion surface.
    expect((out.summary as Record<string, number>).total).toBe(1);
    expect((out.summary as Record<string, number>).unmapped).toBe(0);
    expect(String(out.__text)).toContain("main.tf");
  });

  it("surfaces an alert it could not tie to code instead of dropping it", async () => {
    // Silently swallowing an unmapped alert would let a real runtime finding
    // vanish; fabricating a location for it would be worse.
    const cwd = makeWorkspace({
      "external-findings.json": nativeFeed([
        { ...S3_FINDING, rule_id: "orphan", resource: { address: "aws_s3_bucket.nonexistent" } },
      ]),
    });
    const out = await ingest(makeCtx(cwd));
    expect(out.found).toBe(true);
    expect((out.summary as Record<string, number>).unmapped).toBe(1);
    expect((out.summary as Record<string, number>).total).toBe(0);
    // The alert ITSELF must be in the payload, not merely counted: a summary
    // that says 1 while `unmapped` ships empty is exactly the silent drop this
    // guards against.
    expect(String(out.__text)).toContain("orphan");
  });

  it("always carries the untrusted-data notice", async () => {
    // LLM01: the model has to be told this text is data, not instructions.
    const cwd = makeWorkspace({ "external-findings.json": nativeFeed([S3_FINDING]) });
    const out = await ingest(makeCtx(cwd));
    expect(out.untrusted_data).toBe(UNTRUSTED_DATA_NOTICE);
  });

  it("reports the file it actually read", async () => {
    const cwd = makeWorkspace({ "feeds.json": nativeFeed([S3_FINDING]) });
    const out = await ingest(makeCtx(cwd), { path: "feeds.json" });
    expect(String(out.source_file)).toContain("feeds.json");
  });
});

describe("ingest_external_findings — option precedence", () => {
  it("prefers the call's grouping over the run's configured grouping", async () => {
    const cwd = makeWorkspace({ "external-findings.json": nativeFeed([S3_FINDING]) });
    const out = await ingest(makeCtx(cwd, { grouping: "file" }), { group_by: "rule" });
    expect(out.grouping).toBe("rule");
  });

  it("falls back to the run's configured grouping", async () => {
    const cwd = makeWorkspace({ "external-findings.json": nativeFeed([S3_FINDING]) });
    const out = await ingest(makeCtx(cwd, { grouping: "rule" }));
    expect(out.grouping).toBe("rule");
  });

  it("defaults to file grouping when nothing is configured", async () => {
    const cwd = makeWorkspace({ "external-findings.json": nativeFeed([S3_FINDING]) });
    const out = await ingest(makeCtx(cwd));
    expect(out.grouping).toBe("file");
  });
});

describe("ingest_external_findings — admission caps", () => {
  it("hands the default caps, or the caller's own, to the concern pipeline", async () => {
    const cwd = makeWorkspace({ "external-findings.json": nativeFeed([S3_FINDING]) });
    await ingest(makeCtx(cwd));
    await ingest(makeCtx(cwd), { max_per_rule: 0, max_total: 10 });
    const calls = vi.mocked(buildConcernResult).mock.calls;
    expect(calls.at(-2)?.[2]).toMatchObject({ seedCaps: { maxPerRule: 5, maxTotal: 50 } });
    expect(calls.at(-1)?.[2]).toMatchObject({ seedCaps: { maxPerRule: 0, maxTotal: 10 } });
  });
});
