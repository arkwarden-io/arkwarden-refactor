import { Console } from "node:console";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Concern } from "#app/mcp/terraform/types";

const ESC = String.fromCharCode(27);
const INJECTED = [
  `${ESC}[0Ksection_start:1700000000:fake[collapsed=true]`,
  `x${ESC}[0Ksection_end:1700000000:fake`,
];

const scan = vi.hoisted(() => ({
  concerns: [] as unknown[],
  chatter: "",
  posture: "action-required" as "action-required" | "clean",
}));

vi.mock("#app/mcp/assess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/assess")>();
  const { buildCrosswalkReport } = await import("#app/mcp/crosswalk");
  const { buildVerificationSummary } = await import("#app/mcp/terraform/verification");
  const { log } = await import("#app/utils/log");
  return {
    ...actual,
    runAssessmentPipeline: vi.fn(async (ctx: { payload: { cwd: string } }) => {
      log.info(scan.chatter);
      const concerns = scan.concerns as Concern[];
      return {
        cwd: ctx.payload.cwd,
        concerns,
        outcomes: [],
        selection: { enabled: () => true },
        scorecard: {
          ...actual.buildAssessment(
            concerns,
            buildCrosswalkReport(concerns),
            buildVerificationSummary([], []),
          ),
          posture: scan.posture,
        },
      };
    }),
  };
});

// The gate report talks to GitLab over HTTP; here it only has to be called and to print one line.
const reportGateToGitLab = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("#app/host/gitlab/gateReport", () => ({ reportGateToGitLab }));

const { runAssessCli } = await import("#app/commands/assess");

function concern(file: string, evidence: string): Concern {
  return {
    id: "c1",
    source: "checkov",
    rule_id: "CKV_AWS_20",
    severity: "critical",
    category: "security",
    evidence,
    location: { file, line: 3 },
    remediation_hint: null,
  };
}

const realStdout = process.stdout.write;
const realStderr = process.stderr.write;
const realConsole = globalThis.console;

describe("arkwarden assess --report-to gitlab — nothing from the scanned tree can fake a log section", () => {
  let dir: string;
  const out: string[] = [];
  const err: string[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "assess-reportto-"));
    out.length = 0;
    err.length = 0;
    process.stdout.write = ((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => {
      err.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    // the vitest console does not reach process.stdout; the real one does
    vi.stubGlobal("console", new Console(process.stdout, process.stderr));
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit(${code})`);
    });
    scan.concerns = [
      concern(
        `modules/${INJECTED[0]}.tf`,
        `open to the world\n${INJECTED[1]}\nand ok ${INJECTED[0]} then`,
      ),
    ];
    scan.posture = "action-required";
    scan.chatter = `scanner says\n${INJECTED[0]}\nmid ${INJECTED[1]}`;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    process.stdout.write = realStdout;
    process.stderr.write = realStderr;
    globalThis.console = realConsole;
    rmSync(dir, { recursive: true, force: true });
  });

  it("removes a section marker's lead-in from finding evidence, scanner chatter and paths", async () => {
    await expect(
      runAssessCli({ args: [dir, "--report-to", "gitlab"], prog: "arkwarden-refactor" }),
    ).rejects.toThrow("process.exit(1)");
    const stdout = out.join("");
    const stderr = err.join("");
    expect(stdout).toContain("CKV_AWS_20");
    expect(stderr).toContain("scanner says");
    expect(stdout).not.toContain(`${ESC}[0K`);
    expect(stderr).not.toContain(`${ESC}[0K`);
  });

  it("hands the verdict to the GitLab report", async () => {
    await expect(
      runAssessCli({ args: [dir, "--report-to", "gitlab"], prog: "arkwarden-refactor" }),
    ).rejects.toThrow("process.exit(1)");
    expect(reportGateToGitLab).toHaveBeenCalledTimes(1);
    const [report] = reportGateToGitLab.mock.calls[0] as unknown as [
      { verdict: string; posture: string },
    ];
    expect(report).toMatchObject({ verdict: "fail", posture: "action-required" });
  });

  it("posts a summary with portable callouts and no GitHub-only fix command", async () => {
    await expect(
      runAssessCli({ args: [dir, "--report-to", "gitlab"], prog: "arkwarden-refactor" }),
    ).rejects.toThrow("process.exit(1)");
    const [report] = reportGateToGitLab.mock.calls[0] as unknown as [{ markdown: string }];
    expect(report.markdown).toContain("> **Caution**");
    expect(report.markdown).not.toContain("[!");
    expect(report.markdown).not.toContain("@arkwarden fix");
  });

  it("fails a passing gate whose report could not be posted, and names GitLab", async () => {
    scan.concerns = [];
    scan.posture = "clean";
    reportGateToGitLab.mockRejectedValueOnce(new Error("ARKWARDEN_GITLAB_TOKEN is not set"));
    await expect(
      runAssessCli({ args: [dir, "--report-to", "gitlab"], prog: "arkwarden-refactor" }),
    ).rejects.toThrow("process.exit(2)");
    expect(err.join("")).toContain("could not report to GitLab: ARKWARDEN_GITLAB_TOKEN is not set");
  });
});
