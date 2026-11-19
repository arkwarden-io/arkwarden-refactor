/**
 * Renders a Stryker `mutation.json` report as the mutation workflow's job
 * summary: the overall score against the break threshold, then one row per
 * mutated module, weakest first.
 *
 * GitHub refuses a step summary over 1 MiB, and refuses it whole — the step
 * errors and nothing is shown. So the output is capped by BYTES, not rows: the
 * header always fits, module rows are added until the next one would cross the
 * cap, and a final line says how many were left out. The full per-mutant detail
 * stays in the HTML report artifact, never in the summary.
 *
 * Usage: node scripts/mutation-summary.ts [report.json] >> "$GITHUB_STEP_SUMMARY"
 */

import { existsSync, readFileSync } from "node:fs";

/** the subset of Stryker's mutation-testing-report-schema this reads. */
export interface MutationReport {
  files?: Record<string, { mutants?: { status?: string }[] }>;
  thresholds?: { break?: number | null };
}

interface Tally {
  killed: number;
  timeout: number;
  survived: number;
  noCoverage: number;
}

/** well under GitHub's 1 MiB per-step limit, leaving room for anything else the step writes. */
export const DEFAULT_MAX_BYTES = 64 * 1024;

function tally(mutants: { status?: string }[]): Tally {
  const t: Tally = { killed: 0, timeout: 0, survived: 0, noCoverage: 0 };
  for (const m of mutants) {
    if (m.status === "Killed") t.killed++;
    else if (m.status === "Timeout") t.timeout++;
    else if (m.status === "Survived") t.survived++;
    else if (m.status === "NoCoverage") t.noCoverage++;
  }
  return t;
}

/** Stryker's own definition: detected / (detected + undetected); errors and ignored mutants are excluded. */
function score(t: Tally): number | undefined {
  const detected = t.killed + t.timeout;
  const valid = detected + t.survived + t.noCoverage;
  return valid ? (100 * detected) / valid : undefined;
}

function pct(n: number | undefined): string {
  return n === undefined ? "n/a" : `${n.toFixed(2)}%`;
}

export function renderSummary(report: MutationReport, maxBytes = DEFAULT_MAX_BYTES): string {
  const files = Object.entries(report.files ?? {}).map(([name, f]) => {
    const t = tally(f.mutants ?? []);
    return { name, t, score: score(t) };
  });
  const total = tally(Object.values(report.files ?? {}).flatMap((f) => f.mutants ?? []));
  const floor = report.thresholds?.break;

  const head = [
    `## Mutation score: ${pct(score(total))}`,
    "",
    `- killed: ${total.killed} · timeout: ${total.timeout} · survived: ${total.survived} · no coverage: ${total.noCoverage}`,
    ...(typeof floor === "number" ? [`- break threshold: ${floor}%`] : []),
    "",
    "| module | score | survived | no coverage |",
    "| --- | ---: | ---: | ---: |",
  ].join("\n");

  // weakest first, so whatever the cap drops is the least interesting part
  files.sort((a, b) => (a.score ?? 101) - (b.score ?? 101) || a.name.localeCompare(b.name));

  let out = `${head}\n`;
  let shown = 0;
  for (const f of files) {
    const row = `| \`${f.name}\` | ${pct(f.score)} | ${f.t.survived} | ${f.t.noCoverage} |\n`;
    const omitted = `\n_${files.length - shown - 1} more module(s) omitted to stay under the summary size limit._\n`;
    if (Buffer.byteLength(out + row + omitted) > maxBytes) break;
    out += row;
    shown++;
  }
  if (shown < files.length) {
    out += `\n_${files.length - shown} more module(s) omitted to stay under the summary size limit._\n`;
  }
  return out;
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const path = process.argv[2] ?? "reports/mutation/mutation.json";
  if (!existsSync(path)) {
    process.stdout.write("No mutation report produced (run failed before reporting).\n");
  } else {
    process.stdout.write(renderSummary(JSON.parse(readFileSync(path, "utf-8")) as MutationReport));
  }
}
