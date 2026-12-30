import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { proveSuggestions, type SuggestionCandidate } from "#app/mcp/suggestionProver";
import { buildConcern, type Concern, resourceAddressAt } from "#app/scan/index";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf-8",
  }).trim();

function repo(files: Record<string, string>): string {
  const cwd = mkdtempSync(join(tmpdir(), "iw-prover-"));
  dirs.push(cwd);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, rel)), { recursive: true });
    writeFileSync(join(cwd, rel), text);
  }
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "head");
  return cwd;
}

/**
 * A stand-in scanner with three rules, enough to tell the prover's verdicts apart:
 * a bucket without `sse = true` (trivy), a bucket with `acl = "public-read"`
 * (checkov), and any `INVALID` token (terraform-validate).
 */
async function scan(cwd: string): Promise<Concern[]> {
  const out: Concern[] = [];
  for (const file of readdirSync(cwd).filter((f) => f.endsWith(".tf"))) {
    const text = readFileSync(join(cwd, file), "utf-8");
    const lines = text.split(/\r?\n/);
    const flag = (source: Concern["source"], rule: string, line: number) =>
      out.push(
        buildConcern({
          source,
          rule,
          file,
          line,
          severity: "high",
          category: "security",
          evidence: rule,
          remediation_hint: null,
        }),
      );
    lines.forEach((l, i) => {
      if (l.startsWith('resource "aws_s3_bucket"')) {
        const address = resourceAddressAt(text, i + 1);
        const block = text.slice(text.indexOf(l));
        const body = block.slice(0, block.indexOf("\n}") + 2);
        if (address && !body.includes("sse = true")) flag("trivy", "AVD-AWS-0088", i + 1);
      }
      if (l.includes('acl = "public-read"')) flag("checkov", "CKV_AWS_20", i + 1);
      if (l.includes("INVALID")) flag("terraform-validate", "invalid", i + 1);
    });
  }
  return out;
}

const TF =
  'resource "aws_s3_bucket" "logs" {\n  bucket = "logs"\n}\n\nresource "aws_s3_bucket" "audit" {\n  bucket = "audit"\n}\n';

async function findingAt(cwd: string, line: number) {
  const c = (await scan(cwd)).find((x) => x.location.line === line && x.source === "trivy");
  if (!c) throw new Error(`no finding at ${line}`);
  return {
    concern: c,
    address: resourceAddressAt(readFileSync(join(cwd, "main.tf"), "utf-8"), line),
  };
}

async function candidate(cwd: string, index: number, over: Partial<SuggestionCandidate>) {
  return {
    index,
    path: "main.tf",
    startLine: 2,
    line: 2,
    side: "RIGHT" as const,
    suggestion: '  bucket = "logs"\n  sse = true',
    finding: await findingAt(cwd, over.startLine === 6 ? 5 : 1),
    ...over,
  };
}

