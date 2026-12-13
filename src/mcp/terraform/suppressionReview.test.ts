import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseCheckovOutput,
  parseTflintOutput,
  parseTrivyOutput,
} from "#app/mcp/terraform/scanners";
import {
  applySuppressionReview,
  RERAISED_LABEL,
  reviewScannerSuppressions,
} from "#app/mcp/terraform/suppressionReview";
import { markTreeUntrusted, resetTreeTrust } from "#app/mcp/terraform/treeTrust";
import type { ScannerOutcome } from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";
import type { GateBase } from "#app/utils/config/gateBaseRef";

/**
 * The scanners drop a finding their own skip comment or config file covers. On a pull request's
 * code only the target branch's suppressions apply: the review re-scans a copy with the others
 * removed, and raises what that copy finds and the real scan did not.
 *
 * Each fake scanner below answers from the tree it is handed, the way the real one would: a live
 * skip comment (or ignore file) for its rule gives its "skipped" output, anything else gives the
 * finding, in the JSON shape the scanner prints.
 */

const BUCKET = `resource "aws_s3_bucket" "b" {\n  bucket = "x"\n}\n`;

// `checkov -o json --quiet`: a skipped check is not listed at all
const checkovFailed = JSON.stringify({
  check_type: "terraform",
  results: {
    failed_checks: [
      {
        check_id: "CKV_AWS_20",
        check_name: "S3 Bucket has an ACL defined which allows public READ access.",
        check_result: { result: "FAILED" },
        file_path: "/main.tf",
        file_line_range: [2, 4],
        resource: "aws_s3_bucket.b",
        severity: "HIGH",
      },
    ],
  },
  summary: { passed: 0, failed: 1, skipped: 0, parsing_errors: 0 },
});
const checkovSkipped = JSON.stringify({
  check_type: "terraform",
  results: { failed_checks: [] },
  summary: { passed: 0, failed: 0, skipped: 1, parsing_errors: 0 },
});

// `trivy config --format json`: an ignored misconfiguration is not listed
const trivyFailed = JSON.stringify({
  SchemaVersion: 2,
  Results: [
    {
      Target: "main.tf",
      Class: "config",
      Type: "terraform",
      Misconfigurations: [
        {
          ID: "AWS-0086",
          AVDID: "AVD-AWS-0086",
          Title: "S3 Access block should block public ACL",
          Message: "No public access block so not blocking public acls",
          Severity: "HIGH",
          Status: "FAIL",
          CauseMetadata: { Resource: "aws_s3_bucket.b", StartLine: 2, EndLine: 4 },
        },
      ],
    },
  ],
});
const trivyClean = JSON.stringify({ SchemaVersion: 2, Results: [] });

// `tflint --format json`
const tflintFailed = JSON.stringify({
  issues: [
    {
      rule: { name: "terraform_required_providers", severity: "warning", link: "https://x" },
      message: 'Missing version constraint for provider "aws"',
      range: { filename: "main.tf", start: { line: 2 } },
    },
  ],
  errors: [],
});
const tflintClean = JSON.stringify({ issues: [], errors: [] });

const read = (dir: string, file: string) =>
  existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : "";

/** An outcome per scanner, from the tree at `dir`, as each real scanner decides. */
function fakeScan(dir: string): ScannerOutcome[] {
  const tf = read(dir, "main.tf");
  const trivyIgnored =
    /#\s*trivy:ignore:(?:AVD-AWS-0086|\*)/.test(tf) ||
    /AVD-AWS-0086/.test(read(dir, ".trivyignore"));
  const checkovSkip =
    /#\s*(?:checkov|cortex):skip=CKV_AWS_20/.test(tf) ||
    /CKV_AWS_20/.test(read(dir, ".checkov.yaml"));
  const tflintIgnored =
    /#\s*tflint-ignore: [^#]*terraform_required_providers/.test(tf) ||
    /terraform_required_providers/.test(read(dir, "mod/.tflint.hcl"));
  return [
    {
      source: "checkov",
      ran: true,
      concerns: parseCheckovOutput(checkovSkip ? checkovSkipped : checkovFailed),
    },
    {
      source: "trivy",
      ran: true,
      concerns: parseTrivyOutput(trivyIgnored ? trivyClean : trivyFailed),
    },
    {
      source: "tflint",
      ran: true,
      concerns: parseTflintOutput(tflintIgnored ? tflintClean : tflintFailed),
    },
  ];
}

let dir: string;
let tmp: string;
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "ignore"] });
const BASE: GateBase = { kind: "base", ref: "main" };

