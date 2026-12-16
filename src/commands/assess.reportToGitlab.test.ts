import { Console } from "node:console";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Concern } from "#app/scan/index";

const ESC = String.fromCharCode(27);
const INJECTED = [
  `${ESC}[0Ksection_start:1700000000:fake[collapsed=true]`,
  `x${ESC}[0Ksection_end:1700000000:fake`,
];

const scan = vi.hoisted(() => ({
  concerns: [] as unknown[],
  chatter: "",
  posture: "action-required" as "action-required" | "clean",
  /** whether the pipeline was told its log counts findings */
  countsOnly: undefined as boolean | undefined,
}));

vi.mock("#app/mcp/assess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/assess")>();
  const { buildCrosswalkReport } = await import("#app/mcp/crosswalk");
  const { buildVerificationSummary } = await import("#app/mcp/terraform/verification");
  const { log } = await import("#app/utils/log");
  return {
    ...actual,
    runAssessmentPipeline: vi.fn(
      async (ctx: { payload: { cwd: string }; countsOnly?: boolean }) => {
        scan.countsOnly = ctx.countsOnly;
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
      },
    ),
  };
});

// The gate report talks to GitLab over HTTP; here it only has to be called and to print one line.
const reportGateToGitLab = vi.hoisted(() => vi.fn(async () => {}));
const visibility = vi.hoisted(() => ({ value: "private" as string | undefined }));
vi.mock("@arkwarden/scan/internal/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@arkwarden/scan/internal/host")>()),
  reportGateToGitLab,
  gitlabProjectVisibility: vi.fn(async () => visibility.value),
}));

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
    visibility.value = "private";
    scan.chatter = `scanner says\n${INJECTED[0]}\nmid ${INJECTED[1]}`;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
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

  describe("what the log, the report and the merge request thread name, by project visibility", () => {
    const run = (...extra: string[]) =>
      expect(
        runAssessCli({
          args: [dir, "--report-to", "gitlab", ...extra],
          prog: "arkwarden-refactor",
        }),
      ).rejects.toThrow("process.exit(1)");
    const reported = () =>
      (
        reportGateToGitLab.mock.calls.at(-1) as unknown as [{ markdown: string; verdict: string }]
      )[0];

    it.each([
      ["public", "public"],
      ["unknown", undefined],
    ])("a %s project gets counts only in the log and the report", async (_, value) => {
      visibility.value = value;
      await run();
      const stdout = out.join("");
      const { markdown, verdict } = reported();
      for (const text of [stdout, markdown]) {
        expect(text).not.toContain("CKV_AWS_20");
        expect(text).not.toContain("modules/");
        expect(text).not.toContain("open to the world");
        expect(text).toContain("1 critical/high concern");
        expect(text).toContain("`--details full`");
      }
      // the verdict and the exit code do not change with it
      expect(verdict).toBe("fail");
    });

    it.each([
      ["public", "public", true],
      ["unknown", undefined, true],
      ["private", "private", false],
    ])(
      "tells the scan whether its log may name findings on a %s project",
      async (_, value, counted) => {
        visibility.value = value;
        await run();
        // decided before the scan runs, so what the scan logs about a suppression the change adds
        // (its rule, file and line) is counted too
        expect(scan.countsOnly).toBe(counted);
      },
    );

    // GitLab's `internal` arrives here as public (`gitlabVisibility`, tested with the reader)
    it("a private project gets the full detail", async () => {
      visibility.value = "private";
      await run();
      expect(out.join("")).toContain("CKV_AWS_20");
      expect(reported().markdown).toContain("CKV_AWS_20");
      expect(reported().markdown).not.toContain("--details full");
    });

    it("--details full lists the findings on a public project", async () => {
      visibility.value = "public";
      await run("--details", "full");
      expect(out.join("")).toContain("CKV_AWS_20");
      expect(reported().markdown).toContain("CKV_AWS_20");
    });

    it("--details counts counts the findings on a private project, and --details auto is the default", async () => {
      visibility.value = "private";
      await run("--details", "counts");
      expect(out.join("")).not.toContain("CKV_AWS_20");
      expect(reported().markdown).not.toContain("CKV_AWS_20");
      expect(reported().markdown).toContain("`--details counts`");
      expect(scan.countsOnly).toBe(true);
      await run("--details", "auto");
      expect(reported().markdown).toContain("CKV_AWS_20");
    });

    it("refuses an unknown level", async () => {
      await expect(
        runAssessCli({
          args: [dir, "--report-to", "gitlab", "--details", "some"],
          prog: "arkwarden-refactor",
        }),
      ).rejects.toThrow("process.exit(2)");
      expect(err.join("")).toContain("invalid --details: some");
    });

    describe("in GitLab CI without --report-to", () => {
      beforeEach(() => {
        vi.stubEnv("GITHUB_ACTIONS", undefined);
        vi.stubEnv("TF_BUILD", undefined);
        vi.stubEnv("GITLAB_CI", "true");
      });
      const runBare = (...extra: string[]) =>
        expect(runAssessCli({ args: [dir, ...extra], prog: "arkwarden-refactor" })).rejects.toThrow(
          "process.exit(1)",
        );

      it.each([
        ["public", "public"],
        ["unknown", undefined],
      ])("a %s project gets counts only in the job log", async (_, value) => {
        visibility.value = value;
        await runBare();
        expect(out.join("")).not.toContain("CKV_AWS_20");
        expect(out.join("")).not.toContain("modules/");
        expect(out.join("")).toContain("`--details full`");
        expect(scan.countsOnly).toBe(true);
        // nothing is reported without --report-to
        expect(reportGateToGitLab).not.toHaveBeenCalled();
      });

      it("a private project, or --details full, names the findings", async () => {
        visibility.value = "private";
        await runBare();
        expect(out.join("")).toContain("CKV_AWS_20");
        expect(scan.countsOnly).toBe(false);
        visibility.value = "public";
        out.length = 0;
        await runBare("--details", "full");
        expect(out.join("")).toContain("CKV_AWS_20");
      });

      it("--details counts counts on a private project", async () => {
        visibility.value = "private";
        await runBare("--details", "counts");
        expect(out.join("")).not.toContain("CKV_AWS_20");
        expect(out.join("")).toContain("`--details counts`");
      });
    });

    it("a run off a pipeline names every finding under auto", async () => {
      vi.stubEnv("GITHUB_ACTIONS", undefined);
      vi.stubEnv("TF_BUILD", undefined);
      vi.stubEnv("GITLAB_CI", undefined);
      visibility.value = "public";
      await expect(runAssessCli({ args: [dir], prog: "arkwarden-refactor" })).rejects.toThrow(
        "process.exit(1)",
      );
      expect(out.join("")).toContain("CKV_AWS_20");
      expect(scan.countsOnly).toBe(false);
    });
  });
});
