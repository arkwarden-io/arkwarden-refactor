/**
 * `arkwarden-refactor assess [dir]` — the read-only scorecard as a CI gate, without
 * the Action.
 *
 * The Assess pipeline already existed in two places: the `Assess` agent mode and
 * the `terraform_assess` MCP tool. Both need a host — a GitHub Actions runner or
 * an MCP client — so a plain "score this directory and fail the build if it is
 * bad" had no entry point, even though the pipeline itself is deterministic,
 * free of GitHub context. Only static scanners run unless `--trust-tree` says the directory is the
 * operator's own code (see `applyLocalTreeTrust`).
 *
 * This is a thin wrapper: the same `runAssessmentPipeline`, with the same local
 * scan settings (`localScanPayload`) the stdio MCP server uses, so a local gate
 * reports the IDENTICAL posture as CI from the identical toolchain. No model, no GitHub,
 * and no writes unless `--write-baseline` asks for the one file it writes.
 *
 * **Exit codes are the product.** `posture` is a three-value word the pipeline
 * already computes, and the code says the assess module itself expects it to be
 * branchable, so the mapping is deliberately literal:
 *
 *   0 — `clean`      no open concerns at/above the threshold
 *   0 — `advisory`   only medium/low/info (unless `--fail-on advisory`)
 *   1 — `action-required` ≥1 critical/high
 *   2 — the run could not produce a verdict (bad flags, unreadable dir, or an
 *       enabled scanner that did not run, unless `--allow-missing-scanners`)
 *
 * Exit 2 is separated from exit 1 on purpose: "the gate failed you" and "the
 * gate could not run" must never be the same signal to a pipeline, or a broken
 * invocation reads as a clean tree.
 */
import { existsSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { errorMessage } from "@arkwarden/core/errors";
import arg from "arg";
import { BASELINE_FILE, PRODUCT_NAME, PRODUCT_SLUG } from "#app/brand";
import {
  azureDevOpsProjectVisibility,
  type GateVerdict,
  reportGateToAzureDevOps,
} from "#app/host/azureDevOps/gateReport";
import { AzureDevOpsLog } from "#app/host/azureDevOps/log";
import { guardStdio, type StdioGuard } from "#app/host/azureDevOps/stdio";
import { detectHost } from "#app/host/detect";
import type { Env } from "#app/host/env";
import { resolveRepositoryVisibility } from "#app/host/github/visibility";
import { gitlabProjectVisibility, reportGateToGitLab } from "#app/host/gitlab/gateReport";
import { guardGitLabStdio } from "#app/host/gitlab/stdio";
import type { GitHostKind } from "#app/host/types";
import {
  countsOnlyNote,
  FINDING_DETAILS,
  type FindingDetails,
  type RepositoryVisibility,
  showsFindingDetails,
} from "#app/host/visibility";
import {
  type AssessSeverityBand,
  renderAssessmentMarkdown,
  runAssessmentPipeline,
} from "#app/mcp/assess";
import { warnUnexpandableOrgSources } from "#app/mcp/modules";
import { writeBaseline } from "#app/mcp/terraform/baseline";
import { buildLocalScanContext } from "#app/mcp/terraform/scanContext";
import { configureTerraformSandbox } from "#app/mcp/terraform/tfSandbox";
import { applyLocalTreeTrust } from "#app/mcp/terraform/treeTrust";
import { type ScannerOutcome, SEVERITIES, type Severity } from "#app/mcp/terraform/types";
import { type ResolvedToolSelection, scannerToolId } from "#app/utils/config/toolSelection";
import { setLogSink } from "#app/utils/log";
import { liveEnv } from "#app/utils/processEnv";

/**
 * The visibility of the project a CI job runs for, `undefined` when it is unknown (which counts
 * as public). GitHub Actions states it in the event payload; GitLab CI and Azure Pipelines are
 * read by their own readers; Bitbucket Pipelines states none. Never throws.
 */
async function pipelineVisibility(
  host: GitHostKind,
  env: Env,
): Promise<RepositoryVisibility | undefined> {
  switch (host) {
    case "github":
      return resolveRepositoryVisibility({
        eventPath: env.GITHUB_EVENT_PATH,
        repository: undefined,
      });
    case "gitlab":
      return gitlabProjectVisibility(env);
    case "azure-devops":
      return azureDevOpsProjectVisibility(env);
    case "bitbucket":
      return undefined;
  }
}

/** the posture at (or above) which the command exits non-zero. */
const FAIL_ON = ["action-required", "advisory", "never"] as const;
type FailOnFlag = (typeof FAIL_ON)[number];

const OUTPUT_FORMATS = ["markdown", "json"] as const;
type OutputFormat = (typeof OUTPUT_FORMATS)[number];

/** Hosts `--report-to` can post the verdict to. GitHub has the Action for this. */
const REPORT_TARGETS = ["azure-devops", "gitlab"] as const;
type ReportTarget = (typeof REPORT_TARGETS)[number];
const REPORT_NAMES: Readonly<Record<ReportTarget, string>> = {
  "azure-devops": "Azure DevOps",
  gitlab: "GitLab",
};
function isReportTarget(value: string): value is ReportTarget {
  return (REPORT_TARGETS as readonly string[]).includes(value);
}

/** Exit codes. `USAGE` is deliberately distinct from `GATE_FAILED`. */
export const ASSESS_EXIT = { OK: 0, GATE_FAILED: 1, USAGE: 2 } as const;

function isSeverity(value: string): value is Severity {
  return (SEVERITIES as readonly string[]).includes(value);
}
function isFailOn(value: string): value is FailOnFlag {
  return (FAIL_ON as readonly string[]).includes(value);
}
function isFormat(value: string): value is OutputFormat {
  return (OUTPUT_FORMATS as readonly string[]).includes(value);
}
function isFindingDetails(value: string): value is FindingDetails {
  return (FINDING_DETAILS as readonly string[]).includes(value);
}

/**
 * The scanners this run meant to use but could not (not installed, output it
 * could not parse): they found nothing only because they never looked. One the
 * selection turned off is the operator's chosen toolchain, not a gap.
 *
 * Exported so the "could not run" exit is testable without a scan.
 */
export function missingScanners(
  outcomes: readonly ScannerOutcome[],
  selection: Pick<ResolvedToolSelection, "enabled">,
): ScannerOutcome[] {
  return outcomes.filter((o) => {
    if (o.ran) return false;
    const id = scannerToolId(o.source);
    return id === null || selection.enabled(id);
  });
}

/** `tflint (tflint not installed), trivy (did not run)` */
function describeMissing(missing: readonly ScannerOutcome[]): string {
  return missing.map((o) => `${o.source} (${o.skipped_reason ?? "did not run"})`).join(", ");
}

/**
 * Does this posture trip the gate?
 *
 * Pure and exported so the exit-code contract is testable without running a
 * scan — the mapping IS the feature, and a wrong one silently un-gates a
 * pipeline that believes it is protected.
 */
export function gateFails(posture: AssessSeverityBand, failOn: FailOnFlag): boolean {
  if (failOn === "never") return false;
  if (failOn === "advisory") return posture !== "clean";
  return posture === "action-required";
}

/**
 * The verdict `--report-to` posts, in step with the exit code: 1 is `fail`, 2 (an enabled scanner
 * did not run) is `inconclusive`, 0 is `pass`.
 */
export function gateVerdict(
  failed: boolean,
  missingScannerCount: number,
  allowMissingScanners: boolean,
): GateVerdict {
  if (failed) return "fail";
  return missingScannerCount > 0 && !allowMissingScanners ? "inconclusive" : "pass";
}

interface AssessCliParams {
  args: string[];
  prog: string;
  showHelp?: boolean;
}

function printAssessUsage(params: { stream: typeof console.log; prog: string }): void {
  const { stream, prog } = params;
  stream(`usage: ${prog} assess [dir] [options]\n`);
  stream(`read-only ${PRODUCT_NAME} scorecard for a directory: runs the deterministic`);
  stream("check tools, maps findings to compliance controls, prints the posture, and");
  stream("exits on it — a CI gate with no GitHub Action and no model. By default only static");
  stream("scanners run; --trust-tree adds terraform init/validate, which download providers.");
  stream("");
  stream("exit codes:");
  stream("  0  clean, or advisory (see --fail-on)");
  stream("  1  the gate failed (default: posture is action-required)");
  stream("  2  the assessment could not run (bad flags, unreadable directory, or an enabled");
  stream("     scanner that did not run: pass --allow-missing-scanners to accept that)");
  stream("");
  stream("options:");
  stream("  --cwd <dir>                   workspace to assess (default: [dir] or current dir)");
  stream(`  --severity-threshold <sev>    minimum severity (${SEVERITIES.join("|")}, default low)`);
  stream("  --fail-on <posture>           action-required (default) | advisory | never");
  stream("  --format <fmt>                markdown (default) | json");
  stream("  --iac-languages <list>        assess scope: auto (default) | terraform | comma list");
  stream("  --module-catalogue <list>     approved modules to prefer (comma/newline-sep)");
  stream("  --tools-enabled <list>        scanner selection (same syntax as the action input)");
  stream("  --tools-network <policy>      per-scanner egress policy (same syntax as the input)");
  stream(`  --write-baseline              write ${BASELINE_FILE} from this assessment and exit 0`);
  stream(
    "                                (keeps a ledger of findings resolved since the last write)",
  );
  stream(
    "  --trust-tree                  the directory is your own code: run terraform init/validate",
  );
  stream(
    "                                (loads the providers it names) and use its scanner config.",
  );
  stream("                                Without it only static scanners run and exit 2 applies");
  stream(
    "  --report-to azure-devops      in Azure Pipelines: set the findings_gate output, attach the",
  );
  stream("                                report to the run, and on a pull request post the");
  stream("                                arkwarden/findings-gate status and a summary thread");
  stream("                                (needs SYSTEM_ACCESSTOKEN mapped on the step)");
  stream(
    "  --report-to gitlab            in GitLab CI: write the findings_gate output (arkwarden.env) and",
  );
  stream(
    "                                the report, and on a merge request pipeline post a summary",
  );
  stream(
    "                                thread (needs ARKWARDEN_GITLAB_TOKEN, a masked CI/CD variable)",
  );
  stream(
    "  --details <level>             auto (default) | counts | full. In a CI job (GitHub Actions,",
  );
  stream(
    "                                GitLab CI, Azure Pipelines or Bitbucket Pipelines), with or without",
  );
  stream(
    "                                --report-to, auto counts findings without naming them in the log,",
  );
  stream(
    "                                the report and the thread on a public project or one whose",
  );
  stream(
    "                                visibility is unknown (Bitbucket states none); counts always",
  );
  stream(
    "                                counts them, full always names them. Elsewhere assess prints to",
  );
  stream("                                the terminal that runs it, and auto names every finding");
  stream("  --allow-missing-scanners      do not exit 2 when an enabled scanner did not run");
  stream("                                (the gap is still named on stderr)");
  stream("  -q, --quiet                   print only the posture line");
  stream("  -h, --help                    show help");
  stream("");
  stream("examples:");
  stream(`  ${prog} assess                       # gate the current directory`);
  stream(`  ${prog} assess ./infra --fail-on advisory`);
  stream(`  ${prog} assess --format json | jq .posture`);
  stream(
    `  ${prog} assess ./infra --write-baseline   # accept today's findings, gate only new ones`,
  );
}

function parseAssessArgs(args: string[]) {
  return arg(
    {
      "--help": Boolean,
      "--cwd": String,
      "--severity-threshold": String,
      "--fail-on": String,
      "--format": String,
      "--iac-languages": String,
      "--module-catalogue": String,
      "--tools-enabled": String,
      "--tools-network": String,
      "--quiet": Boolean,
      "--write-baseline": Boolean,
      "--allow-missing-scanners": Boolean,
      "--trust-tree": Boolean,
      "--report-to": String,
      "--details": String,
      "-h": "--help",
      "-q": "--quiet",
    },
    { argv: args },
  );
}

/** one-line human verdict, so `--quiet` still says something actionable. */
function postureLine(posture: AssessSeverityBand, total: number): string {
  const noun = total === 1 ? "concern" : "concerns";
  return `${PRODUCT_SLUG}: ${posture} — ${total} open ${noun}`;
}

export async function runAssessCli(params: AssessCliParams): Promise<void> {
  const guard: { current?: StdioGuard } = {};
  // No `finally`: an error thrown out of the run is printed by the caller, and its text can come
  // from the tree too, so the guard stays on until the process exits (it flushes then).
  await runAssess(params, guard);
  guard.current?.restore();
}

async function runAssess(params: AssessCliParams, guard: { current?: StdioGuard }): Promise<void> {
  if (params.showHelp) {
    printAssessUsage({ stream: console.log, prog: params.prog });
    return;
  }

  let parsed: ReturnType<typeof parseAssessArgs>;
  try {
    parsed = parseAssessArgs(params.args);
  } catch (error) {
    console.error(`${errorMessage(error)}\n`);
    printAssessUsage({ stream: console.error, prog: params.prog });
    process.exit(ASSESS_EXIT.USAGE);
  }

  if (parsed["--help"]) {
    printAssessUsage({ stream: console.log, prog: params.prog });
    return;
  }

  // `assess ./infra` and `assess --cwd ./infra` are the same thing; the
  // positional wins nothing over the flag, so disagreeing is a usage error
  // rather than a silent pick.
  const positional = parsed._[0];
  if (parsed._.length > 1) {
    console.error(`unexpected positional arguments for assess: ${parsed._.join(" ")}\n`);
    printAssessUsage({ stream: console.error, prog: params.prog });
    process.exit(ASSESS_EXIT.USAGE);
  }
  const rawCwd = parsed["--cwd"] ?? positional;
  if (parsed["--cwd"] && positional && parsed["--cwd"] !== positional) {
    console.error(
      `assess: --cwd (${parsed["--cwd"]}) and the positional directory (${positional}) disagree — pass one`,
    );
    process.exit(ASSESS_EXIT.USAGE);
  }

  let cwd = process.cwd();
  if (rawCwd) cwd = isAbsolute(rawCwd) ? rawCwd : resolve(process.cwd(), rawCwd);
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
    console.error(`assess: not a directory: ${cwd}`);
    process.exit(ASSESS_EXIT.USAGE);
  }

  const severityRaw = parsed["--severity-threshold"];
  if (severityRaw !== undefined && !isSeverity(severityRaw)) {
    console.error(
      `invalid --severity-threshold: ${severityRaw} (expected ${SEVERITIES.join("|")})`,
    );
    process.exit(ASSESS_EXIT.USAGE);
  }
  const failOnRaw = parsed["--fail-on"] ?? "action-required";
  if (!isFailOn(failOnRaw)) {
    console.error(`invalid --fail-on: ${failOnRaw} (expected ${FAIL_ON.join("|")})`);
    process.exit(ASSESS_EXIT.USAGE);
  }
  const formatRaw = parsed["--format"] ?? "markdown";
  if (!isFormat(formatRaw)) {
    console.error(`invalid --format: ${formatRaw} (expected ${OUTPUT_FORMATS.join("|")})`);
    process.exit(ASSESS_EXIT.USAGE);
  }

  const reportTo = parsed["--report-to"];
  if (reportTo !== undefined) {
    if (!isReportTarget(reportTo)) {
      console.error(`invalid --report-to: ${reportTo} (expected ${REPORT_TARGETS.join("|")})`);
      process.exit(ASSESS_EXIT.USAGE);
    }
    // The pipeline reads logging commands from stdout, which would break a JSON report there;
    // and a baseline write is not a verdict.
    if (formatRaw === "json" || parsed["--write-baseline"]) {
      console.error(
        "assess: --report-to cannot be combined with --format json or --write-baseline",
      );
      process.exit(ASSESS_EXIT.USAGE);
    }
  }

  const detailsRaw = parsed["--details"];
  if (detailsRaw !== undefined) {
    if (!isFindingDetails(detailsRaw)) {
      console.error(`invalid --details: ${detailsRaw} (expected ${FINDING_DETAILS.join("|")})`);
      process.exit(ASSESS_EXIT.USAGE);
    }
  }

  // Azure Pipelines acts on a `##vso[` or `##[` anywhere in a line of the step's output, and a pull
  // request controls much of what this command prints (finding paths and evidence, scanner output,
  // error text). So on that agent every write to stdout and stderr is neutralised, and only the
  // logging commands built below are let through. GitLab's runner acts on one control sequence
  // (a collapsible-section marker), which the same guard removes.
  const reportHost = reportTo ?? detectHost(liveEnv());
  if (reportHost === "gitlab") guard.current = guardGitLabStdio();
  else if (reportTo !== undefined || reportHost === "azure-devops") guard.current = guardStdio();
  const trusted = guard.current;

  // A baseline write is a full snapshot: every earlier key this scan does not
  // see moves into the resolved ledger. So the scan behind it must be able to
  // see everything the earlier one did — a narrowed one would record findings it
  // never looked for as FIXED, and later name them "reintroduced". The keys are
  // hashes that do not carry severity or language, so an unexamined key cannot
  // be told apart and carried forward; the narrowing is refused instead.
  const writingBaseline = parsed["--write-baseline"] === true;
  if (writingBaseline && severityRaw !== undefined && severityRaw !== "info") {
    console.error(
      `assess: --write-baseline records every finding, so it cannot be combined with --severity-threshold ${severityRaw}`,
    );
    process.exit(ASSESS_EXIT.USAGE);
  }
  // the same reading `resolveLanguageScope` gives the flag: empty or `auto` is
  // every detected language, anything else is a narrower list
  const languageTokens = (parsed["--iac-languages"] ?? "")
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (writingBaseline && languageTokens.length > 0 && !languageTokens.includes("auto")) {
    console.error(
      `assess: --write-baseline records every finding, so it cannot be combined with --iac-languages ${parsed["--iac-languages"]}`,
    );
    process.exit(ASSESS_EXIT.USAGE);
  }

  // stdout carries the report (a caller may pipe it to jq or a job summary), so
  // scanner chatter goes to stderr — the same split the stdio MCP server makes.
  setLogSink("stderr");
  applyLocalTreeTrust({ trustTree: parsed["--trust-tree"] === true, surface: "arkwarden assess" });

  // `assess` is offline by construction, so it has no client to enumerate an
  // org with. Say so, rather than dropping the entry and leaving the operator
  // with an empty catalogue and no reason for it.
  warnUnexpandableOrgSources(parsed["--module-catalogue"], "arkwarden assess");

  // A pipeline's log, its summary and its pull request can be read by anyone on a public
  // project, with or without --report-to: there, and where the visibility is unknown, every one of
  // them counts findings without naming them unless `--details full` asks for them. That holds on
  // every CI host `detectHost` knows; a terminal that is none of them is the user's own, and
  // `auto` names everything there. Learned before the scan, whose own log lines (a suppression
  // the change adds) count too. The exit code and the outputs do not change with it.
  const details = detailsRaw ?? "auto";
  const named =
    reportHost === undefined
      ? details !== "counts"
      : showsFindingDetails(await pipelineVisibility(reportHost, liveEnv()), details);
  const countsOnly = named ? undefined : { note: countsOnlyNote("flag") };

  const ctx = {
    ...buildLocalScanContext({
      cwd,
      iacLanguages: parsed["--iac-languages"],
      toolsEnabled: parsed["--tools-enabled"],
      toolsNetwork: parsed["--tools-network"],
    }),
    countsOnly: countsOnly !== undefined,
  };
  // the same sandbox rules as the action: `--tools-network terraform=open` takes effect here too
  configureTerraformSandbox(ctx.payload.toolsNetwork);

  // a baseline write takes the lowest threshold, for the reason given above
  const threshold: Severity = severityRaw ?? (writingBaseline ? "info" : "low");
  const result = await runAssessmentPipeline(ctx, threshold);
  const { scorecard } = result;

  if (writingBaseline) {
    const missing = missingScanners(result.outcomes, result.selection);
    if (missing.length > 0) {
      console.error(
        `assess: not writing ${BASELINE_FILE} — ${describeMissing(missing)} ` +
          "did not run, and the baseline would record its findings as resolved",
      );
      process.exit(ASSESS_EXIT.USAGE);
    }
    // Accepting the current findings is the point of the command, so the gate
    // does not apply to it. A failed write is a run that did not do what it was
    // asked, and exits USAGE like any other invocation that could not complete.
    try {
      const written = writeBaseline(
        result.cwd,
        result.concerns,
        new Date().toISOString().slice(0, 10),
      );
      console.log(
        `${PRODUCT_SLUG}: wrote ${BASELINE_FILE} — ${written.keys.length} accepted, ` +
          `${written.resolved?.length ?? 0} in the resolved ledger`,
      );
    } catch (error) {
      console.error(`assess: could not write ${BASELINE_FILE}: ${errorMessage(error)}`);
      process.exit(ASSESS_EXIT.USAGE);
    }
    return;
  }

  if (formatRaw === "json") {
    // the scorecard verbatim — same shape `terraform_assess` returns, so a gate
    // written against one works against the other.
    console.log(JSON.stringify(scorecard, null, 2));
  } else if (parsed["--quiet"]) {
    console.log(postureLine(scorecard.posture, scorecard.total));
  } else {
    console.log(renderAssessmentMarkdown(scorecard, { delta: result.delta, countsOnly }));
  }

  const failed = gateFails(scorecard.posture, failOnRaw);
  if (reportTo !== undefined) {
    const verdict = gateVerdict(
      failed,
      missingScanners(result.outcomes, result.selection).length,
      parsed["--allow-missing-scanners"] === true,
    );
    const gate = {
      verdict,
      posture: scorecard.posture,
      concerns: scorecard.total,
      line: postureLine(scorecard.posture, scorecard.total),
      markdown: renderAssessmentMarkdown(scorecard, {
        delta: result.delta,
        host: reportTo,
        countsOnly,
      }),
    };
    try {
      if (reportTo === "gitlab") {
        await reportGateToGitLab(gate, { env: liveEnv() });
      } else {
        await reportGateToAzureDevOps(gate, {
          env: liveEnv(),
          log: new AzureDevOpsLog(trusted ? (line) => trusted.trusted(line) : undefined),
        });
      }
    } catch (error) {
      // A passing gate whose result never reached the pull request has not passed. A failed
      // gate still exits 1: that is the stronger signal.
      console.error(
        `assess: could not report to ${REPORT_NAMES[reportTo]}: ${errorMessage(error)}`,
      );
      if (!failed) process.exit(ASSESS_EXIT.USAGE);
    }
  }

  if (failed) {
    // the reason goes to stderr so `--format json`'s stdout stays parseable
    console.error(
      `\n${postureLine(scorecard.posture, scorecard.total)} — failing the gate (--fail-on ${failOnRaw})`,
    );
    process.exit(ASSESS_EXIT.GATE_FAILED);
  }

  // A gate that passes because a scanner never looked has not passed. This comes
  // after the findings gate, so a real failure still exits 1, and it is printed
  // to stderr whatever `--quiet` and `--format` say.
  const missing = missingScanners(result.outcomes, result.selection);
  if (missing.length > 0) {
    if (parsed["--allow-missing-scanners"]) {
      console.error(
        `assess: warning — ${describeMissing(missing)} did not run; the result does not cover what it would have checked`,
      );
      return;
    }
    console.error(
      `assess: ${describeMissing(missing)} did not run, so a clean result cannot be trusted — ` +
        "install it, or pass --allow-missing-scanners to accept the gap",
    );
    process.exit(ASSESS_EXIT.USAGE);
  }
}
