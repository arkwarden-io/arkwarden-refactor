/**
 * The customer-PR review eval, deterministic layer: runs the engine's real scan
 * delta (both sides scanned by the real toolchain) over every labelled case in
 * `test/eval/review-cases/` and scores the introduced findings against the
 * labels (see `reviewScoring.ts`).
 *
 *   pnpm eval:review-delta                         # every case
 *   pnpm eval:review-delta -- --case open-ssh-ingress
 *   pnpm eval:review-delta -- --tools "all,-tflint"  # a tools_enabled list
 *
 * Each case becomes a throwaway git repo with two commits, base then head, so
 * the delta runs exactly as it does on a pull request: base scanned in a
 * worktree, matched by rule and resource address.
 *
 * Needs the scanners on PATH (trivy, checkov; terraform and tflint where
 * available) — a missing one is skipped on both sides alike, which narrows the
 * eval rather than skewing it. On Windows trivy needs its checks cache warm
 * (see the local-scanner notes). Results land in the gitignored
 * `test/eval/results/review-delta.json`.
 *
 * Exit codes: 0 = scored, 1 = a case failed to run, 2 = configuration error.
 */
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { LocalToolContext } from "#app/mcp/localContext";
import { captureGateScan } from "#app/mcp/terraform/gateScanSession";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { log } from "#app/utils/cli";
import { parseToolSelection } from "#app/utils/config/toolSelection";
import { type ReviewLabels, scoreDelta } from "./reviewScoring.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const casesDir = join(repoRoot, "test", "eval", "review-cases");

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg, i) => !(i === 0 && arg === "--")),
  options: {
    case: { type: "string" },
    tools: { type: "string", default: "all" },
  },
});

const cases = readdirSync(casesDir).filter(
  (d) => existsSync(join(casesDir, d, "labels.json")) && (!values.case || d === values.case),
);
if (cases.length === 0) {
  log.error(`no case matches ${values.case ?? "(any)"} under ${casesDir}`);
  process.exit(2);
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=eval@arkwarden", "-c", "user.name=eval", ...args], {
    cwd,
    encoding: "utf-8",
  }).trim();

/** A repo whose HEAD is the case's head and whose HEAD~1 is its base. */
function caseRepo(slug: string): { cwd: string; baseSha: string; headSha: string } {
  const cwd = mkdtempSync(join(tmpdir(), `iw-review-eval-${slug}-`));
  git(cwd, "init", "-q", "-b", "main");
  cpSync(join(casesDir, slug, "base"), cwd, { recursive: true });
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "base");
  const baseSha = git(cwd, "rev-parse", "HEAD");
  for (const f of readdirSync(cwd))
    if (f !== ".git") rmSync(join(cwd, f), { recursive: true, force: true });
  cpSync(join(casesDir, slug, "head"), cwd, { recursive: true });
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "head", "--allow-empty");
  return { cwd, baseSha, headSha: git(cwd, "rev-parse", "HEAD") };
}

const results: Record<string, unknown>[] = [];
let failed = false;
let tp = 0;
let reported = 0;
let found = 0;
let expected = 0;
for (const slug of cases) {
  const labels = JSON.parse(
    readFileSync(join(casesDir, slug, "labels.json"), "utf-8"),
  ) as ReviewLabels;
  const { cwd, baseSha, headSha } = caseRepo(slug);
  const work = mkdtempSync(join(tmpdir(), "iw-review-eval-tmp-"));
  const ctx = {
    payload: { cwd, toolsEnabled: parseToolSelection(values.tools) },
    toolState: {},
    tmpdir: work,
  } as unknown as LocalToolContext;
  try {
    const started = Date.now();
    // the base and head are scanned together
    await captureGateScan(ctx, undefined, { baseSha, headSha });
    const delta = scanSessionOf(ctx.toolState).gateDelta;
    const totalMs = Date.now() - started;
    if (!delta) throw new Error("no delta computed");
    const introduced = delta.introduced.map((f) => ({
      resource: f.address,
      rule: f.concern.rule_id,
      file: f.concern.location.file,
    }));
    const score = scoreDelta(labels, introduced);
    const labelled = labels.introduced_resources.length + (labels.introduced_files?.length ?? 0);
    tp += introduced.length - score.falsePositives.length;
    reported += introduced.length;
    found += labelled - score.missed.length;
    expected += labelled;
    results.push({
      case: slug,
      introduced: introduced.length,
      resolved: delta.resolved.length,
      unchanged: delta.unchanged.length,
      possiblyPreexisting: delta.introduced.filter((f) => f.possiblyPreexisting).length,
      precision: score.precision,
      recall: score.recall,
      falsePositives: score.falsePositives,
      missed: score.missed,
      scanMs: totalMs,
    });
    log.info(
      `» ${slug}: introduced ${introduced.length}, resolved ${delta.resolved.length}, unchanged ${delta.unchanged.length} · ` +
        `P=${fmt(score.precision)} R=${fmt(score.recall)} · scans ${totalMs}ms` +
        (score.falsePositives.length
          ? `\n    false positives: ${score.falsePositives.join("; ")}`
          : "") +
        (score.missed.length ? `\n    missed: ${score.missed.join("; ")}` : ""),
    );
  } catch (error) {
    failed = true;
    log.error(`» ${slug}: ${error}`);
    results.push({ case: slug, error: String(error) });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
}

function fmt(n: number | null): string {
  return n === null ? "n/a" : `${(n * 100).toFixed(0)}%`;
}

const overall = {
  precision: reported === 0 ? null : tp / reported,
  recall: expected === 0 ? null : found / expected,
};
const outDir = join(repoRoot, "test", "eval", "results");
mkdirSync(outDir, { recursive: true });
const outPath = join(outDir, "review-delta.json");
writeFileSync(
  outPath,
  `${JSON.stringify({ tools: values.tools, overall, cases: results }, null, 2)}\n`,
);
log.info(
  `» overall: precision ${fmt(overall.precision)}, recall ${fmt(overall.recall)} over ${cases.length} case(s)`,
);
log.success(`results written: ${outPath}`);
process.exit(failed ? 1 : 0);
