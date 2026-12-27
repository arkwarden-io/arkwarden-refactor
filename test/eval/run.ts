/**
 * CLI for the detection-quality eval (migration plan Phase 2). Runs the full
 * deterministic scanner toolchain over a known-defect target and diffs the
 * findings against a committed baseline, so "did this change add or lose
 * findings?" is one command instead of a judgment call.
 *
 *   pnpm eval:scan                                  # fixtures/terraform-bad vs its baseline
 *   pnpm eval:scan -- --target path/to/dir          # any dir (e.g. a PR worktree)
 *   pnpm eval:scan -- --pr owner/repo#123           # fetch a real PR's head and scan it
 *   pnpm eval:scan -- --write-baseline              # capture/refresh the baseline
 *
 * Exit codes: 0 = no drift, 1 = a detection was lost (or this script crashed: node exits 1
 * too, so CI must fail on it), 2 = configuration error (bad target, no baseline), 3 = only
 * new findings, which a new rule or scanner release brings. Reports are written to
 * test/eval/results/<target>.json (gitignored); baselines live in
 * test/eval/baselines/ and are committed — they ARE the ground truth.
 *
 * Scanner availability is part of the contract: findings are only judged for
 * scanners that ran in BOTH the baseline capture and this run. Capture
 * baselines on a host with the full toolchain (terraform, tflint, trivy,
 * checkov) for full coverage; a partial host still evaluates the scanners it
 * has and reports the rest as uncovered/skipped.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
// binds the sandbox host: without one the first sandboxed scanner throws on a CI runner
import "#app/mcp/sandboxHost";
import { log } from "#app/utils/cli";
import { formatRate, type GroundTruth, scoreAccuracy } from "./accuracy.ts";
import {
  captureFindings,
  diffFindings,
  type EvalBaseline,
  type EvalFinding,
  evalExitCode,
} from "./harness.ts";
import { fetchPrHead, parsePrRef } from "./prFetch.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const { values } = parseArgs({
  // pnpm 11 forwards the `--` in `pnpm eval:scan -- --target x` to node, and
  // parseArgs reads it as end-of-options, rejecting every flag after it as a
  // positional. Drop it so the documented form (and CI's) actually parses.
  args: process.argv.slice(2).filter((arg, i) => !(i === 0 && arg === "--")),
  options: {
    target: { type: "string", default: "fixtures/terraform-bad" },
    pr: { type: "string" },
    baseline: { type: "string" },
    "write-baseline": { type: "boolean", default: false },
    out: { type: "string", default: "test/eval/results" },
  },
});

// --pr takes precedence over --target: fetch the PR head into a worktree and
// scan that. The baseline/report name keys on repo + PR number.
let targetRel: string;
let targetAbs: string;
if (values.pr) {
  const ref = parsePrRef(values.pr);
  if (!ref) {
    log.error(`invalid --pr "${values.pr}" — expected owner/repo#123`);
    process.exit(2);
  }
  const evalTempDir = join(repoRoot, ".temp", "eval");
  mkdirSync(evalTempDir, { recursive: true });
  log.info(`» fetching ${ref.owner}/${ref.repo}#${ref.number} head ...`);
  targetAbs = fetchPrHead(ref, evalTempDir);
  targetRel = `${ref.repo}-pr${ref.number}`;
} else {
  targetRel = values.target.replace(/\\/g, "/").replace(/\/+$/, "");
  targetAbs = resolve(repoRoot, targetRel);
}
const baselinePath = values.baseline
  ? resolve(repoRoot, values.baseline)
  : join(repoRoot, "test", "eval", "baselines", `${basename(targetRel)}.json`);

if (!existsSync(targetAbs)) {
  log.error(`target does not exist: ${targetAbs}`);
  process.exit(2);
}

log.info(`» scanning ${targetRel} ...`);
const capture = await captureFindings(targetAbs);
log.info(
  `» ${capture.findings.length} finding(s) from [${capture.ran.join(", ")}] in ${capture.runtimeMs}ms`,
);
for (const s of capture.skipped) {
  log.info(`» scanner skipped: ${s.source} — ${s.reason}`);
}

// ---- accuracy vs DECLARED ground truth (optional, per target) --------------
// A baseline diff measures drift from what the scanners said; `expected.json`
// states what is actually wrong, which is the only thing precision/recall can
// be computed against. Absent for a target => nothing printed, no failure.
const truthPath = join(targetAbs, "expected.json");
let lost = 0;
if (existsSync(truthPath)) {
  const truth = JSON.parse(readFileSync(truthPath, "utf-8")) as GroundTruth;
  const accuracy = scoreAccuracy(truth, capture);
  lost =
    accuracy.outcomes.filter((x) => x.status === "missed").length +
    accuracy.dedup_violations.length;
  const accuracyPath = join(repoRoot, values.out, `${basename(targetRel)}.accuracy.json`);
  mkdirSync(dirname(accuracyPath), { recursive: true });
  writeFileSync(
    accuracyPath,
    `${JSON.stringify(accuracy, null, 2)}
`,
  );

  log.info(
    `» accuracy: recall ${formatRate(accuracy.recall)} (${accuracy.scored.detected}/${accuracy.scored.total}) · ` +
      `precision ${formatRate(accuracy.precision)}`,
  );
  for (const o of accuracy.outcomes.filter((x) => x.status === "missed")) {
    log.error(
      `NOT DETECTED: ${o.defect.class} @ ${o.defect.file}` +
        (o.undergraded ? " (found, but below the declared severity floor)" : ""),
    );
  }
  for (const o of accuracy.dedup_violations) {
    log.error(
      `DEDUP: ${o.defect.class} reported ${o.findings.length}x — the canonical table should collapse it to ${o.defect.max_findings_per_defect}`,
    );
  }
  if (!accuracy.coverage_complete) {
    // The load-bearing caveat: these numbers are NOT publishable from a partial
    // toolchain, and the artefact says so rather than leaving a reader to infer it.
    log.info(
      `» coverage INCOMPLETE — ${accuracy.uncovered.length} declared defect(s) had no covering scanner ` +
        `in [${accuracy.ran.join(", ")}]. These numbers describe this host, not the engine; do not publish them.`,
    );
  }
  log.info(`» accuracy report: ${accuracyPath}`);
}

if (values["write-baseline"]) {
  const baseline: EvalBaseline = {
    target: targetRel,
    scanners: capture.ran,
    findings: capture.findings,
  };
  mkdirSync(dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  log.success(`baseline written: ${baselinePath} (${capture.findings.length} findings)`);
  if (capture.skipped.length > 0) {
    log.info(
      `» NOTE: baseline covers [${capture.ran.join(", ")}] only — re-capture on a host with ` +
        `[${capture.skipped.map((s) => s.source).join(", ")}] installed for full coverage.`,
    );
  }
  process.exit(0);
}

if (!existsSync(baselinePath)) {
  // A target carrying DECLARED ground truth is still fully evaluable without a
  // captured baseline — accuracy (above) needs `expected.json`, not a baseline.
  // Only drift needs one, so a missing baseline ends the run quietly here
  // instead of failing a job that just produced a real accuracy measurement.
  if (existsSync(truthPath)) {
    log.info(
      `» no drift baseline at ${baselinePath} — accuracy reported above; capture one with ` +
        "--write-baseline on a FULL-toolchain host to add drift protection.",
    );
    process.exit(evalExitCode({ lost, unexpected: 0 }));
  }
  log.error(
    `no baseline at ${baselinePath} — run with --write-baseline first to capture ground truth.`,
  );
  process.exit(2);
}

const baseline = JSON.parse(readFileSync(baselinePath, "utf-8")) as EvalBaseline;
const report = diffFindings(baseline, capture);

const reportPath = join(repoRoot, values.out, `${basename(targetRel)}.json`);
mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);

const fmt = (f: EvalFinding): string =>
  `[${f.severity}] ${f.rule_id} @ ${f.file}${f.line === null ? "" : `:${f.line}`}`;

log.info(`» compared scanners: [${report.compared.join(", ")}]`);
if (report.uncovered.length > 0) {
  log.info(
    `» uncovered (ran now, absent from baseline — re-capture to cover): [${report.uncovered.join(", ")}]`,
  );
}
log.info(`» matched ${report.matched.length}/${report.matched.length + report.missing.length}`);
for (const f of report.missing) {
  log.error(`MISSING (detection regression): ${fmt(f)}`);
}
for (const f of report.unexpected) {
  log.info(`» UNEXPECTED (new detection or scanner drift): ${fmt(f)}`);
}
log.info(`» report: ${reportPath}`);

if (report.missing.length > 0 || report.unexpected.length > 0) {
  log.error(
    `drift: ${report.missing.length} missing, ${report.unexpected.length} unexpected — ` +
      `if intentional (e.g. a new rule now fires), refresh with --write-baseline and commit.`,
  );
} else {
  log.success("no drift — detection surface matches the baseline.");
}
process.exit(
  evalExitCode({ lost: lost + report.missing.length, unexpected: report.unexpected.length }),
);
