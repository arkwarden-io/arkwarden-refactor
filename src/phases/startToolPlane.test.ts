/**
 * Phase-3 tests — the tool plane, both halves.
 *
 * The behaviours pinned here are the ones main() used to hold as prose comments:
 * the package-manager pin runs BEFORE the customer setup hook (#844), the
 * context reaches `publish` before anything after it can throw, the ToolContext
 * token getters are live rather than mint-time snapshots (#891/#964), and the
 * summary seed fires only on its documented gate.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Agent } from "#app/agents/shared";
import type { ToolContext } from "#app/mcp/server";
import type { ToolState } from "#app/toolState";
import type { RunContextData } from "#app/utils/cloud/runContextData";
import type { ResolvedPayload } from "#app/utils/config/payload";
import type { TokenRef } from "#app/utils/github/token";

vi.mock("#app/utils/cli", () => ({
  log: {
    info: vi.fn(),
    debug: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    box: vi.fn(),
    group: vi.fn(),
  },
}));
vi.mock("#app/utils/setup/setup", () => ({ setupGit: vi.fn(async () => {}) }));
vi.mock("#app/utils/setup/packageManager", () => ({
  resolvePackageManagerSpec: vi.fn(async () => undefined),
  ensurePackageManager: vi.fn(async () => {}),
  packageManagerBinDir: vi.fn(() => "/tmp/bin"),
}));
vi.mock("#app/utils/run/lifecycle", () => ({
  executeLifecycleHook: vi.fn(async () => ({})),
  describeSetupFailure: vi.fn(() => undefined),
}));
vi.mock("#app/modes", () => ({
  computeModes: vi.fn(() => ["Review"]),
  NON_COMMITTING_MODES: new Set(["Review"]),
}));
vi.mock("#app/mcp/moduleContracts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/mcp/moduleContracts")>()),
  collectModuleContracts: vi.fn(async () => ({ contracts: [], nameOnly: [], omitted: 0 })),
}));
vi.mock("#app/utils/github/github", () => ({ createOctokit: vi.fn(() => ({})) }));
vi.mock("#app/utils/github/orgModules", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/utils/github/orgModules")>()),
  readCatalogueGitHcl: vi.fn(async () => {}),
}));
vi.mock("#app/utils/config/payload", () => ({ resolveOutputSchema: vi.fn(() => undefined) }));
vi.mock("#app/reviewQuality", () => ({
  mergeReviewModeInstructions: vi.fn((base: unknown) => base),
  mergeRemediationModeInstructions: vi.fn((base: unknown) => base),
}));
vi.mock("#app/utils/cloud/runTerminalStatus", () => ({ saveRunTerminalState: vi.fn() }));
vi.mock("#app/utils/github/token", () => ({
  getGitHubInstallationToken: vi.fn(() => "live-mcp-token"),
}));
vi.mock("#app/mcp/server", () => ({
  orchestratorToolNames: vi.fn(() => ["push_branch"]),
  subagentDeniedToolNames: vi.fn(() => ["push_branch"]),
}));
vi.mock("#app/external", () => ({
  findDanglingPromptToolRefs: vi.fn(() => []),
  formatMcpToolRef: (_agent: string, tool: string) => tool,
}));
vi.mock("#app/mcp/dependencies", () => ({ startInstallation: vi.fn() }));
vi.mock("#app/utils/cloud/activityFeed", () => ({ emitActivity: vi.fn() }));
vi.mock("#app/utils/cloud/apiUrl", () => ({ isBackendConfigured: vi.fn(() => false) }));
vi.mock("#app/utils/prompt/instructions", () => ({
  resolveInstructions: vi.fn(() => ({ full: "PROMPT", event: "EVENT" })),
}));
vi.mock("#app/utils/github/prSummary", () => ({
  fetchPreviousSnapshot: vi.fn(async () => undefined),
  seedSummaryFile: vi.fn(async () => "/tmp/summary.md"),
  persistSummary: vi.fn(async () => {}),
}));
vi.mock("#app/utils/run/runStartupLog", () => ({ logRunStartup: vi.fn() }));
vi.mock("@arkwarden/sandbox/exitHandler", () => ({ onExitSignal: vi.fn() }));

import { findDanglingPromptToolRefs } from "#app/external";
import { startInstallation } from "#app/mcp/dependencies";
import { collectModuleContracts, type ModuleContract } from "#app/mcp/moduleContracts";
import { armToolPlane, type BuiltToolContext, buildToolContext } from "#app/phases/startToolPlane";
import { log } from "#app/utils/cli";
import { isBackendConfigured } from "#app/utils/cloud/apiUrl";
import { saveRunTerminalState } from "#app/utils/cloud/runTerminalStatus";
import { createOctokit } from "#app/utils/github/github";
import { readCatalogueGitHcl } from "#app/utils/github/orgModules";
import { seedSummaryFile } from "#app/utils/github/prSummary";
import { resolveInstructions } from "#app/utils/prompt/instructions";
import { executeLifecycleHook } from "#app/utils/run/lifecycle";
import { ensurePackageManager, resolvePackageManagerSpec } from "#app/utils/setup/packageManager";
import { setupGit } from "#app/utils/setup/setup";

const agent = { name: "opencode" } as unknown as Agent;
const timer = { checkpoint: vi.fn() };

function makeTokenRef(): TokenRef {
  return {
    gitToken: "git-1",
    mcpToken: "mcp-1",
    refreshGitToken: undefined,
  } as unknown as TokenRef;
}

function makeBuildParams(over: Record<string, unknown> = {}) {
  return {
    payload: { shell: "disabled", event: {} } as unknown as ResolvedPayload,
    runContext: {
      repo: { owner: "acme", name: "infra" },
      apiToken: "akw_x",
      oss: false,
      plan: "team",
      repoSettings: { modes: ["Extra"] },
    } as unknown as RunContextData,
    toolState: {} as ToolState,
    tokenRef: makeTokenRef(),
    octokit: {} as ToolContext["octokit"],
    agent,
    resolvedModel: "claude-sonnet-4",
    runId: "run-1" as never,
    tmpdir: planeTmp,
    timer,
    publish: vi.fn(),
    ...over,
  };
}

// the run's temp dir must exist: the harness's files are created in it before the first sandboxed command
const planeTmp = mkdtempSync(join(tmpdir(), "arkwarden-plane-shared-"));
afterAll(() => rmSync(planeTmp, { recursive: true, force: true }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(executeLifecycleHook).mockResolvedValue({} as never);
  vi.mocked(resolvePackageManagerSpec).mockResolvedValue(undefined as never);
  vi.mocked(isBackendConfigured).mockReturnValue(false);
});

describe("buildToolContext", () => {
  it("pins the package manager BEFORE the customer setup hook runs (#844)", async () => {
    const order: string[] = [];
    vi.mocked(resolvePackageManagerSpec).mockImplementation(async () => {
      order.push("pmResolve");
      return { name: "pnpm", version: "11.0.0" } as never;
    });
    vi.mocked(ensurePackageManager).mockImplementation(async () => {
      order.push("pmEnsure");
      return true;
    });
    vi.mocked(executeLifecycleHook).mockImplementation(async () => {
      order.push("setupHook");
      return {} as never;
    });
    await buildToolContext(makeBuildParams());
    expect(order).toEqual(["pmResolve", "pmEnsure", "setupHook"]);
  });

  it("creates the Claude harness files before the first sandboxed command can run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "arkwarden-plane-"));
    try {
      let presentAtFirstLaunch: boolean[] = [];
      vi.mocked(setupGit).mockImplementationOnce(async () => {
        presentAtFirstLaunch = [
          "arkwarden-pretool-gate.mjs",
          "arkwarden-stop-hook.sh",
          "arkwarden-claude-settings.json",
        ].map((name) => existsSync(join(dir, name)));
      });
      await buildToolContext(
        makeBuildParams({ tmpdir: dir, agent: { name: "claude" } as unknown as Agent }),
      );
      expect(presentAtFirstLaunch).toEqual([true, true, true]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates the write policy file, holding no restriction, before the first sandboxed command, whatever the agent", async () => {
    for (const name of ["claude", "opencode"]) {
      const dir = mkdtempSync(join(tmpdir(), "arkwarden-plane-"));
      try {
        let atFirstLaunch: string | undefined;
        vi.mocked(setupGit).mockImplementationOnce(async () => {
          atFirstLaunch = readFileSync(join(dir, "arkwarden-write-policy.json"), "utf8");
        });
        await buildToolContext(
          makeBuildParams({ tmpdir: dir, agent: { name } as unknown as Agent }),
        );
        expect(atFirstLaunch).toBe('{"mode":""}');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("publishes the context BEFORE the terminal-state save, so a throw there still reaches main()'s catch", async () => {
    const publish = vi.fn();
    vi.mocked(saveRunTerminalState).mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await expect(buildToolContext(makeBuildParams({ publish }))).rejects.toThrow("disk full");
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]?.[0]).toMatchObject({ agentId: "opencode" });
  });

  it("composes modes from the agent's computed set plus the repo settings", async () => {
    const { toolContext } = await buildToolContext(makeBuildParams());
    expect(toolContext.modes).toEqual(["Review", "Extra"]);
  });

  it("wires LIVE token getters, not mint-time snapshots (#891/#964)", async () => {
    const tokenRef = makeTokenRef();
    const { toolContext } = await buildToolContext(makeBuildParams({ tokenRef }));
    expect(toolContext.gitToken).toBe("git-1");
    (tokenRef as { gitToken: string }).gitToken = "git-2-after-remint";
    expect(toolContext.gitToken).toBe("git-2-after-remint");
    expect(toolContext.githubInstallationToken).toBe("live-mcp-token");
  });

  it("reads the catalogue's git modules with the run's token, then the one for fetching modules", async () => {
    const payload = {
      shell: "disabled",
      event: {},
      moduleCatalogue: "a/b/c",
      moduleFetchToken: "fetch-token",
    } as unknown as ResolvedPayload;
    await buildToolContext(makeBuildParams({ payload }));
    expect(createOctokit).toHaveBeenCalledWith("fetch-token");
    const [catalogue, readers, , host] = vi.mocked(readCatalogueGitHcl).mock.calls[0] ?? [];
    expect([catalogue, readers?.length, host]).toEqual(["a/b/c", 2, "github.com"]);

    vi.mocked(readCatalogueGitHcl).mockClear();
    await buildToolContext(makeBuildParams({ payload: { ...payload, mode: "Review" } }));
    expect(readCatalogueGitHcl).not.toHaveBeenCalled();
  });

  it("refuses a pull-request mode that starts from commits base_branch does not have, and no other mode", async () => {
    const compareCommits = vi.fn(async () => ({ data: { ahead_by: 2 } }));
    const octokit = { rest: { repos: { compareCommits } } } as unknown as ToolContext["octokit"];
    const build = (mode?: string) =>
      buildToolContext(
        makeBuildParams({
          octokit,
          payload: { shell: "disabled", event: {}, baseBranch: "develop", mode } as never,
          toolState: {
            initialHead: { kind: "branch", name: "main" },
            initialSha: "a".repeat(40),
          } as ToolState,
        }),
      );
    await expect(build("Remediate")).rejects.toThrow(/`ref: develop`/);
    expect(resolvePackageManagerSpec).not.toHaveBeenCalled();
    compareCommits.mockClear();
    for (const mode of [undefined, "Review", "RefreshRemediation"]) await build(mode);
    expect(compareCommits).not.toHaveBeenCalled();
  });

  it("leaves the MCP server fields blank — main() owns the disposable that fills them", async () => {
    const { toolContext } = await buildToolContext(makeBuildParams());
    expect(toolContext.mcpServerUrl).toBe("");
    expect(toolContext.mcpServerToken).toBe("");
  });
});

describe("armToolPlane", () => {
  async function makeBuilt(over: Record<string, unknown> = {}): Promise<BuiltToolContext> {
    return await buildToolContext(makeBuildParams(over));
  }

  function makeArmParams(built: BuiltToolContext, over: Record<string, unknown> = {}) {
    return {
      built,
      payload: built.toolContext.payload,
      runContext: {
        repo: { owner: "acme", name: "infra" },
        repoSettings: {},
      } as unknown as RunContextData,
      toolState: built.toolContext.toolState,
      agent,
      resolvedModel: "claude-sonnet-4",
      tmpdir: "/tmp/run",
      timer,
      ...over,
    };
  }

  it("seeds no learnings file and passes none to the prompt, even with a backend", async () => {
    vi.mocked(isBackendConfigured).mockReturnValue(true);
    const built = await makeBuilt();
    await armToolPlane(makeArmParams(built));
    expect(built.toolContext.toolState).not.toHaveProperty("learningsFilePath");
    expect(vi.mocked(resolveInstructions).mock.calls[0]?.[0]).not.toHaveProperty(
      "learningsFilePath",
    );
  });

  it("seeds the PR summary only for a PR event that asked for one", async () => {
    const built = await makeBuilt();
    await armToolPlane(makeArmParams(built));
    expect(seedSummaryFile).not.toHaveBeenCalled();

    const prPayload = {
      shell: "disabled",
      generateSummary: true,
      event: { is_pr: true, issue_number: 7 },
    } as unknown as ResolvedPayload;
    const built2 = await makeBuilt({ payload: prPayload });
    await armToolPlane(makeArmParams(built2, { payload: prPayload }));
    expect(seedSummaryFile).toHaveBeenCalledTimes(1);
  });

  describe("the approved modules", () => {
    const vpc: ModuleContract = {
      label: "vpc",
      origin: "approved",
      source: "terraform-aws-modules/vpc/aws",
      version: "~> 5.0",
      required: [{ name: "cidr", type: "string" }],
      optional: [],
      optionalCount: 0,
      outputs: [],
      outputCount: 0,
      creates: [],
      callsModules: false,
      remote: true,
    };
    const found = (contract: ModuleContract) => ({
      contracts: [contract],
      nameOnly: [],
      omitted: 0,
    });

    it("reach the prompt but not the log, and mark the run only when read from outside", async () => {
      vi.mocked(log.group).mockImplementation((_title, body) => body());
      vi.mocked(resolveInstructions).mockImplementationOnce((ctx) => {
        const approvedModules = ctx.approvedModules ?? "";
        return { full: `A ${approvedModules} Z`, event: "E", approvedModules } as never;
      });
      vi.mocked(collectModuleContracts).mockResolvedValueOnce(found(vpc));
      const built = await makeBuilt();
      const { instructions } = await armToolPlane(makeArmParams(built));
      expect(instructions.full).toContain("cidr = <string>");
      const logged = vi.mocked(log.info).mock.calls.flat().join("\n");
      expect(logged).toContain("A [APPROVED MODULES: not logged] Z");
      expect(logged).not.toContain("cidr");
      expect(built.toolContext.toolState.thirdPartyTextReason).toBeDefined();
      expect(built.toolContext.toolState.untrustedTextReason).toBeUndefined();

      vi.mocked(collectModuleContracts).mockResolvedValueOnce(found({ ...vpc, remote: false }));
      const local = await makeBuilt({ toolState: {} });
      await armToolPlane(makeArmParams(local));
      expect(local.toolContext.toolState.thirdPartyTextReason).toBeUndefined();
    });

    it("are not collected for a run that never writes Terraform", async () => {
      const payload = { shell: "disabled", event: {}, mode: "Review" } as never;
      const built = await makeBuilt({ payload });
      await armToolPlane(makeArmParams(built, { payload }));
      expect(collectModuleContracts).not.toHaveBeenCalled();
    });

    it("are read from this repository alone on a run that saves a PR summary", async () => {
      const payload = {
        shell: "disabled",
        generateSummary: true,
        event: { is_pr: true, issue_number: 7 },
      } as unknown as ResolvedPayload;
      const built = await makeBuilt({ payload, toolState: {} });
      await armToolPlane(makeArmParams(built, { payload }));
      expect(collectModuleContracts).toHaveBeenCalledWith(
        expect.objectContaining({ includeRemote: false }),
      );
    });

    it("never fail a run", async () => {
      vi.mocked(collectModuleContracts).mockRejectedValueOnce(new Error("disk full"));
      const built = await makeBuilt();
      await expect(armToolPlane(makeArmParams(built))).resolves.toBeDefined();
      expect(vi.mocked(resolveInstructions).mock.calls[0]?.[0]).not.toHaveProperty(
        "approvedModules",
      );
    });
  });

  it("warns on dangling prompt tool refs but never throws — customer text controls the predicate", async () => {
    vi.mocked(findDanglingPromptToolRefs).mockReturnValueOnce(["made_up_tool"]);
    const built = await makeBuilt();
    const plane = await armToolPlane(makeArmParams(built));
    expect(plane.subagentDeniedTools).toEqual(["push_branch"]);
    expect(log.warning).toHaveBeenCalledWith(expect.stringContaining("made_up_tool"));
  });

  it("starts the dependency install and returns the resolved instructions", async () => {
    const built = await makeBuilt();
    const plane = await armToolPlane(makeArmParams(built));
    expect(startInstallation).toHaveBeenCalledWith(built.toolContext);
    expect(plane.instructions).toEqual({ full: "PROMPT", event: "EVENT" });
  });

  describe("the background dependency install", () => {
    /** a start that leaves an install running until `finish()` */
    function installRunningUntil(toolState: ToolState): { finish: () => void } {
      let finish = () => {};
      const promise = new Promise<never[]>((resolve) => {
        finish = () => resolve([]);
      });
      vi.mocked(startInstallation).mockImplementationOnce(() => {
        toolState.dependencyInstallation = { status: "in_progress", promise, results: undefined };
      });
      return { finish };
    }

    const withShell = (shell: string) => ({ shell, event: {} }) as unknown as ResolvedPayload;

    it("with shell enabled, the agent starts only after the install has finished", async () => {
      const payload = withShell("enabled");
      const built = await makeBuilt({ payload });
      const install = installRunningUntil(built.toolContext.toolState);

      let armed = false;
      const arming = armToolPlane(makeArmParams(built, { payload })).then(() => {
        armed = true;
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(armed).toBe(false);

      install.finish();
      await arming;
      expect(armed).toBe(true);
      expect(timer.checkpoint).toHaveBeenCalledWith("awaitDepsForShell");
    });

    it("with shell enabled, an install that fails does not stop the agent from starting", async () => {
      const payload = withShell("enabled");
      const built = await makeBuilt({ payload });
      vi.mocked(startInstallation).mockImplementationOnce(() => {
        built.toolContext.toolState.dependencyInstallation = {
          status: "in_progress",
          promise: Promise.reject(new Error("git diff failed")),
          results: undefined,
        };
      });
      await expect(armToolPlane(makeArmParams(built, { payload }))).resolves.toBeDefined();
    });

    it.each(["disabled", "restricted"])(
      "with shell %s, the install stays in the background and the agent starts at once",
      async (shell) => {
        const payload = withShell(shell);
        const built = await makeBuilt({ payload });
        const install = installRunningUntil(built.toolContext.toolState);

        await expect(armToolPlane(makeArmParams(built, { payload }))).resolves.toBeDefined();
        expect(built.toolContext.toolState.dependencyInstallation?.status).toBe("in_progress");
        expect(timer.checkpoint).not.toHaveBeenCalledWith("awaitDepsForShell");
        install.finish();
      },
    );
  });
});