/** Write `text` at `f` under the repository, or with null remove it. */
function put(f: string, text: string | null): void {
  if (text === null) {
    rmSync(join(dir, f));
    return;
  }
  mkdirSync(dirname(join(dir, f)), { recursive: true });
  writeFileSync(join(dir, f), text);
}

/** A repository whose `main` holds `base`, checked out on a branch that writes `head`. */
function repo(base: Record<string, string>, head: Record<string, string | null>): void {
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  for (const [f, text] of Object.entries(base)) put(f, text);
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "-q", "-b", "feature");
  for (const [f, text] of Object.entries(head)) put(f, text);
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "pr");
}

async function review(base: GateBase = BASE) {
  const scan = vi.fn(async (cwd: string) => fakeScan(cwd));
  const outcomes = fakeScan(dir);
  const result = await reviewScannerSuppressions(dir, outcomes, {}, tmp, { scan, base });
  return { result, scan, outcomes };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "supp-review-"));
  tmp = mkdtempSync(join(tmpdir(), "supp-review-tmp-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  resetTreeTrust();
  rmSync(dir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

describe("checkov", () => {
  it("raises the finding a #checkov:skip this pull request added hid", async () => {
    repo({ "main.tf": BUCKET }, { "main.tf": `# checkov:skip=CKV_AWS_20: fine\n${BUCKET}` });
    const { result } = await review();
    expect(result?.addedSkips).toEqual(["main.tf:1"]);
    expect(result?.reraised.map((c) => c.rule_id)).toEqual(["checkov:CKV_AWS_20"]);
    expect(result?.reraised[0]?.severity).toBe("high");
    expect(result?.reraised[0]?.evidence).toContain(RERAISED_LABEL);
  });

  it("keeps a #checkov:skip the target branch already carries, even on another line", async () => {
    const skipped = `# checkov:skip=CKV_AWS_20: fine\n${BUCKET}`;
    repo({ "main.tf": skipped }, { "main.tf": `# a new comment\n\n${skipped}` });
    const { result, scan } = await review();
    expect(result?.addedSkips).toEqual([]);
    expect(result?.reraised).toEqual([]);
    // nothing to re-check, so no second scan
    expect(scan).not.toHaveBeenCalled();
  });

  it("judges a .checkov.yaml this pull request added by the target branch's (none)", async () => {
    repo({ "main.tf": BUCKET }, { ".checkov.yaml": "skip-check:\n  - CKV_AWS_20\n" });
    const { result } = await review();
    expect(result?.configChanged).toEqual([".checkov.yaml"]);
    expect(result?.reraised.map((c) => c.rule_id)).toEqual(["checkov:CKV_AWS_20"]);
  });
});

describe("trivy", () => {
  it("raises the finding a #trivy:ignore this pull request added hid", async () => {
    repo({ "main.tf": BUCKET }, { "main.tf": `#trivy:ignore:AVD-AWS-0086\n${BUCKET}` });
    const { result } = await review();
    expect(result?.reraised.map((c) => c.rule_id)).toEqual(["trivy:AVD-AWS-0086"]);
  });

  it("raises what a .trivyignore this pull request added hid, and keeps the target branch's", async () => {
    repo({ "main.tf": BUCKET }, { ".trivyignore": "AVD-AWS-0086\n" });
    expect((await review()).result?.reraised.map((c) => c.rule_id)).toEqual(["trivy:AVD-AWS-0086"]);
  });

  it("keeps a .trivyignore the target branch already has", async () => {
    repo({ "main.tf": BUCKET, ".trivyignore": "AVD-AWS-0086\n" }, { "other.txt": "x\n" });
    const { result, scan } = await review();
    expect(result?.configChanged).toEqual([]);
    expect(result?.reraised).toEqual([]);
    expect(scan).not.toHaveBeenCalled();
  });

  it("does not re-scan for config an untrusted tree's scanners never read", async () => {
    markTreeUntrusted("test: untrusted");
    repo({ "main.tf": BUCKET }, { ".trivyignore": "AVD-AWS-0086\n" });
    const { result, scan } = await review();
    expect(result?.configChanged).toEqual([".trivyignore"]);
    expect(result?.configApplies).toBe(false);
    expect(scan).not.toHaveBeenCalled();
  });
});

describe("tflint", () => {
  it("raises the finding a # tflint-ignore this pull request added hid", async () => {
    repo(
      { "main.tf": BUCKET },
      { "main.tf": `# tflint-ignore: terraform_required_providers\n${BUCKET}` },
    );
    const { result } = await review();
    expect(result?.reraised.map((c) => c.rule_id)).toEqual(["tflint:terraform_required_providers"]);
  });
});

describe("a skip comment the pull request edits", () => {
  const OTHER = `resource "aws_s3_bucket" "c" {\n  bucket = "y"\n}\n`;

  it("keeps one whose justification alone changed: same check, same resource", async () => {
    repo(
      { "main.tf": `# checkov:skip=CKV_AWS_20: fine\n${BUCKET}` },
      { "main.tf": `# checkov:skip=CKV_AWS_20: served through CloudFront only\n${BUCKET}` },
    );
    const { result, scan } = await review();
    expect(result?.addedSkips).toEqual([]);
    expect(result?.reraised).toEqual([]);
    expect(scan).not.toHaveBeenCalled();
  });

  it("raises again what one whose check id changed hides", async () => {
    repo(
      { "main.tf": `# checkov:skip=CKV_AWS_18: fine\n${BUCKET}` },
      { "main.tf": `# checkov:skip=CKV_AWS_20: fine\n${BUCKET}` },
    );
    const { result } = await review();
    expect(result?.addedSkips).toEqual(["main.tf:1"]);
    expect(result?.reraised.map((c) => c.rule_id)).toEqual(["checkov:CKV_AWS_20"]);
  });

  it("raises again what one widened to a wildcard hides", async () => {
    repo(
      { "main.tf": `#trivy:ignore:AVD-AWS-0089\n${BUCKET}` },
      { "main.tf": `#trivy:ignore:*\n${BUCKET}` },
    );
    const { result } = await review();
    expect(result?.addedSkips).toEqual(["main.tf:1"]);
    expect(result?.reraised.map((c) => c.rule_id)).toEqual(["trivy:AVD-AWS-0086"]);
  });

  it("raises again what one moved to another resource hides", async () => {
    repo(
      { "main.tf": `${BUCKET}# checkov:skip=CKV_AWS_20: fine\n${OTHER}` },
      { "main.tf": `# checkov:skip=CKV_AWS_20: fine\n${BUCKET}${OTHER}` },
    );
    const { result } = await review();
    expect(result?.addedSkips).toEqual(["main.tf:1"]);
    expect(result?.reraised.map((c) => c.rule_id)).toEqual(["checkov:CKV_AWS_20"]);
  });

  it("narrows a list to the checks the target branch carries, raising only the added one", async () => {
    const scan = vi.fn(async (cwd: string) => {
      // the copy keeps the reviewed rule live and drops only the added one
      expect(read(cwd, "main.tf").split("\n")[0]).toBe("# tflint-ignore: aws_unused");
      return fakeScan(cwd);
    });
    repo(
      { "main.tf": `# tflint-ignore: aws_unused\n${BUCKET}` },
      { "main.tf": `# tflint-ignore: aws_unused, terraform_required_providers\n${BUCKET}` },
    );
    const result = await reviewScannerSuppressions(dir, fakeScan(dir), {}, tmp, {
      scan,
      base: BASE,
    });
    expect(scan).toHaveBeenCalledOnce();
    expect(result?.reraised.map((c) => c.rule_id)).toEqual(["tflint:terraform_required_providers"]);
  });

  it("reads Checkov's cortex: prefix as a skip", async () => {
    repo({ "main.tf": BUCKET }, { "main.tf": `#cortex:skip=CKV_AWS_20\n${BUCKET}` });
    expect((await review()).result?.reraised.map((c) => c.rule_id)).toEqual(["checkov:CKV_AWS_20"]);
  });
});

describe("scanner config below the scan root", () => {
  const TFLINT_OFF = 'rule "terraform_required_providers" {\n  enabled = false\n}\n';

  it("judges a module directory's .tflint.hcl by the target branch's (none)", async () => {
    repo({ "main.tf": BUCKET, "mod/main.tf": BUCKET }, { "mod/.tflint.hcl": TFLINT_OFF });
    const { result } = await review();
    expect(result?.configChanged).toEqual(["mod/.tflint.hcl"]);
    expect(result?.reraised.map((c) => c.rule_id)).toEqual(["tflint:terraform_required_providers"]);
  });

  it("puts back a module directory's config the pull request deletes", async () => {
    repo(
      { "main.tf": BUCKET, "mod/main.tf": BUCKET, "mod/.tflint.hcl": "# base\n" },
      {
        "mod/.tflint.hcl": null,
      },
    );
    const seen: string[] = [];
    const scan = vi.fn(async (cwd: string) => {
      seen.push(read(cwd, "mod/.tflint.hcl"));
      return fakeScan(cwd);
    });
    const result = await reviewScannerSuppressions(dir, fakeScan(dir), {}, tmp, {
      scan,
      base: BASE,
    });
    expect(result?.configChanged).toEqual(["mod/.tflint.hcl"]);
    expect(seen).toEqual(["# base\n"]);
    expect(existsSync(join(dir, "mod/.tflint.hcl"))).toBe(false);
  });

  it("leaves alone config no scanner reads: Trivy's below the root, any in a directory with no Terraform", async () => {
    repo(
      { "main.tf": BUCKET, "mod/main.tf": BUCKET },
      {
        "mod/.trivyignore": "AVD-AWS-0086\n",
        "docs/.checkov.yaml": "skip-check:\n  - CKV_AWS_20\n",
      },
    );
    const { result, scan } = await review();
    expect(result?.configChanged).toEqual([]);
    expect(scan).not.toHaveBeenCalled();
  });
});

describe("the run, not the scanner", () => {
  it("leaves a run that is not a pull request's as it was", async () => {
    repo({ "main.tf": BUCKET }, { "main.tf": `# checkov:skip=CKV_AWS_20: fine\n${BUCKET}` });
    const { result, scan } = await review({ kind: "not-a-pr" });
    expect(result).toBeUndefined();
    expect(scan).not.toHaveBeenCalled();
  });

  it("trusts no skip comment on a pull request whose target branch names nothing readable", async () => {
    const skipped = `# checkov:skip=CKV_AWS_20: fine\n${BUCKET}`;
    repo({ "main.tf": skipped }, { "other.txt": "x\n" });
    const { result } = await review({ kind: "none-trusted" });
    expect(result?.reraised.map((c) => c.rule_id)).toEqual(["checkov:CKV_AWS_20"]);
  });

  it("never writes to the checked-out tree", async () => {
    const head = `# checkov:skip=CKV_AWS_20: fine\n${BUCKET}`;
    repo({ "main.tf": BUCKET }, { "main.tf": head, ".trivyignore": "AVD-AWS-0086\n" });
    await review();
    expect(read(dir, "main.tf")).toBe(head);
    expect(read(dir, ".trivyignore")).toBe("AVD-AWS-0086\n");
  });

  it("reports a scanner as not run when the re-scan could not run it", async () => {
    repo({ "main.tf": BUCKET }, { "main.tf": `# checkov:skip=CKV_AWS_20: fine\n${BUCKET}` });
    const outcomes = fakeScan(dir);
    const result = await reviewScannerSuppressions(dir, outcomes, {}, tmp, {
      base: BASE,
      scan: async (cwd) =>
        fakeScan(cwd).map((o) =>
          o.source === "checkov" ? { ...o, ran: false, skipped_reason: "boom", concerns: [] } : o,
        ),
    });
    const applied = applySuppressionReview(outcomes, result);
    const checkov = applied.find((o) => o.source === "checkov");
    expect(checkov?.ran).toBe(false);
    expect(checkov?.skipped_reason).toContain("boom");
    expect(applied.find((o) => o.source === "trivy")?.ran).toBe(true);
  });

  it("adds each raised finding to its scanner's outcome", async () => {
    repo({ "main.tf": BUCKET }, { "main.tf": `#trivy:ignore:AVD-AWS-0086\n${BUCKET}` });
    const { result, outcomes } = await review();
    const applied = applySuppressionReview(outcomes, result);
    expect(applied.find((o) => o.source === "trivy")?.concerns.map((c) => c.rule_id)).toEqual([
      "trivy:AVD-AWS-0086",
    ]);
  });
});

/** Whether this host lets an unprivileged process make a symlink (Windows without developer mode does not). */
const canSymlink = (() => {
  const probe = mkdtempSync(join(tmpdir(), "supp-review-link-"));
  try {
    symlinkSync(join(probe, "x"), join(probe, "y"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

describe.skipIf(!canSymlink)("links in the pull request's checkout", () => {
  let outside: string;
  beforeEach(() => {
    outside = mkdtempSync(join(tmpdir(), "supp-review-outside-"));
  });
  afterEach(() => {
    rmSync(outside, { recursive: true, force: true });
  });

  it("never writes through a .tf or config link that leaves the tree, and fails closed", async () => {
    const victimTf = `# checkov:skip=CKV_AWS_20: fine\n${BUCKET}`;
    const victimCfg = "skip-check:\n  - CKV_AWS_20\n";
    writeFileSync(join(outside, "victim.tf"), victimTf);
    writeFileSync(join(outside, "victim.yaml"), victimCfg);
    repo({ "main.tf": BUCKET }, {});
    rmSync(join(dir, "main.tf"));
    symlinkSync(join(outside, "victim.tf"), join(dir, "main.tf"));
    symlinkSync(join(outside, "victim.yaml"), join(dir, ".checkov.yaml"));

    const scan = vi.fn(async (cwd: string) => fakeScan(cwd));
    const outcomes = fakeScan(dir);
    const result = await reviewScannerSuppressions(dir, outcomes, {}, tmp, { scan, base: BASE });

    expect(readFileSync(join(outside, "victim.tf"), "utf8")).toBe(victimTf);
    expect(readFileSync(join(outside, "victim.yaml"), "utf8")).toBe(victimCfg);
    expect(scan).not.toHaveBeenCalled();
    // every scanner that ran is reported as not run: the gate cannot pass on it
    const applied = applySuppressionReview(outcomes, result);
    expect(applied.filter((o) => o.ran)).toEqual([]);
    expect(applied.find((o) => o.source === "checkov")?.skipped_reason).toContain("links outside");
  });

  it("fails closed on a module directory's config that links out of the tree", async () => {
    writeFileSync(join(outside, "victim.hcl"), "# victim\n");
    repo({ "main.tf": BUCKET, "mod/main.tf": BUCKET }, {});
    symlinkSync(join(outside, "victim.hcl"), join(dir, "mod", ".tflint.hcl"));

    const scan = vi.fn(async (cwd: string) => fakeScan(cwd));
    const outcomes = fakeScan(dir);
    const result = await reviewScannerSuppressions(dir, outcomes, {}, tmp, { scan, base: BASE });

    expect(readFileSync(join(outside, "victim.hcl"), "utf8")).toBe("# victim\n");
    expect(scan).not.toHaveBeenCalled();
    expect(applySuppressionReview(outcomes, result).filter((o) => o.ran)).toEqual([]);
  });

  it("replaces an in-tree config link with the target branch's copy, leaving its target alone", async () => {
    repo({ "main.tf": BUCKET }, {});
    mkdirSync(join(dir, "cfg"));
    writeFileSync(join(dir, "cfg", "checkov.yaml"), "skip-check:\n  - CKV_AWS_20\n");
    symlinkSync(join(dir, "cfg", "checkov.yaml"), join(dir, ".checkov.yaml"));

    const { result } = await review();
    expect(result?.configChanged).toEqual([".checkov.yaml"]);
    expect(result?.reraised.map((c) => c.rule_id)).toEqual(["checkov:CKV_AWS_20"]);
    expect(read(dir, "cfg/checkov.yaml")).toBe("skip-check:\n  - CKV_AWS_20\n");
  });

  it("defuses every skip comment read through an in-tree .tf link", async () => {
    repo({ "main.tf": BUCKET }, {});
    mkdirSync(join(dir, "real"));
    const skipped = `# checkov:skip=CKV_AWS_20: fine\n${BUCKET}`;
    writeFileSync(join(dir, "real", "bucket.txt"), skipped);
    rmSync(join(dir, "main.tf"));
    symlinkSync(join(dir, "real", "bucket.txt"), join(dir, "main.tf"));

    const { result } = await review();
    expect(result?.addedSkips).toContain("main.tf:1");
    expect(result?.reraised.map((c) => c.rule_id)).toEqual(["checkov:CKV_AWS_20"]);
    expect(read(dir, "real/bucket.txt")).toBe(skipped);
  });
});

describe("the log of a run that counts findings without naming them", () => {
  const logged = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.map((c) => c.map(String).join(" ")).join("\n");

  it("counts the skip comments this pull request adds without naming where they are", async () => {
    repo({ "main.tf": BUCKET }, { "main.tf": `# checkov:skip=CKV_AWS_20: fine\n${BUCKET}` });
    const warning = vi.spyOn(log, "warning");
    const scan = vi.fn(async (cwd: string) => fakeScan(cwd));
    const result = await reviewScannerSuppressions(dir, fakeScan(dir), {}, tmp, {
      scan,
      base: BASE,
      countsOnly: true,
    });
    // the review itself is unchanged: the site is recorded, the finding raised again
    expect(result?.addedSkips).toEqual(["main.tf:1"]);
    expect(result?.reraised.map((c) => c.rule_id)).toEqual(["checkov:CKV_AWS_20"]);
    expect(logged(warning)).toContain("adds 1 scanner skip comment(s)");
    expect(logged(warning)).not.toContain("main.tf");
  });

  it("names them on a run that may", async () => {
    repo({ "main.tf": BUCKET }, { "main.tf": `# checkov:skip=CKV_AWS_20: fine\n${BUCKET}` });
    const warning = vi.spyOn(log, "warning");
    await review();
    expect(logged(warning)).toContain("main.tf:1");
  });
});