describe("proveSuggestions", () => {
  it("proves a suggestion that clears its finding and adds nothing", async () => {
    const cwd = repo({ "main.tf": TF });
    const [proof] = await proveSuggestions(
      { repoCwd: cwd, tmpdir: tmpdir(), candidates: [await candidate(cwd, 0, {})] },
      { scan },
    );
    expect(proof).toMatchObject({ proven: true });
    expect(proof?.reason).toContain("no longer reports trivy:AVD-AWS-0088");
    // the checkout itself is untouched and the scratch worktree is gone
    expect(readFileSync(join(cwd, "main.tf"), "utf-8")).toBe(TF);
    expect(git(cwd, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("does not prove one that clears the finding but introduces another", async () => {
    const cwd = repo({ "main.tf": TF });
    const [proof] = await proveSuggestions(
      {
        repoCwd: cwd,
        tmpdir: tmpdir(),
        candidates: [
          await candidate(cwd, 0, {
            suggestion: '  bucket = "logs"\n  sse = true\n  acl = "public-read"',
          }),
        ],
      },
      { scan },
    );
    expect(proof).toMatchObject({ proven: false });
    expect(proof?.reason).toContain("new finding");
  });

  it("does not prove one that fails validate", async () => {
    const cwd = repo({ "main.tf": TF });
    const [proof] = await proveSuggestions(
      {
        repoCwd: cwd,
        tmpdir: tmpdir(),
        candidates: [
          await candidate(cwd, 0, { suggestion: '  bucket = "logs"\n  sse = true\n  INVALID' }),
        ],
      },
      { scan },
    );
    expect(proof?.proven).toBe(false);
  });

  it("does not prove one whose fix needs lines outside its range", async () => {
    const cwd = repo({ "main.tf": TF });
    // replaces only the bucket name: the encryption the finding wants is elsewhere
    const [proof] = await proveSuggestions(
      {
        repoCwd: cwd,
        tmpdir: tmpdir(),
        candidates: [await candidate(cwd, 0, { suggestion: '  bucket = "logs-v2"' })],
      },
      { scan },
    );
    expect(proof).toMatchObject({ proven: false });
    expect(proof?.reason).toContain("still reports");
  });

  it("keeps a good suggestion proven when another in the batch is bad", async () => {
    const cwd = repo({ "main.tf": TF });
    const good = await candidate(cwd, 0, {});
    const bad = await candidate(cwd, 1, {
      startLine: 6,
      line: 6,
      suggestion: '  bucket = "audit"\n  sse = true\n  acl = "public-read"',
    });
    const proofs = await proveSuggestions(
      { repoCwd: cwd, tmpdir: tmpdir(), candidates: [good, bad] },
      { scan },
    );
    expect(proofs.map((p) => p.proven)).toEqual([true, false]);
  });

  it("fails closed on what it cannot apply", async () => {
    const cwd = repo({ "main.tf": TF });
    const left = await candidate(cwd, 0, { side: "LEFT" });
    const a = await candidate(cwd, 1, { startLine: 1, line: 2 });
    const b = await candidate(cwd, 2, { startLine: 2, line: 3 });
    const proofs = await proveSuggestions(
      { repoCwd: cwd, tmpdir: tmpdir(), candidates: [left, a, b] },
      { scan },
    );
    expect(proofs.map((p) => p.proven)).toEqual([false, false, false]);
    expect(proofs[0]?.reason).toContain("old side");
    expect(proofs[1]?.reason).toContain("overlaps");
  });

  it("writes nothing for a path that leaves the scratch copy", async () => {
    const cwd = repo({ "main.tf": TF });
    const outside = mkdtempSync(join(tmpdir(), "iw-prover-outside-"));
    dirs.push(outside);
    writeFileSync(join(outside, "keep.tf"), TF);
    symlinkSync(join(outside, "keep.tf"), join(cwd, "linked.tf"));
    symlinkSync(outside, join(cwd, "linkdir"));
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "links");
    const config = readFileSync(join(cwd, ".git/config"), "utf-8");
    const climb = `${"../".repeat(30)}${cwd.slice(1)}`;
    const paths = [
      `${climb}/.git/config`,
      `${climb}/main.tf`,
      ".git/config",
      ".GIT/config",
      join(cwd, "main.tf"),
      "linked.tf",
      "linkdir/keep.tf",
    ];
    const candidates = await Promise.all(
      paths.map((path, i) => candidate(cwd, i, { path, suggestion: "marker" })),
    );
    const proofs = await proveSuggestions({ repoCwd: cwd, tmpdir: tmpdir(), candidates }, { scan });
    expect(proofs.every((p) => !p.proven)).toBe(true);
    expect(readFileSync(join(cwd, ".git/config"), "utf-8")).toBe(config);
    expect(readFileSync(join(cwd, "main.tf"), "utf-8")).toBe(TF);
    expect(readFileSync(join(outside, "keep.tf"), "utf-8")).toBe(TF);
  });

  it("stays unproven when the re-scan throws", async () => {
    const cwd = repo({ "main.tf": TF });
    const [proof] = await proveSuggestions(
      { repoCwd: cwd, tmpdir: tmpdir(), candidates: [await candidate(cwd, 0, {})] },
      {
        scan: async () => {
          throw new Error("trivy crashed");
        },
      },
    );
    expect(proof).toMatchObject({ proven: false, reason: "the re-scan could not run." });
  });

  it("applies repo-relative paths when the review runs from a subdirectory", async () => {
    const cwd = repo({ "infra/main.tf": TF });
    const sub = join(cwd, "infra");
    const finding = {
      concern: (await scan(sub)).find((c) => c.location.line === 1) as Concern,
      address: "aws_s3_bucket.logs",
    };
    const scanned: string[][] = [];
    const [proof] = await proveSuggestions(
      {
        repoCwd: sub,
        tmpdir: tmpdir(),
        candidates: [
          {
            index: 0,
            path: "infra/main.tf",
            startLine: 2,
            line: 2,
            side: "RIGHT",
            suggestion: '  bucket = "logs"\n  sse = true',
            finding,
          },
        ],
      },
      {
        scan: (dir, files) => {
          scanned.push(files);
          return scan(dir);
        },
      },
    );
    expect(proof?.proven).toBe(true);
    // both scans cover the roots the suggestion's file reaches, named relative to the scan
    expect(scanned).toEqual([["main.tf"], ["main.tf"]]);
  });
});

describe("proveSuggestions — scan budget and matching", () => {
  const counting = () => {
    let calls = 0;
    return {
      calls: () => calls,
      scan: async (cwd: string) => {
        calls++;
        return scan(cwd);
      },
    };
  };

  it("costs one extra scan when the batch is clean", async () => {
    const cwd = repo({ "main.tf": TF });
    const s = counting();
    await proveSuggestions(
      { repoCwd: cwd, tmpdir: tmpdir(), candidates: [await candidate(cwd, 0, {})] },
      s,
    );
    expect(s.calls()).toBe(2);
  });

  it("never scans when nothing can be applied", async () => {
    const cwd = repo({ "main.tf": TF });
    const s = counting();
    const proofs = await proveSuggestions(
      { repoCwd: cwd, tmpdir: tmpdir(), candidates: [await candidate(cwd, 0, { side: "LEFT" })] },
      s,
    );
    expect(s.calls()).toBe(0);
    expect(proofs).toEqual([
      { index: 0, proven: false, reason: expect.stringContaining("old side") },
    ]);
  });

  it("re-checks at most four suggestions one by one when the batch breaks something", async () => {
    const buckets = Array.from(
      { length: 6 },
      (_, i) => `resource "aws_s3_bucket" "b${i}" {\n  bucket = "b${i}"\n}\n`,
    ).join("\n");
    const cwd = repo({ "main.tf": buckets });
    const s = counting();
    const all = (await scan(cwd)).sort((a, b) => (a.location.line ?? 0) - (b.location.line ?? 0));
    const candidates = all.map((c, i) => ({
      index: i,
      path: "main.tf",
      startLine: (c.location.line ?? 0) + 1,
      line: (c.location.line ?? 0) + 1,
      side: "RIGHT" as const,
      // the last one also opens its bucket, so the batch introduces a finding
      suggestion: `  bucket = "b${i}"\n  sse = true${i === 5 ? '\n  acl = "public-read"' : ""}`,
      finding: { concern: c, address: `aws_s3_bucket.b${i}` },
    }));
    const proofs = await proveSuggestions({ repoCwd: cwd, tmpdir: tmpdir(), candidates }, s);
    // before + batch + four singles
    expect(s.calls()).toBe(6);
    expect(proofs.slice(0, 4).map((p) => p.proven)).toEqual([true, true, true, true]);
    expect(proofs.slice(4).map((p) => p.proven)).toEqual([false, false]);
    expect(proofs[4]?.reason).toContain("not re-checked on its own");
    expect(proofs[5]?.reason).toContain("not re-checked on its own");
  });

  it("does not credit a suggestion with clearing a different resource's finding", async () => {
    const cwd = repo({ "main.tf": TF });
    // claims the `logs` finding, but encrypts `audit`
    const [proof] = await proveSuggestions(
      {
        repoCwd: cwd,
        tmpdir: tmpdir(),
        candidates: [
          {
            ...(await candidate(cwd, 0, {})),
            startLine: 6,
            line: 6,
            suggestion: '  bucket = "audit"\n  sse = true',
          },
        ],
      },
      { scan },
    );
    expect(proof).toMatchObject({ proven: false });
    expect(proof?.reason).toContain("still reports");
  });

  it("rejects an inverted or zero-based range, but not the same lines in another file", async () => {
    const cwd = repo({ "main.tf": TF, "other.tf": TF });
    const base = await candidate(cwd, 0, {});
    const proofs = await proveSuggestions(
      {
        repoCwd: cwd,
        tmpdir: tmpdir(),
        candidates: [
          { ...base, index: 0, startLine: 7, line: 6 },
          { ...base, index: 1, startLine: 0, line: 0 },
          { ...base, index: 2 },
          { ...base, index: 3, path: "other.tf" },
        ],
      },
      { scan },
    );
    expect(proofs[0]?.reason).toContain("invalid");
    expect(proofs[1]?.reason).toContain("invalid");
    expect(proofs[2]?.reason).not.toContain("overlaps");
    expect(proofs[3]?.reason).not.toContain("overlaps");
  });

  it("fails closed outside a git checkout", async () => {
    const plain = mkdtempSync(join(tmpdir(), "iw-prover-nogit-"));
    dirs.push(plain);
    writeFileSync(join(plain, "main.tf"), TF);
    const cwd = repo({ "main.tf": TF });
    const [noGit] = await proveSuggestions(
      { repoCwd: plain, tmpdir: tmpdir(), candidates: [await candidate(cwd, 0, {})] },
      { scan },
    );
    expect(noGit).toMatchObject({ proven: false });
    expect(noGit?.reason).toContain("scratch copy");
  });

  it("fails closed on a file outside the scanned directory", async () => {
    const nested = repo({ "infra/main.tf": TF, "main.tf": TF });
    const [outside] = await proveSuggestions(
      {
        repoCwd: join(nested, "infra"),
        tmpdir: tmpdir(),
        candidates: [await candidate(nested, 0, {})],
      },
      { scan },
    );
    expect(outside).toMatchObject({ proven: false });
    expect(outside?.reason).toContain("outside the scanned directory");
  });

  it("keeps a CRLF file CRLF", async () => {
    const cwd = repo({ "main.tf": TF.replace(/\n/g, "\r\n") });
    const seen: string[] = [];
    await proveSuggestions(
      { repoCwd: cwd, tmpdir: tmpdir(), candidates: [await candidate(cwd, 0, {})] },
      {
        scan: async (dir) => {
          seen.push(readFileSync(join(dir, "main.tf"), "utf-8"));
          return scan(dir);
        },
      },
    );
    expect(seen[1]).toContain('  bucket = "logs"\r\n  sse = true\r\n');
    expect(seen[1]).not.toMatch(/[^\r]\n/);
  });
});
