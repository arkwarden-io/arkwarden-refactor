import { Console } from "node:console";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CiLog, Concern } from "#app/scan/index";

const INJECTED = [
  "##vso[task.setvariable variable=PATH;]/tmp/evil",
  "##vso[task.prependpath]/tmp/evil",
  "##vso[task.complete result=Succeeded;]",
];

const scan = vi.hoisted(() => ({ concerns: [] as unknown[], chatter: "" }));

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
          posture: "action-required" as const,
        },
      };
    }),
  };
});

// The gate report talks to Azure DevOps over HTTP; here it only has to print the way the real one
// does: its own logging commands, through the log it was given.
const visibility = vi.hoisted(() => ({ value: "private" as string | undefined }));
vi.mock("@arkwarden/scan/internal/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@arkwarden/scan/internal/host")>()),
  azureDevOpsProjectVisibility: vi.fn(async () => visibility.value),
  reportGateToAzureDevOps: vi.fn(async (report: { posture: string }, deps: { log?: CiLog }) => {
    deps.log?.setOutput("posture", report.posture);
  }),
}));

const { runAssessCli } = await import("#app/commands/assess");
const { azureDevOpsProjectVisibility, reportGateToAzureDevOps } = await import("#app/scan/index");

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

describe("arkwarden assess --report-to azure-devops — nothing from the scanned tree becomes a logging command", () => {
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
        `open to the world\n${INJECTED[1]}\nand ok ${INJECTED[2]} then\n##[error]fake`,
      ),
    ];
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

  it("neutralises finding evidence in the report, scanner chatter on stderr and the failure line", async () => {
    await expect(
      runAssessCli({
        args: [dir, "--report-to", "azure-devops"],
        prog: "arkwarden-refactor",
      }),
    ).rejects.toThrow("process.exit(1)");
    const stdout = out.join("");
    const stderr = err.join("");
    expect(stdout).toContain("CKV_AWS_20");
    expect(stderr).toContain("scanner says");
    expect(stdout).not.toMatch(/##\s*(?:vso)?\[(?!task\.setvariable variable=posture)/i);
    expect(stderr).not.toMatch(/##\s*(?:vso)?\[/i);
  });

  it("still sends the logging commands the program means to send", async () => {
    await expect(
      runAssessCli({
        args: [dir, "--report-to", "azure-devops"],
        prog: "arkwarden-refactor",
      }),
    ).rejects.toThrow("process.exit(1)");
    expect(out.join("")).toContain(
      "##vso[task.setvariable variable=posture;isOutput=true;]action-required",
    );
  });

  // The scorecard JSON names every finding, and a report's stdout is the pipeline's log: the two
  // never go out together, so the JSON cannot reach a public project's log.
  it.each(["azure-devops", "gitlab"])(
    "refuses --format json with --report-to %s before it scans, and prints no scorecard",
    async (host) => {
      visibility.value = "public";
      await expect(
        runAssessCli({
          args: [dir, "--report-to", host, "--format", "json"],
          prog: "arkwarden-refactor",
        }),
      ).rejects.toThrow("process.exit(2)");
      expect(out.join("")).toBe("");
      expect(err.join("")).toContain("--report-to cannot be combined with --format json");
      expect(err.join("")).not.toContain("CKV_AWS_20");
    },
  );

  describe("what the log, the summary and the thread name, by project visibility", () => {
    const run = (...extra: string[]) =>
      expect(
        runAssessCli({
          args: [dir, "--report-to", "azure-devops", ...extra],
          prog: "arkwarden-refactor",
        }),
      ).rejects.toThrow("process.exit(1)");
    const markdown = () =>
      (
        vi.mocked(reportGateToAzureDevOps).mock.calls.at(-1)?.[0] as
          | { markdown: string }
          | undefined
      )?.markdown ?? "";

    // Azure Pipelines states no visibility; without SYSTEM_ACCESSTOKEN it is unknown
    it.each([
      ["public", "public"],
      ["unknown", undefined],
    ])("a %s project gets counts only", async (_, value) => {
      visibility.value = value;
      await run();
      for (const text of [out.join(""), markdown()]) {
        expect(text).not.toContain("CKV_AWS_20");
        expect(text).toContain("`--details full`");
      }
    });

    it("a private project gets the full detail, and --details full gets it on a public one", async () => {
      await run();
      expect(markdown()).toContain("CKV_AWS_20");
      visibility.value = "public";
      await run("--details", "full");
      expect(markdown()).toContain("CKV_AWS_20");
      expect(out.join("")).toContain("CKV_AWS_20");
    });

    it("--details counts counts the findings on a private project", async () => {
      await run("--details", "counts");
      for (const text of [out.join(""), markdown()]) {
        expect(text).not.toContain("CKV_AWS_20");
        expect(text).toContain("`--details counts`");
      }
    });

    /** which CI the run is in: none (a terminal of the user's own), or Azure Pipelines */
    const onPipeline = (azure: boolean) => {
      vi.stubEnv("GITHUB_ACTIONS", undefined);
      vi.stubEnv("GITLAB_CI", undefined);
      vi.stubEnv("TF_BUILD", azure ? "True" : undefined);
    };
    const runBare = (...extra: string[]) =>
      expect(runAssessCli({ args: [dir, ...extra], prog: "arkwarden-refactor" })).rejects.toThrow(
        "process.exit(1)",
      );

    it("a run off a pipeline prints to the terminal that ran it, so auto names every finding", async () => {
      onPipeline(false);
      visibility.value = "public";
      await runBare();
      expect(out.join("")).toContain("CKV_AWS_20");
      expect(out.join("")).not.toContain("`--details full`");
      expect(vi.mocked(azureDevOpsProjectVisibility)).not.toHaveBeenCalled();
    });

    it("a run off a pipeline counts with --details counts", async () => {
      onPipeline(false);
      await runBare("--details", "counts");
      expect(out.join("")).not.toContain("CKV_AWS_20");
      expect(out.join("")).toContain("`--details counts`");
    });

    it.each([
      ["public", "public"],
      ["unknown", undefined],
    ])(
      "in Azure Pipelines without --report-to, a %s project gets counts only",
      async (_, value) => {
        onPipeline(true);
        visibility.value = value;
        await runBare();
        expect(out.join("")).not.toContain("CKV_AWS_20");
        expect(out.join("")).toContain("`--details full`");
        expect(vi.mocked(reportGateToAzureDevOps)).not.toHaveBeenCalled();
      },
    );

    it("in Azure Pipelines without --report-to, a private project and --details full name the findings", async () => {
      onPipeline(true);
      await runBare();
      expect(out.join("")).toContain("CKV_AWS_20");
      visibility.value = "public";
      out.length = 0;
      await runBare("--details", "full");
      expect(out.join("")).toContain("CKV_AWS_20");
    });

    it("--help says where auto names every finding", async () => {
      await runAssessCli({ args: ["--help"], prog: "arkwarden-refactor" });
      const help = out.join("").replace(/\s+/g, " ");
      expect(help).toContain(
        "In a CI job (GitHub Actions, GitLab CI, Azure Pipelines or Bitbucket Pipelines), with or without --report-to",
      );
      expect(help).toContain(
        "Elsewhere assess prints to the terminal that runs it, and auto names every finding",
      );
    });
  });
});
