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
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import type { LocalToolContext } from "#app/mcp/localContext";
import { buildConcernResult } from "#app/mcp/terraform/concernResult";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import {
  IngestExternalFindingsTool,
  MAX_FEED_BYTES,
  MAX_FEED_FINDINGS,
  MAX_REPORTED_ROWS,
} from "#app/mcp/terraform/tools/ingestExternalFindings";
import { UNTRUSTED_DATA_NOTICE } from "#app/mcp/untrustedContent";
import { log } from "#app/utils/cli";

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

/** What the module did to the filesystem: every path it statted by name, and every `open`
 *  with its flags. An ESM spy cannot rebind what the module imported, so the record lives in
 *  the module mock itself. */
const fsCalls: { stat: string[]; open: Array<{ path: string; flags: number }> } = {
  stat: [],
  open: [],
};
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    statSync: (path: never, opts: never) => {
      fsCalls.stat.push(String(path));
      return actual.statSync(path, opts);
    },
    openSync: (path: never, flags: never, mode: never) => {
      fsCalls.open.push({ path: String(path), flags: flags as number });
      return actual.openSync(path, flags, mode);
    },
  };
});

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is that none survive
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

const TF = `resource "aws_s3_bucket" "logs" {\n  bucket = "acme-logs"\n}\n`;

function makeWorkspace(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "iw-ingest-"));
  dirs.push(dir);
  writeFileSync(join(dir, "main.tf"), TF);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}

