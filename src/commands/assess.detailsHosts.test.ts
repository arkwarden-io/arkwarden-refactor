// SPDX-License-Identifier: AGPL-3.0-or-later

import { Console } from "node:console";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Concern } from "#app/mcp/terraform/types";

// `akw assess` without --report-to, on every CI host `detectHost` knows and in a terminal: which
// visibility each host reads, and what `--details` makes of it.

vi.mock("#app/mcp/assess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/assess")>();
  const { buildCrosswalkReport } = await import("#app/mcp/crosswalk");
  const { buildVerificationSummary } = await import("#app/mcp/terraform/verification");
  return {
    ...actual,
    runAssessmentPipeline: vi.fn(async (ctx: { payload: { cwd: string } }) => {
      const concerns: Concern[] = [
        {
          id: "c1",
          source: "checkov",
          rule_id: "CKV_AWS_20",
          severity: "critical",
          category: "security",
          evidence: "bucket is public",
          location: { file: "modules/s3/main.tf", line: 3 },
          remediation_hint: null,
        },
      ];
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

// Azure Pipelines reads the visibility over HTTP; here it is whatever the case says.
const azure = vi.hoisted(() => ({ visibility: undefined as string | undefined }));
vi.mock("#app/host/azureDevOps/gateReport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/host/azureDevOps/gateReport")>()),
  azureDevOpsProjectVisibility: vi.fn(async () => azure.visibility),
}));

const { runAssessCli } = await import("#app/commands/assess");
const { azureDevOpsProjectVisibility } = await import("#app/host/azureDevOps/gateReport");

type Host = "github" | "gitlab" | "azure-devops" | "bitbucket" | "terminal";
type Details = "auto" | "counts" | "full";

/** Every variable a host is detected or read by, cleared before each case sets its own. */
const HOST_VARIABLES = [
  "GITHUB_ACTIONS",
  "GITHUB_EVENT_PATH",
  "TF_BUILD",
  "SYSTEM_ACCESSTOKEN",
  "GITLAB_CI",
  "CI_PROJECT_VISIBILITY",
  "ARKWARDEN_GITLAB_TOKEN",
  "CI_JOB_TOKEN",
  "BITBUCKET_PIPELINE_UUID",
];

const realStdout = process.stdout.write;
const realStderr = process.stderr.write;
const realConsole = globalThis.console;

describe("arkwarden assess --details without --report-to, by CI host", () => {
  let dir: string;
  const out: string[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "assess-details-hosts-"));
    out.length = 0;
    process.stdout.write = ((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    // the vitest console does not reach process.stdout; the real one does
    vi.stubGlobal("console", new Console(process.stdout, process.stderr));
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit(${code})`);
    });
    for (const name of HOST_VARIABLES) vi.stubEnv(name, undefined);
    azure.visibility = undefined;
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

  /** Puts the run on `host`, whose project has `visibility` (`undefined`: the host states none). */
  function onHost(host: Host, visibility: string | undefined): void {
    switch (host) {
      case "github": {
        vi.stubEnv("GITHUB_ACTIONS", "true");
        const event = join(dir, "event.json");
        writeFileSync(
          event,
          JSON.stringify(
            visibility === undefined ? { schedule: "0 0 * * *" } : { repository: { visibility } },
          ),
        );
        vi.stubEnv("GITHUB_EVENT_PATH", event);
        return;
      }
      case "gitlab":
        vi.stubEnv("GITLAB_CI", "true");
        // with no token the API is never asked, so an unstated visibility stays unknown
        if (visibility !== undefined) vi.stubEnv("CI_PROJECT_VISIBILITY", visibility);
        return;
      case "azure-devops":
        vi.stubEnv("TF_BUILD", "True");
        azure.visibility = visibility;
        return;
      case "bitbucket":
        vi.stubEnv("BITBUCKET_PIPELINE_UUID", "{1c3a1b4e-0000-4000-8000-000000000000}");
        return;
      case "terminal":
        return;
    }
  }

  async function run(details: Details): Promise<string> {
    await expect(
      runAssessCli({ args: [dir, "--details", details], prog: "arkwarden-refactor" }),
    ).rejects.toThrow("process.exit(1)");
    return out.join("");
  }

  // [host, visibility, what `auto` does there]
  const CASES: [Host, string | undefined, "names" | "counts"][] = [
    ["github", "public", "counts"],
    ["github", undefined, "counts"],
    ["github", "private", "names"],
    ["github", "internal", "names"],
    ["gitlab", "public", "counts"],
    ["gitlab", undefined, "counts"],
    ["gitlab", "private", "names"],
    // GitLab's internal is readable by every signed-in user of the instance
    ["gitlab", "internal", "counts"],
    ["azure-devops", "public", "counts"],
    ["azure-devops", undefined, "counts"],
    ["azure-devops", "private", "names"],
    // Bitbucket Pipelines states no visibility, so it is unknown
    ["bitbucket", undefined, "counts"],
    // a terminal outside a pipeline is the user's own
    ["terminal", undefined, "names"],
  ];

  const MATRIX = CASES.flatMap(([host, visibility, auto]) =>
    (["auto", "counts", "full"] as const).map(
      (details) =>
        [
          host,
          visibility ?? "unknown",
          details,
          details === "full" ? "names" : details === "counts" ? "counts" : auto,
          visibility,
        ] as const,
    ),
  );

  it.each(MATRIX)(
    "%s, %s project, --details %s: %s the findings",
    async (host, _label, details, expected, visibility) => {
      onHost(host, visibility);
      const stdout = await run(details);
      if (expected === "names") {
        expect(stdout).toContain("CKV_AWS_20");
        expect(stdout).not.toContain("Findings are counted, not listed");
      } else {
        expect(stdout).not.toContain("CKV_AWS_20");
        expect(stdout).toContain("Findings are counted, not listed");
      }
      expect(vi.mocked(azureDevOpsProjectVisibility)).toHaveBeenCalledTimes(
        host === "azure-devops" ? 1 : 0,
      );
    },
  );

  it("an unreadable GitHub event counts as public", async () => {
    vi.stubEnv("GITHUB_ACTIONS", "true");
    vi.stubEnv("GITHUB_EVENT_PATH", join(dir, "missing.json"));
    const stdout = await run("auto");
    expect(stdout).not.toContain("CKV_AWS_20");
    expect(stdout).toContain("`--details full`");
  });

  it("--help names every CI host", async () => {
    await runAssessCli({ args: ["--help"], prog: "arkwarden-refactor" });
    const help = out.join("").replace(/\s+/g, " ");
    expect(help).toContain(
      "In a CI job (GitHub Actions, GitLab CI, Azure Pipelines or Bitbucket Pipelines), with or without --report-to",
    );
    expect(help).toContain("visibility is unknown (Bitbucket states none)");
  });
});