function makeCtx(cwd: string, payload: Record<string, unknown> = {}): LocalToolContext {
  return { payload: { cwd, ...payload }, toolState: {} } as unknown as LocalToolContext;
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

/** A minimal native `arkwarden.external-findings/v1` feed. */
function nativeFeed(findings: unknown[]) {
  return JSON.stringify({ schema: "arkwarden.external-findings/v1", findings });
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
    chmodSync(join(cwd, "external-findings.json"), 0o000);
    // root reads anything, so the case cannot be made there
    if (process.getuid?.() === 0) return;
    const out = await ingest(makeCtx(cwd));
    expect(out.found).toBe(false);
    expect(out.code).toBe("external_findings_unreadable");
    expect(out.code).not.toBe("external_findings_not_found");
  });

  it("refuses a feed that is not a regular file instead of hanging on it", async () => {
    // readFileSync on a FIFO blocks forever; a directory is no feed either.
    const cwd = makeWorkspace();
    mkdirSync(join(cwd, "a-dir.json"));
    execFileSync("mkfifo", [join(cwd, "pipe.json")]);
    for (const p of ["a-dir.json", "pipe.json"]) {
      const out = await ingest(makeCtx(cwd), { path: p });
      expect(out.found).toBe(false);
      expect(out.code).toBe("external_findings_unreadable");
      expect(String(out.reason)).toBe(
        `the findings file at ${p} is not a regular file — point the path at the scanner's JSON output`,
      );
    }
    // the repo-default path is just as exposed: a committed FIFO / dir named so
    mkdirSync(join(cwd, "external-findings.json"));
    const dflt = await ingest(makeCtx(cwd));
    expect(dflt.code).toBe("external_findings_unreadable");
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
    // sparse, so the point is the gate, not writing 100 MB to disk.
    const cwd = makeWorkspace({ "external-findings.json": "[]" });
    truncateSync(join(cwd, "external-findings.json"), MAX_FEED_BYTES + 1);
    const out = await ingest(makeCtx(cwd));
    expect(out.found).toBe(false);
    expect(out.code).toBe("external_findings_too_large");
  });

  it("opens the feed once, without following a link, and never stats it by name", async () => {
    // the check and the read must be on one descriptor, or the file can be swapped between them
    const cwd = makeWorkspace({ "external-findings.json": nativeFeed([S3_FINDING]) });
    fsCalls.stat.length = 0;
    fsCalls.open.length = 0;
    const out = await ingest(makeCtx(cwd));
    expect(out.found).toBe(true);
    const feedOpens = fsCalls.open.filter((o) => o.path.endsWith("external-findings.json"));
    expect(feedOpens).toHaveLength(1);
    if (constants.O_NOFOLLOW !== undefined) {
      expect((feedOpens[0]?.flags ?? 0) & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
    }
    expect(fsCalls.stat.filter((p) => p.endsWith("external-findings.json"))).toEqual([]);
  });

  it("refuses a link in the last position of an in-workspace path, as a swap target", async () => {
    const cwd = makeWorkspace({ "real.json": nativeFeed([S3_FINDING]) });
    symlinkSync("real.json", join(cwd, "link.json"));
    const out = await ingest(makeCtx(cwd), { path: "link.json" });
    expect(out.found).toBe(false);
    expect(out.code).toBe("external_findings_unreadable");
  });

  it("does not log a file name that carries a workflow command", async () => {
    // the operator's own env path shows as its file name, which can hold any byte
    const name = "evil\n::error::injected\u001b[31m.json";
    const cwd = makeWorkspace({ [name]: nativeFeed([S3_FINDING]) });
    process.env.ARKWARDEN_EXTERNAL_FINDINGS_PATH = join(cwd, name);
    const lines: string[] = [];
    const info = vi
      .spyOn(log, "info")
      .mockImplementation((m: unknown) => void lines.push(String(m)));
    const warn = vi
      .spyOn(log, "warning")
      .mockImplementation((m: unknown) => void lines.push(String(m)));
    try {
      const out = await ingest(makeCtx(cwd));
      expect(out.found, String(out.__text).slice(0, 500)).toBe(true);
      expect(String(out.source_file)).not.toMatch(CONTROL_CHARS);
    } finally {
      delete process.env.ARKWARDEN_EXTERNAL_FINDINGS_PATH;
      info.mockRestore();
      warn.mockRestore();
    }
    expect(lines.join(" ")).toContain("ingest_external_findings");
    // each message is one line with no control character, so no line can begin a workflow command
    for (const m of lines) {
      expect(m).not.toMatch(CONTROL_CHARS);
      expect(m.startsWith("::")).toBe(false);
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

  it("never shows an absolute runner path for the feed", async () => {
    const cwd = makeWorkspace({ "feeds.json": nativeFeed([S3_FINDING]), "bad.json": "{not json" });
    // agent-named and default paths: workspace-relative
    const used = await ingest(makeCtx(cwd), { path: "feeds.json" });
    expect(used.source_file).toBe("feeds.json");
    const missing = await ingest(makeCtx(cwd), { path: "sub/nope.json" });
    expect(String(missing.reason)).toContain("no external-findings file at sub/nope.json (");
    expect(String(missing.reason)).not.toContain(cwd);
    const bad = await ingest(makeCtx(cwd), { path: "bad.json" });
    expect(bad.reason).toBe("could not parse JSON at bad.json");
    // the operator's env path: the bare file name
    process.env.ARKWARDEN_EXTERNAL_FINDINGS_PATH = join(cwd, "env-missing.json");
    try {
      const env = await ingest(makeCtx(cwd));
      expect(String(env.reason)).toContain("no external-findings file at env-missing.json (");
      expect(String(env.reason)).not.toContain(cwd);
    } finally {
      delete process.env.ARKWARDEN_EXTERNAL_FINDINGS_PATH;
    }
    process.env.ARKWARDEN_EXTERNAL_FINDINGS_PATH = join(cwd, "feeds.json");
    try {
      expect((await ingest(makeCtx(cwd))).source_file).toBe("feeds.json");
    } finally {
      delete process.env.ARKWARDEN_EXTERNAL_FINDINGS_PATH;
    }
  });

  it("reports the file it actually read", async () => {
    const cwd = makeWorkspace({ "feeds.json": nativeFeed([S3_FINDING]) });
    const out = await ingest(makeCtx(cwd), { path: "feeds.json" });
    expect(String(out.source_file)).toContain("feeds.json");
  });
});

describe("ingest_external_findings — a feed too large to report whole", () => {
  const many = (n: number, resource?: Record<string, unknown>) =>
    Array.from({ length: n }, (_, i) => ({
      rule_id: `rule-${i}`,
      severity: "low",
      ...(resource ? { resource } : {}),
    }));

  it("does not call the Cloud feed complete when the cap skipped findings", async () => {
    const cwd = makeWorkspace({
      "external-findings.json": nativeFeed(many(MAX_FEED_FINDINGS + 1)),
    });
    const ctx = makeCtx(cwd);
    await ingest(ctx);
    expect(ctx.toolState.scanSession?.cloudFindings?.complete).toBe(false);
  });

  it("ingests the first findings up to the cap and names what it skipped", async () => {
    const cwd = makeWorkspace({
      "external-findings.json": nativeFeed(many(MAX_FEED_FINDINGS + 5)),
    });
    const out = await ingest(makeCtx(cwd));
    expect(out.found).toBe(true);
    expect(out.skipped).toMatchObject({
      code: "external_findings_capped",
      total: MAX_FEED_FINDINGS + 5,
      ingested: MAX_FEED_FINDINGS,
      skipped: 5,
    });
    expect((out.summary as { unmapped: number }).unmapped).toBe(MAX_FEED_FINDINGS);
  });

  it("lists a bounded number of unmapped alerts and says how many it left out", async () => {
    const cwd = makeWorkspace({
      "external-findings.json": nativeFeed(many(MAX_REPORTED_ROWS + 50)),
    });
    const out = await ingest(makeCtx(cwd));
    expect(out.skipped).toBeUndefined();
    // rows render as compact tables, so count them by the rule each one names
    expect(String(out.__text).match(/rule-\d+/g)).toHaveLength(MAX_REPORTED_ROWS);
    expect((out.summary as { unmapped: number }).unmapped).toBe(MAX_REPORTED_ROWS + 50);
    expect(out.omitted).toMatchObject({ unmapped: 50 });
  });

  it("lists a bounded number of matches and says how many it left out", async () => {
    const cwd = makeWorkspace({
      "external-findings.json": nativeFeed(
        many(MAX_REPORTED_ROWS + 20, { address: "aws_s3_bucket.logs" }),
      ),
    });
    const out = await ingest(makeCtx(cwd));
    // one concern per rule, each matched to the same bucket
    expect(String(out.__text).match(/\bheuristic\b/g)).toHaveLength(MAX_REPORTED_ROWS);
    expect(out.omitted).toMatchObject({ matches: 20 });
  });
});

describe("ingest_external_findings — passing checks", () => {
  const PASS = {
    type_uid: 200401,
    metadata: { event_code: "s3_bucket_public_access", product: { name: "Prowler" } },
    status_code: "PASS",
    severity: "High",
    finding_info: { title: "Bucket is private", uid: "prowler-aws-s3-ok" },
    resources: [
      { uid: "arn:aws:s3:::acme-prod-logs", name: "acme-prod-logs", type: "AwsS3Bucket" },
    ],
    cloud: { provider: "aws" },
  };

  /** Run the tool on a Prowler feed with the given path and event; the passes it kept. */
  async function passesKept(opts: { envFeed: boolean; event: string | undefined; path?: string }) {
    const cwd = makeWorkspace({ "feeds.json": JSON.stringify([PASS]) });
    const ctx = makeCtx(cwd);
    const saved = process.env.GITHUB_EVENT_NAME;
    if (opts.event === undefined) delete process.env.GITHUB_EVENT_NAME;
    else process.env.GITHUB_EVENT_NAME = opts.event;
    if (opts.envFeed) process.env.ARKWARDEN_EXTERNAL_FINDINGS_PATH = join(cwd, "feeds.json");
    try {
      const out = await ingest(ctx, opts.path ? { path: opts.path } : {});
      expect(out.found).toBe(true);
    } finally {
      delete process.env.ARKWARDEN_EXTERNAL_FINDINGS_PATH;
      if (saved === undefined) delete process.env.GITHUB_EVENT_NAME;
      else process.env.GITHUB_EVENT_NAME = saved;
    }
    return scanSessionOf(ctx.toolState).cloudFindings?.passes;
  }

  it("keeps them from the operator env path on a push, a schedule or a manual run", async () => {
    for (const event of ["push", "schedule", "workflow_dispatch"])
      expect(await passesKept({ envFeed: true, event })).toHaveLength(1);
  });

  it("keeps none from a file in the checkout, or one the agent named", async () => {
    expect(await passesKept({ envFeed: false, event: "push", path: "feeds.json" })).toEqual([]);
    expect(await passesKept({ envFeed: true, event: "push", path: "feeds.json" })).toEqual([]);
  });

  it("keeps none on a pull-request run, or one not known to be otherwise", async () => {
    for (const event of ["pull_request", "pull_request_target", "issue_comment", undefined])
      expect(await passesKept({ envFeed: true, event })).toEqual([]);
  });
});

describe("ingest_external_findings — a feed whose silence may close findings", () => {
  const alert = (severity: string, resource?: string) => ({
    rule_id: `rule-${severity}`,
    severity,
    ...(resource ? { resource: { terraform_address: resource } } : {}),
  });

  async function complete(
    findings: unknown[],
    opts: { env?: boolean; event?: string; raw?: unknown[] } = {},
  ) {
    const cwd = makeWorkspace({
      "main.tf": 'resource "aws_s3_bucket" "logs" {}\n',
      "feed.json": opts.raw ? JSON.stringify(opts.raw) : nativeFeed(findings as never),
    });
    const ctx = makeCtx(cwd);
    vi.stubEnv("GITHUB_EVENT_NAME", opts.event ?? "push");
    if (opts.env !== false) vi.stubEnv("ARKWARDEN_EXTERNAL_FINDINGS_PATH", join(cwd, "feed.json"));
    try {
      const out = await ingest(ctx, opts.env === false ? { path: "feed.json" } : {});
      expect(out.found).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
    return scanSessionOf(ctx.toolState).cloudFindings?.complete;
  }

  it("is one the operator supplied with nothing open", async () => {
    expect(await complete([])).toBe(true);
  });

  it("is not one from the checkout, or of a pull-request run", async () => {
    expect(await complete([], { env: false })).toBe(false);
    expect(await complete([], { event: "pull_request" })).toBe(false);
  });

  it("is not a scanner feed with a record that could not be read", async () => {
    const pass = {
      type_uid: 200401,
      metadata: { event_code: "check_a", product: { name: "Prowler" } },
      status_code: "PASS",
      severity: "High",
      finding_info: { title: "check_a", uid: "uid-a" },
      resources: [{ uid: "arn:aws:s3:::logs", name: "logs", type: "AwsS3Bucket" }],
      cloud: { provider: "aws" },
    };
    expect(await complete([], { raw: [pass] })).toBe(true);
    expect(await complete([], { raw: [pass, { ...pass, status_code: "NEW" }] })).toBe(false);
    expect(await complete([], { raw: [pass, { type_uid: 200401 }] })).toBe(false);
    expect(await complete([], { raw: [pass, { ...pass, status_code: "MANUAL" }] })).toBe(false);
    const muted = { ...pass, status_code: "FAIL", status: "Suppressed" };
    expect(await complete([], { raw: [pass, muted] })).toBe(false);
  });

  it("is not one with an alert the report does not carry", async () => {
    expect(await complete([alert("high", "aws_s3_bucket.logs")])).toBe(false);
    expect(await complete([alert("high")])).toBe(false);
  });
});

describe("ingest_external_findings — a second feed in the same run", () => {
  const record = (status: string, check: string, uid: string) => ({
    type_uid: 200401,
    metadata: { event_code: check, product: { name: "Prowler" } },
    status_code: status,
    severity: "High",
    status_detail: `${check} on the bucket`,
    finding_info: { title: check, uid },
    resources: [{ uid: "arn:aws:s3:::acme-logs", name: "acme-logs", type: "AwsS3Bucket" }],
    cloud: { provider: "aws" },
  });
  const operatorFeed = [
    record("PASS", "s3_bucket_versioning", "uid-pass"),
    record("FAIL", "check_a", "uid-a"),
  ];

  async function twoFeeds(second: unknown[]) {
    const cwd = makeWorkspace({
      "operator.json": JSON.stringify(operatorFeed),
      "second.json": JSON.stringify(second),
    });
    const ctx = makeCtx(cwd);
    const savedEvent = process.env.GITHUB_EVENT_NAME;
    process.env.GITHUB_EVENT_NAME = "push";
    process.env.ARKWARDEN_EXTERNAL_FINDINGS_PATH = join(cwd, "operator.json");
    try {
      expect((await ingest(ctx)).found).toBe(true);
    } finally {
      delete process.env.ARKWARDEN_EXTERNAL_FINDINGS_PATH;
      if (savedEvent === undefined) delete process.env.GITHUB_EVENT_NAME;
      else process.env.GITHUB_EVENT_NAME = savedEvent;
    }
    expect((await ingest(ctx, { path: "second.json" })).found).toBe(true);
    return { ctx, session: scanSessionOf(ctx.toolState) };
  }

  it("keeps the first feed's passes, findings and proofs when a second is ingested", async () => {
    const { session } = await twoFeeds([record("FAIL", "check_b", "uid-b")]);
    expect(session.cloudFindings?.passes.map((p) => p.uid)).toEqual(["uid-pass"]);
    expect([...(session.cloudFindings?.refs.values() ?? [])].map((r) => r.uid).sort()).toEqual([
      "uid-a",
      "uid-b",
    ]);
    // a proof for every concern the session still holds, from both feeds
    expect(session.externalFixProofs?.size).toBe(2);
  });

  it("replaces a feed's own rows, proofs included, when the same feed is ingested again", async () => {
    const { ctx, session } = await twoFeeds([record("FAIL", "check_b", "uid-b")]);
    const cwd = ctx.payload.cwd as string;
    writeFileSync(join(cwd, "second.json"), JSON.stringify([record("FAIL", "check_c", "uid-c")]));
    expect((await ingest(ctx, { path: "second.json" })).found).toBe(true);
    expect([...(session.cloudFindings?.refs.values() ?? [])].map((r) => r.uid).sort()).toEqual([
      "uid-a",
      "uid-c",
    ]);
    // check_b's proof went with its feed's old rows; none is left for a finding no longer held
    expect(session.externalFixProofs?.size).toBe(2);
    expect(session.cloudFindings?.passes).toHaveLength(1);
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

describe("ingest_external_findings — IaC inventory", () => {
  const ROOT = "aws/123456789012/eu-west-2";
  const BUCKET_ARN = "arn:aws:s3:::acme-prod-logs";

  /** A Prowler file for one bucket and Import's inventory that says where it is written. */
  function inventoryWorkspace(inventory: Record<string, unknown>) {
    const cwd = makeWorkspace({
      "external-findings.json": JSON.stringify([
        {
          type_uid: 200401,
          metadata: { event_code: "s3_bucket_public_access", product: { name: "Prowler" } },
          status_code: "FAIL",
          severity: "High",
          finding_info: { title: "Bucket is public" },
          resources: [
            { uid: BUCKET_ARN, name: "acme-prod-logs", type: "AwsS3Bucket", region: "eu-west-2" },
          ],
          cloud: { provider: "aws", account: { uid: "123456789012" }, region: "eu-west-2" },
        },
      ]),
      "iac-inventory.json": JSON.stringify(inventory),
    });
    mkdirSync(join(cwd, ROOT), { recursive: true });
    // the bucket name comes in through a variable: it is not literal in the HCL
    writeFileSync(
      join(cwd, ROOT, "main.tf"),
      `resource "aws_s3_bucket" "logs" {\n  bucket = var.logs_bucket\n}\n`,
    );
    return cwd;
  }

  const INVENTORY = {
    schema: "arkwarden-import/ocsf-inventory/v1",
    redaction: { ids_hashed: false, addresses_dropped: false },
    events: [
      {
        class_uid: 5023,
        cloud: { provider: "AWS", account: { uid: "123456789012" }, region: "eu-west-2" },
        resources: [
          {
            type: "aws_s3_bucket",
            uid: BUCKET_ARN,
            uid_alt: "acme-prod-logs",
            iac: { outcome_id: 1, outcome: "Written", address: "aws_s3_bucket.logs", path: ROOT },
          },
        ],
      },
    ],
  };

  it("joins the finding to the inventory's file and reports where it joined", async () => {
    const cwd = inventoryWorkspace(INVENTORY);
    const out = await ingest(makeCtx(cwd), { iac_inventory: "iac-inventory.json" });
    expect(out.unmapped).toEqual([]);
    // concerns render as a table: the row carries the file and line the join found
    expect(out.__text).toContain(`,${ROOT}/main.tf,1,`);
    expect((out.summary as Record<string, number>).total).toBe(1);
    expect(out.iac_inventory).toMatchObject({ used: true, resources: 1, malformed: 0 });
    expect(out.__text).toContain("via: inventory_uid");
    expect(out.__text).toContain("full_address: aws_s3_bucket.logs");
    expect(out.__text).toContain(`path: ${ROOT}`);
  });

  it("without an inventory the same finding is unmapped, as before, and the result says nothing of one", async () => {
    const cwd = inventoryWorkspace(INVENTORY);
    const out = await ingest(makeCtx(cwd));
    expect((out.summary as Record<string, number>).total).toBe(0);
    expect((out.summary as Record<string, number>).unmapped).toBe(1);
    expect(out.__text).toContain(",no_resource_match,");
    expect(out).not.toHaveProperty("iac_inventory");
  });

  it("takes the inventory from $ARKWARDEN_IAC_INVENTORY_PATH, which the operator sets", async () => {
    const cwd = inventoryWorkspace(INVENTORY);
    const saved = process.env.ARKWARDEN_IAC_INVENTORY_PATH;
    process.env.ARKWARDEN_IAC_INVENTORY_PATH = join(cwd, "iac-inventory.json");
    try {
      const out = await ingest(makeCtx(cwd));
      expect((out.summary as Record<string, number>).total).toBe(1);
      expect(out.iac_inventory).toMatchObject({ used: true });
    } finally {
      if (saved === undefined) delete process.env.ARKWARDEN_IAC_INVENTORY_PATH;
      else process.env.ARKWARDEN_IAC_INVENTORY_PATH = saved;
    }
  });

  type Session = { scanSession?: { externalFixProofs?: Map<string, unknown> } };
  const sessionOf = (ctx: LocalToolContext) => (ctx as unknown as { toolState: Session }).toolState;

  /** The same Prowler file, for another check. */
  function useCheck(cwd: string, check: string) {
    const feed = JSON.parse(readFileSync(join(cwd, "external-findings.json"), "utf8"));
    feed[0].metadata.event_code = check;
    writeFileSync(join(cwd, "external-findings.json"), JSON.stringify(feed));
  }

  it("returns what to fix and what proves it; a check outside the crosswalk claims no static rule", async () => {
    const cwd = inventoryWorkspace(INVENTORY);
    const ctx = makeCtx(cwd);
    const out = await ingest(ctx, { iac_inventory: "iac-inventory.json" });
    expect(out.__text).toContain("fixes[1]:");
    expect(out.__text).toContain("outcome: fix_in_root");
    expect(out.__text).toContain(`file: ${ROOT}/main.tf`);
    expect(out.__text).toContain("kind: plan_only");
    expect(out.__text).toContain("not in the Prowler crosswalk");
    // recorded as plan-only, so the verifier does not read it as resolved
    expect([...(sessionOf(ctx).scanSession?.externalFixProofs?.values() ?? [])]).toEqual([
      { kind: "plan_only", rules: [], file: null, address: null },
    ]);
  });

  it("records the static rules of a crosswalked check for the verifier, not for the agent to supply", async () => {
    const cwd = inventoryWorkspace(INVENTORY);
    useCheck(cwd, "s3_bucket_default_encryption");
    const ctx = makeCtx(cwd);
    const out = await ingest(ctx, { iac_inventory: "iac-inventory.json" });
    expect(out.__text).toContain("kind: plan_and_static_rule");
    expect(out.__text).toContain("checkov:CKV_AWS_19");
    expect(out.__text).toContain("trivy:AVD-AWS-0088");
    expect(out.__text).toContain(
      "aws_s3_bucket_server_side_encryption_configuration,rule.apply_server_side_encryption_by_default.sse_algorithm",
    );
    const proofs = sessionOf(ctx).scanSession?.externalFixProofs;
    expect([...(proofs?.values() ?? [])]).toEqual([
      {
        kind: "plan_and_static_rule",
        rules: ["checkov:CKV_AWS_19", "trivy:AVD-AWS-0088"],
        file: `${ROOT}/main.tf`,
        address: "aws_s3_bucket.logs",
      },
    ]);
  });

  it("reports a check no Terraform fixes, and opens nothing for it", async () => {
    const cwd = inventoryWorkspace(INVENTORY);
    useCheck(cwd, "iam_root_mfa_enabled");
    const ctx = makeCtx(cwd);
    const out = await ingest(ctx, { iac_inventory: "iac-inventory.json" });
    expect((out.summary as Record<string, number>).total).toBe(0);
    expect(out.__text).not.toContain("fixes[");
    expect(out.__text).toContain(",cloud_only_check,");
    expect(sessionOf(ctx).scanSession?.externalFixProofs).toBeUndefined();
  });

  it("falls back to the heuristic, by name, for an inventory it cannot use", async () => {
    const cases: [Record<string, unknown> | string, string][] = [
      [{ ...INVENTORY, redaction: { ids_hashed: true } }, "iac_inventory_ids_hashed"],
      [{ ...INVENTORY, redaction: { addresses_dropped: true } }, "iac_inventory_addresses_dropped"],
      [{ schema: "other/v1", events: [] }, "iac_inventory_invalid"],
    ];
    for (const [inventory, code] of cases) {
      const cwd = inventoryWorkspace(inventory as Record<string, unknown>);
      const out = await ingest(makeCtx(cwd), { iac_inventory: "iac-inventory.json" });
      // the run still succeeds and the feed is still read
      expect(out.found).toBe(true);
      expect(out.iac_inventory).toMatchObject({ used: false, code });
      expect((out.summary as Record<string, number>).unmapped).toBe(1);
    }
  });

  it("names a missing, unparsable or non-JSON inventory, never an error", async () => {
    const cwd = inventoryWorkspace(INVENTORY);
    const missing = await ingest(makeCtx(cwd), { iac_inventory: "nope.json" });
    expect(missing.iac_inventory).toMatchObject({ used: false, code: "iac_inventory_not_found" });
    writeFileSync(join(cwd, "bad.json"), "{not json");
    const bad = await ingest(makeCtx(cwd), { iac_inventory: "bad.json" });
    expect(bad.iac_inventory).toMatchObject({ used: false, code: "iac_inventory_parse_error" });
  });

  it("refuses an inventory that is not a regular file instead of hanging on it", () => {
    const cwd = inventoryWorkspace(INVENTORY);
    // a directory and a FIFO: readFileSync on the FIFO would block forever
    mkdirSync(join(cwd, "a-dir.json"));
    execFileSync("mkfifo", [join(cwd, "pipe.json")]);
    return Promise.all(
      ["a-dir.json", "pipe.json"].map(async (p) => {
        const out = await ingest(makeCtx(cwd), { iac_inventory: p });
        expect(out.iac_inventory).toMatchObject({ used: false, code: "iac_inventory_unreadable" });
        expect(String(out.__text)).toContain("not a regular file");
      }),
    );
  });

  it("never shows an absolute runner path for the inventory", async () => {
    const cwd = inventoryWorkspace(INVENTORY);
    const used = await ingest(makeCtx(cwd), { iac_inventory: "iac-inventory.json" });
    expect((used.iac_inventory as { source_file: string }).source_file).toBe("iac-inventory.json");
    const missing = await ingest(makeCtx(cwd), { iac_inventory: "sub/nope.json" });
    expect((missing.iac_inventory as { reason: string }).reason).toBe(
      "no inventory file at sub/nope.json",
    );
    process.env.ARKWARDEN_IAC_INVENTORY_PATH = join(cwd, "env-missing.json");
    try {
      const env = await ingest(makeCtx(cwd));
      expect((env.iac_inventory as { reason: string }).reason).toBe(
        "no inventory file at env-missing.json",
      );
    } finally {
      delete process.env.ARKWARDEN_IAC_INVENTORY_PATH;
    }
  });

  it("confines an agent-named inventory to the workspace", async () => {
    const cwd = inventoryWorkspace(INVENTORY);
    const outside = mkdtempSync(join(tmpdir(), "iw-inv-out-"));
    dirs.push(outside);
    writeFileSync(join(outside, "inv.json"), JSON.stringify(INVENTORY));
    symlinkSync(join(outside, "inv.json"), join(cwd, "link.json"));
    for (const p of ["../../etc/passwd", join(outside, "inv.json"), "link.json"]) {
      const out = await ingest(makeCtx(cwd), { iac_inventory: p });
      expect(out.iac_inventory).toMatchObject({
        used: false,
        code: "iac_inventory_outside_workspace",
      });
    }
  });
});
