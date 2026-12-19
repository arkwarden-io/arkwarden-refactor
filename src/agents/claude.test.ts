import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleepMock } from "node:timers/promises";
import { modelAliases } from "@arkwarden/models/catalog";
import { CostQuotaExceededError } from "@arkwarden/models/costQuota";
import { TokenQuotaExceededError } from "@arkwarden/models/tokenQuota";
import {
  GIT_NATIVE_READ_DENY_CLAUDE,
  GIT_NATIVE_WRITE_DENY_CLAUDE,
  harnessPrivateDirDenyClaude,
  runnerHomeReadDenyClaude,
  runnerHomeWriteDenyClaude,
} from "@arkwarden/sandbox/nativeFsDenies";
import {
  SPAWN_ACTIVITY_TIMEOUT_CODE,
  type SpawnOptions,
  SpawnTimeoutError,
  spawn,
} from "@arkwarden/sandbox/subprocess";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallCapExceededError, createCallCap } from "#app/agents/callCap";
import {
  buildAgentsJson,
  buildManagedSettings,
  buildStopHookScript,
  CLAUDE_BG_WAIT_CEILING_MS_DEFAULT,
  CLAUDE_EXEC_TOOL_DENY_RULES,
  CLAUDE_MAX_CONCURRENT_SUBAGENTS_DEFAULT,
  claude,
  findOversizedArg,
  isRetryableApiStatus,
  MAX_ARGV_ELEMENT_BYTES,
  removeManagedSettings,
  runClaude,
  stripProviderPrefix,
  TRANSIENT_RESUME_PROMPT,
  tailLines,
  writeMcpConfig,
} from "#app/agents/claude";
import { CLAUDE_WRITE_TOOL_NAMES } from "#app/agents/claudePretoolGate";
import { startGateServer } from "#app/agents/gateServer";
import { finalizeAgentResult, getUnsubmittedReview } from "#app/agents/postRun";
import { buildRunQuotas } from "#app/agents/quotaReserve";
import { REVIEWER_AGENT_NAME } from "#app/agents/reviewer";
import type { AgentRunContext } from "#app/agents/shared";
import { PRODUCT_NAME } from "#app/brand";
import { ASKPASS_DIR_PREFIX } from "#app/mcp/harnessSeal";
import type { ToolState } from "#app/toolState";
import { preflightClaudeSubscription } from "#app/utils/agent/claudeSubscription";
import { applyManagedProxy, resetManagedProxySession } from "#app/utils/agent/proxyModel";
import { log } from "#app/utils/cli";
import { installBundledSkills } from "#app/utils/prompt/skills";
import type { TodoTracker } from "#app/utils/prompt/todoTracking";
import { installFromNpmTarball } from "#app/utils/setup/install";
import { managedSettingsDigest } from "#app/utils/setup/managedSettingsCleanup";
import { OPENTOFU_MCP_URL } from "#app/utils/setup/opentofuMcp";
import { TERRAFORM_MCP_IMAGE } from "#app/utils/setup/terraformMcp";
import { setTranscriptNamed } from "#app/utils/transcriptDetail";

// installManagedSettings shells out to sudo in CI — fake execFileSync so the
// CI=true path can be exercised without privileges (or a Linux host).
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn() };
});
// the programs the engine's own spawns name by absolute path, from root-owned directories: the
// answer on this machine is not the point
vi.mock("#app/utils/trustedBinary", () => ({
  trustedBinary: (name: string) => `/usr/bin/${name}`,
  requireTrustedBinary: (name: string) => `/usr/bin/${name}`,
  engineProgram: (name: string) => name,
}));
// the harness shells out via spawn() — fake it so tests stay subprocess-free
// and we can feed scripted NDJSON event streams. error classes stay real.
vi.mock("@arkwarden/sandbox/subprocess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@arkwarden/sandbox/subprocess")>();
  return { ...actual, spawn: vi.fn() };
});
// CLI install hits the npm registry — never in unit tests.
vi.mock("#app/utils/setup/install", () => ({
  installFromNpmTarball: vi.fn(async () => "/fake/bin/claude.exe"),
}));
// gate server binds a real HTTP port — replace with an inert handle.
vi.mock("#app/agents/gateServer", () => ({ startGateServer: vi.fn() }));
// the federation session mints from GitHub's token service — scripted per test.
const federationMock = vi.hoisted(() => ({
  active: false,
  refresh: vi.fn(async () => true),
}));
vi.mock("#app/utils/agent/anthropicFederation", () => ({
  hasAnthropicFederationSession: () => federationMock.active,
  refreshAnthropicFederationToken: federationMock.refresh,
}));
// subscription preflight makes a live Anthropic API call.
vi.mock("#app/utils/agent/claudeSubscription", () => ({
  preflightClaudeSubscription: vi.fn(),
}));
// finalizeAgentResult shells out to git via collectPostRunIssues — passthrough.
vi.mock("#app/agents/postRun", () => ({
  finalizeAgentResult: vi.fn(async (params: { result: unknown }) => params.result),
  // The grace turn (claude.ts, after the transient-resume loop) asks whether a
  // review is still unsubmitted. Stubbed to "nothing to rescue" so these tests
  // exercise the ordinary path; the grace-turn tests queue their own answers.
  getUnsubmittedReview: vi.fn(() => null),
  buildUnsubmittedReviewPrompt: vi.fn(() => "submit the review"),
}));
// skills install shells out to npx.
vi.mock("#app/utils/prompt/skills", () => ({ installBundledSkills: vi.fn() }));
// the transient-failure resume retry sleeps between attempts — make the
// backoff instant so retry tests don't wait out real delays.
vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return { ...actual, setTimeout: vi.fn(async () => {}) };
});
// terraform-mcp-server resolution probes for docker — pin it per test via the
// mutable state (a plain closure, so mock resets can't wipe the default).
const terraformMcpState = vi.hoisted(() => ({
  resolution: { kind: "disabled" } as {
    kind: string;
    command?: string;
    args?: string[];
  },
}));
vi.mock("#app/utils/setup/terraformMcp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/utils/setup/terraformMcp")>();
  return { ...actual, resolveTerraformMcp: () => terraformMcpState.resolution };
});

const execFileSyncMock = vi.mocked(execFileSync);
const spawnMock = vi.mocked(spawn);
const startGateServerMock = vi.mocked(startGateServer);
const preflightMock = vi.mocked(preflightClaudeSubscription);
const finalizeMock = vi.mocked(finalizeAgentResult);
const installMock = vi.mocked(installFromNpmTarball);
const installBundledSkillsMock = vi.mocked(installBundledSkills);

function makeCtx(secretDenyPaths?: string[]): AgentRunContext {
  // buildManagedSettings only reads ctx.secretDenyPaths.
  return { secretDenyPaths } as unknown as AgentRunContext;
}

function buildSettings(params?: { secretDenyPaths?: string[]; stopHookPath?: string | null }) {
  return buildManagedSettings({
    ctx: makeCtx(params?.secretDenyPaths),
    stopHookPath: params?.stopHookPath ?? null,
    pretoolGateScriptPath: "/tmp/run/arkwarden-pretool-gate.mjs",
  });
}

function denyRules(settings: Record<string, unknown>): string[] {
  const permissions = settings.permissions as { deny: string[] };
  return permissions.deny;
}

describe("writeMcpConfig", () => {
  function writeConfigIn(dir: string): Record<string, Record<string, unknown>> {
    const ctx = {
      tmpdir: dir,
      mcpServerUrl: "http://127.0.0.1:7777/mcp",
      payload: { terraformMcp: false },
    } as unknown as AgentRunContext;
    const path = writeMcpConfig(ctx);
    return (
      JSON.parse(readFileSync(path, "utf8")) as {
        mcpServers: Record<string, Record<string, unknown>>;
      }
    ).mcpServers;
  }

  it("writes only the arkwarden HTTP server by default", () => {
    const dir = mkdtempSync(join(tmpdir(), "arkwarden-mcpconf-"));
    try {
      const servers = writeConfigIn(dir);
      expect(servers).toEqual({
        arkwarden: {
          type: "http",
          url: "http://127.0.0.1:7777/mcp",
          // env-expansion placeholder — Claude Code resolves ${VAR} from its env.
          // biome-ignore lint/suspicious/noTemplateCurlyInString: literal ${VAR} placeholder, resolved by Claude Code at runtime
          headers: { Authorization: "Bearer ${ARKWARDEN_MCP_TOKEN}" },
          // longer than the server's own 600s cap on a call, so a long checkout is not cut off
          timeout: 660_000,
          // never deferred behind tool search: the model must see every schema up front
          alwaysLoad: true,
        },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adds the terraform stdio server when terraform-mcp resolves available", () => {
    const dir = mkdtempSync(join(tmpdir(), "arkwarden-mcpconf-"));
    terraformMcpState.resolution = {
      kind: "available",
      command: "docker",
      args: ["run", "-i", "--rm", TERRAFORM_MCP_IMAGE, "--toolsets=registry"],
    };
    try {
      const servers = writeConfigIn(dir);
      expect(servers.terraform).toEqual({
        type: "stdio",
        command: "docker",
        args: ["run", "-i", "--rm", TERRAFORM_MCP_IMAGE, "--toolsets=registry"],
      });
      expect(servers.arkwarden).toEqual({
        type: "http",
        url: "http://127.0.0.1:7777/mcp",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal ${VAR} placeholder, resolved by Claude Code at runtime
        headers: { Authorization: "Bearer ${ARKWARDEN_MCP_TOKEN}" },
        timeout: 660_000,
        alwaysLoad: true,
      });
    } finally {
      terraformMcpState.resolution = { kind: "disabled" };
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adds the opentofu HTTP server (hosted, no docker) when opentofu_mcp is opted in", () => {
    const dir = mkdtempSync(join(tmpdir(), "arkwarden-mcpconf-"));
    const ctx = {
      tmpdir: dir,
      mcpServerUrl: "http://127.0.0.1:7777/mcp",
      payload: { opentofuMcp: true },
    } as unknown as AgentRunContext;
    try {
      const path = writeMcpConfig(ctx);
      const servers = (
        JSON.parse(readFileSync(path, "utf8")) as {
          mcpServers: Record<string, Record<string, unknown>>;
        }
      ).mcpServers;
      expect(servers.opentofu).toEqual({ type: "http", url: OPENTOFU_MCP_URL });
      // no docker involved and no terraform server (the two are independent opt-ins).
      expect(servers.terraform).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CLAUDE_EXEC_TOOL_DENY_RULES", () => {
  it("covers every native exec tool at top level and inside Agent(...) subagents", () => {
    expect([...CLAUDE_EXEC_TOOL_DENY_RULES].sort()).toEqual(
      [
        "Bash",
        "Monitor",
        "REPL",
        "Workflow",
        "Agent(Bash)",
        "Agent(Monitor)",
        "Agent(REPL)",
        "Agent(Workflow)",
      ].sort(),
    );
  });
});

describe("runnerHomeWriteDenyClaude", () => {
  it("denies Edit+Write on credential/exec targets under the runner home", () => {
    const deny = runnerHomeWriteDenyClaude("/home/runner");
    for (const tool of ["Edit", "Write"]) {
      expect(deny).toContain(`${tool}(//home/runner/.gitconfig)`);
      expect(deny).toContain(`${tool}(//home/runner/.ssh/**)`);
      expect(deny).toContain(`${tool}(//home/runner/.aws/**)`);
      expect(deny).toContain(`${tool}(//home/runner/.terraformrc)`);
      expect(deny).toContain(`${tool}(//home/runner/.bashrc)`);
    }
  });

  it("never shadows the workspace under the runner home", () => {
    const deny = runnerHomeWriteDenyClaude("/home/runner");
    expect(deny.some((rule) => rule.includes("/home/runner/work"))).toBe(false);
    expect(deny).not.toContain("Edit(//home/runner/**)");
  });

  it("strips a trailing slash and is a no-op when the home is unknown", () => {
    expect(runnerHomeWriteDenyClaude("/home/runner/")).toContain("Edit(//home/runner/.gitconfig)");
    expect(runnerHomeWriteDenyClaude(undefined)).toEqual([]);
  });
});

describe("buildManagedSettings", () => {
  it("denies the native exec tools in permissions.deny (bypass-immune layer)", () => {
    // regression lock for the --dangerously-skip-permissions leak: the
    // cliArg-source --disallowedTools deny alone was bypassable, so every
    // exec tool MUST also appear in the managed-settings deny.
    const deny = denyRules(buildSettings());
    for (const rule of ["Bash", "Monitor", "REPL", "Workflow"]) {
      expect(deny).toContain(rule);
      expect(deny).toContain(`Agent(${rule})`);
    }
  });

  it("denies /proc and /sys for every native FS tool", () => {
    const deny = denyRules(buildSettings());
    for (const tool of ["Read", "Grep", "Edit", "Glob"]) {
      expect(deny).toContain(`${tool}(//proc/**)`);
      expect(deny).toContain(`${tool}(//sys/**)`);
    }
  });

  it("denies reads of private keys and credential files in the runner home", () => {
    const deny = denyRules(buildSettings());
    const home = process.env.HOME;
    expect(home).toBeTruthy();
    expect(deny).toEqual(expect.arrayContaining(runnerHomeReadDenyClaude(home)));
    expect(runnerHomeReadDenyClaude(home).length).toBeGreaterThan(0);
    for (const tool of ["Read", "Grep", "Glob"]) {
      expect(deny.some((rule) => rule.startsWith(`${tool}(`) && rule.endsWith("/.ssh/id_*)"))).toBe(
        true,
      );
      expect(
        deny.some((rule) => rule.startsWith(`${tool}(`) && rule.endsWith("/.aws/credentials)")),
      ).toBe(true);
    }
  });

  it("carries the blanket .git write deny and the narrow .git/config read deny", () => {
    const deny = denyRules(buildSettings());
    // every write-capable native tool, at the root and at any depth
    for (const tool of ["Edit", "Write", "MultiEdit", "NotebookEdit"]) {
      expect(deny).toContain(`${tool}(.git)`);
      expect(deny).toContain(`${tool}(.git/**)`);
      expect(deny).toContain(`${tool}(**/.git)`);
      expect(deny).toContain(`${tool}(**/.git/**)`);
    }
    expect(deny).toEqual(expect.arrayContaining(GIT_NATIVE_WRITE_DENY_CLAUDE));
    // the read deny is recursive (`**/` also matches the root) and covers the
    // worktree, submodule and credential files, not just .git/config
    for (const tool of ["Read", "Grep", "Glob"]) {
      expect(deny).toContain(`${tool}(**/.git/config)`);
      expect(deny).toContain(`${tool}(**/.git/credentials*)`);
    }
    expect(deny).toEqual(expect.arrayContaining(GIT_NATIVE_READ_DENY_CLAUDE));
  });

  it("fences the native tools out of the runner's state files and Terraform state", () => {
    vi.stubEnv("RUNNER_TEMP", "/home/runner/work/_temp");
    vi.stubEnv("GITHUB_STATE", "/home/runner/work/_temp/_runner_file_commands/save_state_9");
    vi.stubEnv("GITHUB_ENV", "/home/runner/work/_temp/_runner_file_commands/set_env_9");
    const deny = denyRules(buildSettings());
    for (const tool of ["Read", "Grep", "Glob", "Edit", "Write"]) {
      expect(deny).toContain(
        `${tool}(//home/runner/work/_temp/_runner_file_commands/save_state_9)`,
      );
      expect(deny).toContain(`${tool}(//home/runner/work/_temp/_runner_file_commands/set_env_9)`);
      expect(deny).toContain(`${tool}(//home/runner/work/_temp/**)`);
      expect(deny).toContain(`${tool}(**/*.tfstate)`);
    }
  });

  it("keeps the runner temp tree readable for an agent temp dir beneath it, minus the runner's own subtrees", () => {
    vi.stubEnv("RUNNER_TEMP", "/home/runner/work/_temp");
    const deny = denyRules(
      buildManagedSettings({
        ctx: { tmpdir: "/home/runner/work/_temp/arkwarden-x" } as unknown as AgentRunContext,
        stopHookPath: null,
        pretoolGateScriptPath: "/tmp/run/arkwarden-pretool-gate.mjs",
      }),
    );
    expect(deny).not.toContain("Read(//home/runner/work/_temp/**)");
    expect(deny).toContain("Read(//home/runner/work/_temp/_runner_file_commands/**)");
  });

  it("maps every secretDenyPath onto all four FS tools and the bash sandbox", () => {
    const path = "/var/lib/arkwarden/opencode";
    const settings = buildSettings({ secretDenyPaths: [path] });
    const deny = denyRules(settings);
    for (const tool of ["Read", "Grep", "Edit", "Glob"]) {
      expect(deny).toContain(`${tool}(${path}/**)`);
      expect(deny).toContain(`${tool}(/${path}/**)`);
    }
    const sandbox = settings.sandbox as { filesystem: { denyRead: string[] } };
    expect(sandbox.filesystem.denyRead).toEqual(["/proc", "/sys", path]);
  });

  it("denies every native write tool the engine's own files and the agent's config trees, in the managed layer", () => {
    // allowManagedPermissionRulesOnly makes the CLI ignore the flag-settings rules in CI, and the
    // PreToolUse write gate only restricts the guarded modes: the managed layer must carry this
    const tmpdir = "/home/runner/work/_temp/arkwarden-x";
    const deny = denyRules(
      buildManagedSettings({
        ctx: { tmpdir } as unknown as AgentRunContext,
        stopHookPath: `${tmpdir}/arkwarden-stop-hook.sh`,
        pretoolGateScriptPath: `${tmpdir}/arkwarden-pretool-gate.mjs`,
      }),
    );
    for (const tool of ["Write", "Edit", "MultiEdit", "NotebookEdit"]) {
      for (const file of [
        "arkwarden-stop-hook.sh",
        "arkwarden-pretool-gate.mjs",
        "arkwarden-claude-settings.json",
        "arkwarden-write-policy.json",
      ]) {
        expect(deny).toContain(`${tool}(/${tmpdir}/${file})`);
      }
      expect(deny).toContain(`${tool}(/${tmpdir}/.claude/**)`);
      expect(deny).toContain(`${tool}(/${tmpdir}/.config/opencode/**)`);
      expect(deny).toContain(`${tool}(/${tmpdir}/.claude.json)`);
      expect(deny).toContain(`${tool}(/${tmpdir}/pm-bin/**)`);
    }
  });

  it("denies writes to the runner's work directory (file commands, _actions, _tool)", () => {
    vi.stubEnv("RUNNER_TEMP", "/home/runner/work/_temp");
    const deny = denyRules(
      buildManagedSettings({
        ctx: { tmpdir: "/tmp/arkwarden-x" } as unknown as AgentRunContext,
        stopHookPath: null,
        pretoolGateScriptPath: "/tmp/arkwarden-x/arkwarden-pretool-gate.mjs",
      }),
    );
    for (const tool of ["Write", "Edit"]) {
      expect(deny).toContain(`${tool}(//home/runner/work/_actions/**)`);
      expect(deny).toContain(`${tool}(//home/runner/work/_tool/**)`);
    }
  });

  it("denies writes to a hosted runner's tool cache, which is not the `_tool` sibling", () => {
    vi.stubEnv("RUNNER_TEMP", "/home/runner/work/_temp");
    vi.stubEnv("RUNNER_TOOL_CACHE", "/opt/hostedtoolcache");
    const deny = denyRules(
      buildManagedSettings({
        ctx: { tmpdir: "/tmp/arkwarden-x" } as unknown as AgentRunContext,
        stopHookPath: null,
        pretoolGateScriptPath: "/tmp/arkwarden-x/arkwarden-pretool-gate.mjs",
      }),
    );
    for (const tool of ["Write", "Edit"]) {
      expect(deny).toContain(`${tool}(//opt/hostedtoolcache/**)`);
    }
  });

  it("denies every native tool the git askpass server's private directory, in the managed layer", () => {
    const tmpdir = "/tmp/arkwarden-x";
    const managed = denyRules(
      buildManagedSettings({
        ctx: { tmpdir } as unknown as AgentRunContext,
        stopHookPath: null,
        pretoolGateScriptPath: `${tmpdir}/arkwarden-pretool-gate.mjs`,
      }),
    );
    for (const tool of ["Read", "Grep", "Glob", "Write", "Edit"]) {
      expect(managed).toContain(`${tool}(/${tmpdir}/${ASKPASS_DIR_PREFIX}*/**)`);
    }
    expect(managed).toEqual(
      expect.arrayContaining(harnessPrivateDirDenyClaude(tmpdir, ASKPASS_DIR_PREFIX)),
    );
  });

  it("leaves the agent's own files in the temp dir writable", () => {
    const tmpdir = "/home/runner/work/_temp/arkwarden-x";
    const deny = denyRules(
      buildManagedSettings({
        ctx: { tmpdir } as unknown as AgentRunContext,
        stopHookPath: null,
        pretoolGateScriptPath: `${tmpdir}/arkwarden-pretool-gate.mjs`,
      }),
    );
    // a prefix rule such as `arkwarden-*` would take the summary with it
    expect(deny.filter((rule) => rule.includes("arkwarden-*"))).toEqual([]);
    expect(deny.filter((rule) => rule.includes("arkwarden-summary.md"))).toEqual([]);
  });

  it("locks managed-only permission rules and hooks", () => {
    const settings = buildSettings();
    expect(settings.allowManagedPermissionRulesOnly).toBe(true);
    expect(settings.allowManagedHooksOnly).toBe(true);
  });

  it("registers the PreToolUse gate against arkwarden MCP tools and native writes", () => {
    const settings = buildSettings();
    const hooks = settings.hooks as {
      PreToolUse: Array<{
        matcher: string;
        hooks: Array<{ type: string; command: string }>;
      }>;
      Stop?: unknown;
    };
    // three matchers: the subagent deny over MCP tools, the web-fetch host
    // allow-list over WebFetch, and the write-path gate over the native write
    // tools. all must survive into managed settings — the write gate is what
    // enforces allowed_paths/protected_paths at write time rather than only at
    // push time.
    expect(hooks.PreToolUse).toHaveLength(3);
    const matchers = hooks.PreToolUse.map((h) => h.matcher);
    expect(matchers).toContain("^mcp__arkwarden__");
    expect(matchers).toContain("^WebFetch$");
    expect(matchers).toContain(`^(${CLAUDE_WRITE_TOOL_NAMES.join("|")})$`);
    for (const entry of hooks.PreToolUse) {
      expect(entry.hooks[0]?.command).toContain("arkwarden-pretool-gate.mjs");
      // run with the interpreter that runs this action, by absolute path: a bare `node`
      // is looked up on a PATH a workflow may have pointed into the checkout
      const command = entry.hooks[0]?.command ?? "";
      expect(command.startsWith(`${JSON.stringify(process.execPath)} -e `)).toBe(true);
      expect(command.endsWith(' "/tmp/run/arkwarden-pretool-gate.mjs"')).toBe(true);
    }
    expect(hooks.Stop).toBeUndefined();
  });

  it("layers the Stop hook in when a stop hook path is provided", () => {
    const settings = buildSettings({
      stopHookPath: "/tmp/run/arkwarden-stop-hook.sh",
    });
    const hooks = settings.hooks as {
      Stop: Array<{ hooks: Array<{ type: string; command: string }> }>;
    };
    expect(hooks.Stop).toEqual([
      {
        hooks: [{ type: "command", command: "/tmp/run/arkwarden-stop-hook.sh" }],
      },
    ]);
  });
});

describe("buildAgentsJson", () => {
  it("defines the reviewer subagent on the cheaper sibling model", () => {
    const agents = JSON.parse(buildAgentsJson()) as Record<
      string,
      { description: string; prompt: string; model: string }
    >;
    const reviewer = agents[REVIEWER_AGENT_NAME];
    expect(reviewer).toBeDefined();
    expect(reviewer?.model).toBe("claude-sonnet-5-5");
    expect(reviewer?.description).toContain("Read-only");
    expect(reviewer?.prompt.length ?? 0).toBeGreaterThan(0);
  });

  it("omits the bare model id on Bedrock/Vertex routes so the provider can't reject it", () => {
    for (const route of [
      { isBedrock: true, isVertex: false },
      { isBedrock: false, isVertex: true },
    ]) {
      const agents = JSON.parse(buildAgentsJson(route)) as Record<string, { model?: string }>;
      expect(agents[REVIEWER_AGENT_NAME]?.model).toBeUndefined();
    }
    const direct = JSON.parse(buildAgentsJson({ isBedrock: false, isVertex: false })) as Record<
      string,
      { model?: string }
    >;
    expect(direct[REVIEWER_AGENT_NAME]?.model).toBe("claude-sonnet-5-5");
  });
});

describe("buildAgentsJson on the managed route with a gateway-only model", () => {
  it("omits the Claude model id, so the lens inherits the one model a gateway token serves", () => {
    const agents = JSON.parse(
      buildAgentsJson({ isBedrock: false, isVertex: false, isGateway: true }),
    ) as Record<string, { model?: string }>;
    expect(agents[REVIEWER_AGENT_NAME]?.model).toBeUndefined();
  });

  it("keeps the Sonnet downshift when there is no gateway model", () => {
    const agents = JSON.parse(
      buildAgentsJson({ isBedrock: false, isVertex: false, isGateway: false }),
    ) as Record<string, { model?: string }>;
    expect(agents[REVIEWER_AGENT_NAME]?.model).toBe("claude-sonnet-5-5");
  });
});

describe("stripProviderPrefix", () => {
  it("strips the provider segment from a provider/model specifier", () => {
    expect(stripProviderPrefix("anthropic/claude-opus-4-6")).toBe("claude-opus-4-6");
  });

  it("only strips up to the first slash", () => {
    expect(stripProviderPrefix("openrouter/moonshotai/kimi-k2.6")).toBe("moonshotai/kimi-k2.6");
  });

  it("leaves bare model names and leading-slash specifiers unchanged", () => {
    expect(stripProviderPrefix("claude-opus-4-6")).toBe("claude-opus-4-6");
    expect(stripProviderPrefix("/weird")).toBe("/weird");
  });
});

describe("buildStopHookScript", () => {
  it("reads the gate URL/token from env and emits a block decision", () => {
    const script = buildStopHookScript();
    expect(script.startsWith("#!/usr/bin/bash\n")).toBe(true);
    expect(script).toContain("ARKWARDEN_GATE_URL");
    expect(script).toContain("ARKWARDEN_GATE_TOKEN");
    expect(script).toContain('{decision: "block", reason: $reason}');
    // absent gate URL must disable the hook (non-CI local dev path).
    expect(script).toContain('if [ -z "$url" ]; then exit 0; fi');
  });

  it("degrades loudly instead of dying under set -e when jq is unusable", () => {
    // a missing jq (or an unparseable gate response) previously aborted the
    // pipeline as an unexplained exit 1 — a silent allow. both paths must
    // fall back to allowing the stop WITH a stderr note.
    const script = buildStopHookScript();
    expect(script).toContain('if [ ! -x "$jq" ]');
    expect(script).toContain("jq not found — allowing stop");
    expect(script).toContain("unparseable gate response — allowing stop");
  });
});

describe("buildStopHookScript: the programs it runs", () => {
  it("names bash, jq and curl by absolute path, never through PATH", () => {
    const script = buildStopHookScript();
    expect(script).toContain("jq='/usr/bin/jq'");
    expect(script).toContain("curl='/usr/bin/curl'");
    expect(script).not.toContain("env bash");
    // every use of either program goes through the variable
    expect(script).not.toMatch(/(^|[|(\s])jq\s+-/m);
    expect(script).not.toMatch(/(^|[|(\s])curl\s+-/m);
  });
});

describe("isRetryableApiStatus", () => {
  it("retries rate limits and upstream 5xx (including 529 overloaded)", () => {
    expect(isRetryableApiStatus(429)).toBe(true);
    expect(isRetryableApiStatus(500)).toBe(true);
    // 502 is what the managed model proxy returns for every upstream Bedrock
    // failure, throttle included. Stated explicitly because it is the status a
    // managed run actually sees, and because when the proxy learns to map
    // throttles to 429 the retry behaviour must not change — both are retryable,
    // so the mapping is a diagnosis improvement, not a control-flow change.
    expect(isRetryableApiStatus(502)).toBe(true);
    expect(isRetryableApiStatus(503)).toBe(true);
    expect(isRetryableApiStatus(529)).toBe(true);
  });

  it("does not retry deterministic or absent statuses", () => {
    expect(isRetryableApiStatus(400)).toBe(false);
    expect(isRetryableApiStatus(401)).toBe(false);
    expect(isRetryableApiStatus(403)).toBe(false);
    expect(isRetryableApiStatus(null)).toBe(false);
    expect(isRetryableApiStatus(undefined)).toBe(false);
  });
});

describe("tailLines", () => {
  it("returns short text unchanged", () => {
    expect(tailLines("hello\nworld", 100)).toBe("hello\nworld");
  });

  it("drops the partial first line from the capped tail", () => {
    expect(tailLines("aaaa\nbbbb\ncccc", 9)).toBe("cccc");
  });

  it("returns the raw tail when no newline falls inside the window", () => {
    expect(tailLines("abcdefghij", 5)).toBe("fghij");
  });

  it("returns the raw tail when the only newline is at the window start", () => {
    expect(tailLines("aaa\nbcdef", 6)).toBe("\nbcdef");
  });
});

// ── runner + agent harness ──────────────────────────────────────────────────────

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** one NDJSON line. */
function line(event: unknown): string {
  return `${JSON.stringify(event)}\n`;
}

interface SpawnScript {
  stdout?: string[];
  stderr?: string[];
  exitCode?: number;
  reject?: Error;
}

/** drive the spawn fake: feed scripted stdout/stderr chunks, then exit. */
function scriptSpawn(script: SpawnScript): void {
  spawnMock.mockImplementation(async (options: SpawnOptions) => {
    for (const chunk of script.stdout ?? []) {
      await Promise.resolve(options.onStdout?.(chunk));
    }
    for (const chunk of script.stderr ?? []) {
      options.onStderr?.(chunk);
    }
    if (script.reject) throw script.reject;
    return {
      stdout: "",
      stderr: "",
      exitCode: script.exitCode ?? 0,
      durationMs: 5,
    };
  });
}

/** queue a script for ONE spawn invocation — sequenced calls consume in order. */
function scriptSpawnOnce(script: SpawnScript): void {
  spawnMock.mockImplementationOnce(async (options: SpawnOptions) => {
    for (const chunk of script.stdout ?? []) {
      await Promise.resolve(options.onStdout?.(chunk));
    }
    for (const chunk of script.stderr ?? []) {
      options.onStderr?.(chunk);
    }
    if (script.reject) throw script.reject;
    return {
      stdout: "",
      stderr: "",
      exitCode: script.exitCode ?? 0,
      durationMs: 5,
    };
  });
}

function lastSpawnOptions(): SpawnOptions {
  const call = spawnMock.mock.calls.at(-1);
  if (!call) throw new Error("spawn was never called");
  return call[0];
}

function makeTodoTracker(): TodoTracker & {
  update: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  flush: ReturnType<typeof vi.fn>;
} {
  return {
    enabled: true,
    update: vi.fn(),
    cancel: vi.fn(),
    flush: vi.fn(async () => {}),
  } as unknown as TodoTracker & {
    update: ReturnType<typeof vi.fn>;
    cancel: ReturnType<typeof vi.fn>;
    flush: ReturnType<typeof vi.fn>;
  };
}

function runParams(overrides?: {
  todoTracker?: TodoTracker;
  onToolUse?: (event: { toolName: string; input: unknown }) => void;
  onToolResult?: (event: { toolName: string; input: unknown; output: string }) => void;
}) {
  return {
    label: PRODUCT_NAME,
    cmd: "/fake/bin/claude.exe",
    args: ["--output-format", "stream-json"],
    cwd: process.cwd(),
    env: {},
    todoTracker: overrides?.todoTracker,
    onToolUse: overrides?.onToolUse,
    onToolResult: overrides?.onToolResult,
  };
}

const successResultEvent = {
  type: "result",
  subtype: "success",
  session_id: "ses_1",
  num_turns: 3,
  total_cost_usd: 0.42,
  usage: {
    input_tokens: 10,
    output_tokens: 20,
    cache_read_input_tokens: 30,
    cache_creation_input_tokens: 40,
  },
  result: "final answer",
};

describe("runClaude", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("refuses a prompt over the per-argument limit with a clear error instead of spawning", async () => {
    if (process.platform !== "linux") return;
    const result = await runClaude({
      ...runParams(),
      args: ["-p", "x".repeat(MAX_ARGV_ELEMENT_BYTES + 1)],
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("command-line argument");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("finds an oversized argument by byte length, not character count", () => {
    expect(findOversizedArg(["-p", "short"])).toBeUndefined();
    // each "é" is two bytes in UTF-8
    expect(findOversizedArg(["-p", "é".repeat(10)], 19)).toEqual({ index: 1, bytes: 20 });
    expect(findOversizedArg(["-p", "é".repeat(10)], 20)).toBeUndefined();
  });

  it("parses the NDJSON stream into output, usage, and session id", async () => {
    scriptSpawn({
      stdout: [
        line({
          type: "system",
          subtype: "init",
          session_id: "ses_1",
          parent_tool_use_id: null,
        }),
        line({
          type: "assistant",
          session_id: "ses_1",
          parent_tool_use_id: null,
          message: { content: [{ type: "text", text: "working on it" }] },
        }),
        line(successResultEvent),
      ],
    });

    const result = await runClaude(runParams());

    expect(result.success).toBe(true);
    expect(result.output).toBe("final answer");
    expect(result.sessionId).toBe("ses_1");
    expect(result.usage).toEqual({
      agent: "claude",
      inputTokens: 80, // input + cacheRead + cacheWrite
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheWriteTokens: 40,
      costUsd: 0.42,
    });
  });

  it("reassembles events split across stdout chunks", async () => {
    const whole = line(successResultEvent);
    scriptSpawn({ stdout: [whole.slice(0, 25), whole.slice(25)] });

    const result = await runClaude(runParams());

    expect(result.success).toBe(true);
    expect(result.output).toBe("final answer");
  });

  it("forwards tool_use to onToolUse and keeps subagent text out of the final output", async () => {
    const onToolUse = vi.fn();
    scriptSpawn({
      stdout: [
        line({
          type: "assistant",
          session_id: "ses_1",
          parent_tool_use_id: null,
          message: { content: [{ type: "text", text: "orchestrator answer" }] },
        }),
        line({
          type: "assistant",
          session_id: "ses_1",
          parent_tool_use_id: null,
          message: {
            content: [
              {
                type: "tool_use",
                id: "tu_1",
                name: "mcp__arkwarden__shell",
                input: { command: "ls" },
              },
              {
                type: "tool_use",
                id: "tu_task",
                name: "Task",
                input: {
                  description: "security lens",
                  subagent_type: REVIEWER_AGENT_NAME,
                },
              },
            ],
          },
        }),
        // subagent events carry parent_tool_use_id of the dispatching tool_use.
        line({
          type: "assistant",
          session_id: "ses_1",
          parent_tool_use_id: "tu_task",
          message: {
            content: [{ type: "text", text: "subagent report-back" }],
          },
        }),
        line({
          type: "user",
          session_id: "ses_1",
          parent_tool_use_id: null,
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "tu_1",
                content: "file-a\nfile-b",
              },
              {
                type: "tool_result",
                tool_use_id: "tu_task",
                content: [{ type: "text", text: "lens done" }, "raw string", { other: 1 }],
                is_error: true,
              },
            ],
          },
        }),
        line({ type: "result", subtype: "success", session_id: "ses_1" }),
      ],
    });

    const result = await runClaude(runParams({ onToolUse }));

    expect(result.success).toBe(true);
    // subagent text must not clobber the orchestrator's final answer.
    expect(result.output).toBe("orchestrator answer");
    expect(onToolUse).toHaveBeenCalledTimes(2);
    expect(onToolUse).toHaveBeenCalledWith({
      toolName: "mcp__arkwarden__shell",
      input: { command: "ls" },
    });
  });

  it("forwards each successful orchestrator tool result with the input that produced it", async () => {
    const onToolResult = vi.fn();
    const toolUse = (id: string, parent: string | null, command: string) =>
      line({
        type: "assistant",
        session_id: "ses_1",
        parent_tool_use_id: parent,
        message: {
          content: [{ type: "tool_use", id, name: "mcp__arkwarden__shell", input: { command } }],
        },
      });
    const toolResult = (id: string, parent: string | null, content: string, isError?: boolean) =>
      line({
        type: "user",
        session_id: "ses_1",
        parent_tool_use_id: parent,
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: id,
              content,
              ...(isError ? { is_error: true } : {}),
            },
          ],
        },
      });
    scriptSpawn({
      stdout: [
        toolUse("tu_ok", null, "cat pr.diff"),
        toolResult("tu_ok", null, "1|+a"),
        toolUse("tu_err", null, "cat missing.diff"),
        toolResult("tu_err", null, "no such file", true),
      ],
    });

    await runClaude(runParams({ onToolResult }));

    expect(onToolResult).toHaveBeenCalledTimes(1);
    expect(onToolResult).toHaveBeenCalledWith({
      toolName: "mcp__arkwarden__shell",
      input: { command: "cat pr.diff" },
      output: "1|+a",
    });
  });

  for (const named of [false, true]) {
    it(`${named ? "logs" : "keeps out of the info log"} a tool error's message and a call's input (transcript named: ${named})`, async () => {
      setTranscriptNamed(named);
      const info = vi.spyOn(log, "info");
      scriptSpawn({
        stdout: [
          line({
            type: "assistant",
            session_id: "ses_1",
            parent_tool_use_id: null,
            message: {
              content: [
                {
                  type: "tool_use",
                  id: "tu_err",
                  name: "mcp__arkwarden__read_file",
                  input: { path: "modules/iam/main.tf" },
                },
              ],
            },
          }),
          line({
            type: "user",
            session_id: "ses_1",
            parent_tool_use_id: null,
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tu_err",
                  content: "aws_iam_policy.admin: no such resource",
                  is_error: true,
                },
              ],
            },
          }),
        ],
      });
      try {
        await runClaude(runParams());
        const text = info.mock.calls.map((c) => String(c[0])).join("\n");
        expect(text.includes("modules/iam/main.tf")).toBe(named);
        expect(text.includes("aws_iam_policy.admin")).toBe(named);
        expect(text).toContain(
          named ? "» tool error: aws_iam_policy.admin" : "» tool error (mcp__arkwarden__read_file)",
        );
      } finally {
        info.mockRestore();
        setTranscriptNamed(false);
      }
    });
  }

  it("stops the CLI once its arkwarden tool server stays lost", async () => {
    let now = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const call = (id: string) =>
      line({
        type: "assistant",
        session_id: "ses_1",
        parent_tool_use_id: null,
        message: {
          content: [{ type: "tool_use", id, name: "mcp__arkwarden__git", input: {} }],
        },
      });
    const lostResult = (id: string) =>
      line({
        type: "user",
        session_id: "ses_1",
        parent_tool_use_id: null,
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: id,
              content: 'MCP server "arkwarden" is not connected',
              is_error: true,
            },
          ],
        },
      });
    spawnMock.mockImplementationOnce(async (options: SpawnOptions) => {
      for (const id of ["tu_1", "tu_2", "tu_3", "tu_4"]) {
        await options.onStdout?.(call(id));
        await options.onStdout?.(lostResult(id));
        now += 20_000;
        // what the real spawn does on abort: kill the group, reject with the reason
        if (options.abortSignal?.aborted) throw options.abortSignal.reason;
      }
      return { stdout: "", stderr: "", exitCode: 0, durationMs: 5 };
    });

    const result = await runClaude(runParams());

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/lost the arkwarden tool server: 3 calls in a row over 40s/);
    expect(result.stopReason).toBeUndefined();
    clock.mockRestore();
  });

  describe("call cap (max_llm_calls)", () => {
    /** one assistant message that reports usage: one model call on the stream. */
    const modelCall = (id: string, parent: string | null = null) =>
      line({
        type: "assistant",
        session_id: "ses_1",
        parent_tool_use_id: parent,
        message: {
          id,
          content: [{ type: "text", text: `turn ${id}` }],
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      });

    /** what the real spawn does on abort: reject with the reason once the signal fires. */
    function scriptAbortAware(chunks: string[]): { chunksFed: () => number } {
      let fed = 0;
      spawnMock.mockImplementationOnce(async (options: SpawnOptions) => {
        for (const chunk of chunks) {
          await options.onStdout?.(chunk);
          fed += 1;
          if (options.abortSignal?.aborted) throw options.abortSignal.reason;
        }
        return { stdout: "", stderr: "", exitCode: 0, durationMs: 5 };
      });
      return { chunksFed: () => fed };
    }

    it("stops the run cleanly when the cap is reached, as a quota-like stop with its own reason", async () => {
      const feed = scriptAbortAware([
        modelCall("m1"),
        modelCall("m2"),
        modelCall("m3"),
        modelCall("m4"),
        line(successResultEvent),
      ]);
      const infoSpy = vi.spyOn(log, "info");

      const result = await runClaude({ ...runParams(), callCap: createCallCap(3) });

      expect(result.success).toBe(false);
      expect(result.stopReason).toBe("call_cap");
      expect(result.error).toContain("model-call cap reached: 3 of 3 model calls");
      // the third message reached the cap and the spawn was aborted there
      expect(feed.chunksFed()).toBe(3);
      expect(infoSpy.mock.calls.map((c) => String(c[0])).join("\n")).toMatch(
        /» .* stopped after [\d.]+s: run model-call cap reached/,
      );
      infoSpy.mockRestore();
    });

    it("counts a subagent's messages too, and a repeated message once", async () => {
      scriptAbortAware([
        modelCall("m1"),
        modelCall("m2", "tu_task"),
        modelCall("m2", "tu_task"), // the same message reported again
        modelCall("m3"),
        line(successResultEvent),
      ]);
      const cap = createCallCap(100);

      const result = await runClaude({ ...runParams(), callCap: cap });

      expect(result.success).toBe(true);
      expect(cap.used()).toBe(3);
    });

    it("does not count the terminal result event as a call", async () => {
      scriptSpawn({ stdout: [modelCall("m1"), line(successResultEvent)] });
      const cap = createCallCap(2);

      const result = await runClaude({ ...runParams(), callCap: cap });

      expect(result.success).toBe(true);
      expect(cap.used()).toBe(1);
    });

    it("does not stop a run that stays under the cap", async () => {
      scriptSpawn({ stdout: [modelCall("m1"), modelCall("m2"), line(successResultEvent)] });

      const result = await runClaude({ ...runParams(), callCap: createCallCap(3) });

      expect(result.success).toBe(true);
      expect(result.stopReason).toBeUndefined();
    });

    it("does not cap a run when none is set", async () => {
      const calls = Array.from({ length: 200 }, (_, i) => modelCall(`m${i}`));
      scriptSpawn({ stdout: [...calls, line(successResultEvent)] });

      const result = await runClaude(runParams());

      expect(result.success).toBe(true);
      expect(result.stopReason).toBeUndefined();
    });
  });

  it("tracks orchestrator TodoWrite, ignores subagent todos, and flushes on success", async () => {
    const todoTracker = makeTodoTracker();
    const todos = { todos: [{ content: "step", status: "pending" }] };
    scriptSpawn({
      stdout: [
        line({
          type: "assistant",
          session_id: "ses_1",
          parent_tool_use_id: null,
          message: {
            content: [
              {
                type: "tool_use",
                id: "tu_task",
                name: "Agent",
                input: { description: "lens" },
              },
              { type: "tool_use", id: "tu_2", name: "TodoWrite", input: todos },
            ],
          },
        }),
        line({
          type: "assistant",
          session_id: "ses_1",
          parent_tool_use_id: "tu_task",
          message: {
            content: [{ type: "tool_use", id: "tu_3", name: "TodoWrite", input: todos }],
          },
        }),
        line({ type: "result", subtype: "success", session_id: "ses_1" }),
      ],
    });

    const result = await runClaude(runParams({ todoTracker }));

    expect(result.success).toBe(true);
    expect(todoTracker.update).toHaveBeenCalledTimes(1);
    expect(todoTracker.update).toHaveBeenCalledWith(todos);
    expect(todoTracker.flush).toHaveBeenCalledTimes(1);
    expect(todoTracker.cancel).not.toHaveBeenCalled();
  });

  it("cancels todo tracking when the agent calls report_progress", async () => {
    const todoTracker = makeTodoTracker();
    scriptSpawn({
      stdout: [
        line({
          type: "assistant",
          session_id: "ses_1",
          parent_tool_use_id: null,
          message: {
            content: [
              {
                type: "tool_use",
                id: "tu_1",
                name: "mcp__arkwarden__report_progress",
                input: {},
              },
            ],
          },
        }),
      ],
    });

    await runClaude(runParams({ todoTracker }));

    expect(todoTracker.cancel).toHaveBeenCalled();
  });

  it("fails an exit 0 that never reported a result, but still keeps the usage it saw", async () => {
    scriptSpawn({
      stdout: [
        line({
          type: "assistant",
          session_id: "ses_1",
          parent_tool_use_id: null,
          message: {
            content: [{ type: "text", text: "partial" }],
            usage: {
              input_tokens: 5,
              output_tokens: 7,
              cache_read_input_tokens: 11,
              cache_creation_input_tokens: 13,
            },
          },
        }),
      ],
    });

    const result = await runClaude(runParams());

    expect(result.success).toBe(false);
    expect(result.error).toBe("Claude CLI exited 0 without reporting a result");
    expect(result.output).toBe("partial");
    expect(result.usage).toEqual({
      agent: "claude",
      inputTokens: 29,
      outputTokens: 7,
      cacheReadTokens: 11,
      cacheWriteTokens: 13,
      costUsd: undefined,
    });
  });

  it("fails an exit 0 that produced no events at all", async () => {
    scriptSpawn({ stdout: [] });

    const result = await runClaude(runParams());

    expect(result.success).toBe(false);
    expect(result.error).toBe("Claude CLI exited 0 without reporting a result");
  });

  it("classifies a synthetic-stop result (is_error + subtype success) as a failure", async () => {
    scriptSpawn({
      stdout: [
        line({
          type: "result",
          subtype: "success",
          is_error: true,
          api_error_status: 401,
          result: "OAuth token revoked",
          session_id: "ses_1",
        }),
      ],
    });

    const result = await runClaude(runParams());

    expect(result.success).toBe(false);
    expect(result.error).toBe("OAuth token revoked");
    expect(result.sessionId).toBe("ses_1");
    // a 401 is deterministic — resuming would replay the same failure.
    expect(result.retryableTransient).toBe(false);
  });

  it("synthesizes a message when the synthetic-stop result carries no text", async () => {
    scriptSpawn({
      stdout: [
        line({
          type: "result",
          subtype: "success",
          is_error: true,
          api_error_status: 529,
        }),
      ],
    });

    const result = await runClaude(runParams());

    expect(result.success).toBe(false);
    expect(result.error).toContain("api_error_status=529");
    // 529 (overloaded) is transient — the session is worth a --resume retry.
    expect(result.retryableTransient).toBe(true);
  });

  it("fails on error_max_turns and surfaces the errors payload", async () => {
    const todoTracker = makeTodoTracker();
    scriptSpawn({
      stdout: [
        line({
          type: "result",
          subtype: "error_max_turns",
          errors: ["hit the turn ceiling"],
        }),
      ],
    });

    const result = await runClaude(runParams({ todoTracker }));

    expect(result.success).toBe(false);
    expect(result.error).toBe("hit the turn ceiling");
    // exit code was 0, so the tracker still flushes (result gating happens upstream)
    expect(todoTracker.flush).toHaveBeenCalled();
  });

  it("fails on error_during_execution and falls back to the subtype when errors are empty", async () => {
    scriptSpawn({
      stdout: [line({ type: "result", subtype: "error_during_execution" })],
    });

    const result = await runClaude(runParams());

    expect(result.success).toBe(false);
    expect(result.error).toBe("result subtype: error_during_execution");
  });

  it("fails on any other error_* subtype", async () => {
    scriptSpawn({
      stdout: [
        line({
          type: "result",
          subtype: "error_quota",
          errors: ["quota exceeded"],
        }),
      ],
    });

    const result = await runClaude(runParams());

    expect(result.success).toBe(false);
    expect(result.error).toBe("quota exceeded");
  });

  it("survives unknown event types and handler throws", async () => {
    scriptSpawn({
      stdout: [
        line({ type: "banana", session_id: "ses_1" }),
        // message.content is a number — the assistant handler throws, gets caught.
        line({
          type: "assistant",
          session_id: "ses_1",
          message: { content: 42 },
        }),
        // unknown non-error result subtype is logged but not fatal.
        line({ type: "result", subtype: "checkpoint" }),
        line(successResultEvent),
      ],
    });

    const result = await runClaude(runParams());

    expect(result.success).toBe(true);
    expect(result.output).toBe("final answer");
  });

  it("prefers stderr over the NDJSON tail on a non-zero exit", async () => {
    const todoTracker = makeTodoTracker();
    scriptSpawn({
      stdout: [line({ type: "system", subtype: "init", session_id: "ses_1" })],
      stderr: ['API error: {"status": 429, "message": "rate limited"}'],
      exitCode: 1,
    });

    const result = await runClaude(runParams({ todoTracker }));

    expect(result.success).toBe(false);
    expect(result.error).toBe('API error: {"status": 429, "message": "rate limited"}');
    expect(todoTracker.cancel).toHaveBeenCalled();
    expect(todoTracker.flush).not.toHaveBeenCalled();
  });

  it("prefers human-readable non-JSON stdout chrome over the NDJSON tail on exit 1", async () => {
    scriptSpawn({
      stdout: [
        line({ type: "system", subtype: "init", session_id: "ses_1" }),
        "You have exceeded your usage quota for today\n",
      ],
      exitCode: 1,
    });

    const result = await runClaude(runParams());

    expect(result.success).toBe(false);
    expect(result.error).toBe("You have exceeded your usage quota for today");
  });

  it("prefers the structured result error over everything else on exit 1", async () => {
    scriptSpawn({
      stdout: [
        line({
          type: "result",
          subtype: "success",
          is_error: true,
          api_error_status: 401,
          result: "invalid x-api-key",
        }),
      ],
      stderr: ["noisy stderr"],
      exitCode: 1,
    });

    const result = await runClaude(runParams());

    expect(result.success).toBe(false);
    expect(result.error).toBe("invalid x-api-key");
  });

  it("reports an unknown error when a non-zero exit produced no output at all", async () => {
    scriptSpawn({ exitCode: 7 });

    const result = await runClaude(runParams());

    expect(result.success).toBe(false);
    expect(result.error).toContain("unknown error - no output from Claude CLI");
  });

  it("classifies a zero-event run with a provider stderr error", async () => {
    scriptSpawn({
      stderr: ["Your credit balance is too low to access the Anthropic API"],
      exitCode: 0,
    });

    const result = await runClaude(runParams());

    expect(result.success).toBe(false);
    expect(result.error).toBe("provider error: provider billing exhausted");
  });

  it("converts a SpawnTimeoutError into a diagnosed failure result", async () => {
    const todoTracker = makeTodoTracker();
    scriptSpawn({
      stdout: [
        line({
          type: "assistant",
          session_id: "ses_1",
          message: { content: [{ type: "text", text: "got this far" }] },
        }),
      ],
      reject: new SpawnTimeoutError(
        "activity timeout: no output for 900s",
        SPAWN_ACTIVITY_TIMEOUT_CODE,
      ),
    });

    const result = await runClaude(runParams({ todoTracker }));

    expect(result.success).toBe(false);
    expect(result.error).toContain("activity timeout: no output for 900s");
    expect(result.error).toContain("1 events were processed before the hang");
    expect(result.output).toBe("got this far");
    expect(todoTracker.cancel).toHaveBeenCalled();
  });

  it("names the CLI's reported reset time on a rate-limited stall", async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 5430;
    scriptSpawn({
      stdout: [
        line({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt } }),
      ],
      stderr: ["429 rate limit reached, resets in 4h"],
      reject: new SpawnTimeoutError(
        "activity timeout: no output for 900s",
        SPAWN_ACTIVITY_TIMEOUT_CODE,
      ),
    });

    const result = await runClaude(runParams());

    expect(result.error).toContain("likely cause: rate limited (resets in 1h 30m)");
  });

  it("ignores a rate_limit_event for a window that is still open", async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 5430;
    scriptSpawn({
      stdout: [
        line({ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt } }),
      ],
      stderr: ["429 rate limit reached"],
      reject: new SpawnTimeoutError(
        "activity timeout: no output for 900s",
        SPAWN_ACTIVITY_TIMEOUT_CODE,
      ),
    });

    const result = await runClaude(runParams());

    expect(result.error).toContain("likely cause: rate limited");
    expect(result.error).not.toContain("resets in");
  });

  it("classifies an autocompact loop reported in the result event as a context-window failure", async () => {
    scriptSpawn({
      stdout: [
        line({
          type: "result",
          subtype: "success",
          is_error: true,
          result:
            "Autocompact is thrashing: the context refilled to the limit within 3 turns of the previous compact, 3 times in a row",
        }),
      ],
      reject: new SpawnTimeoutError(
        "activity timeout: no output for 900s",
        SPAWN_ACTIVITY_TIMEOUT_CODE,
      ),
    });

    const result = await runClaude(runParams());

    expect(result.error).toContain("likely cause: context window exceeded (autocompact thrashing)");
  });

  it("diagnoses a zero-event hang as a possible API-reachability problem", async () => {
    scriptSpawn({
      reject: new SpawnTimeoutError(
        "activity timeout: no output for 900s",
        SPAWN_ACTIVITY_TIMEOUT_CODE,
      ),
    });

    const result = await runClaude(runParams());

    expect(result.success).toBe(false);
    expect(result.error).toContain("0 stdout events");
  });
});

describe("claude.run", () => {
  let gateDispose: ReturnType<typeof vi.fn<() => Promise<void>>>;

  function makeRunCtx(overrides?: Partial<AgentRunContext>): AgentRunContext {
    const dir = mkdtempSync(join(tmpdir(), "arkwarden-claude-run-"));
    tempDirs.push(dir);
    const ctx = {
      payload: {},
      resolvedModel: "anthropic/claude-opus-4-6",
      mcpServerUrl: "http://127.0.0.1:7777/mcp",
      mcpServerToken: "test-mcp-token",
      tmpdir: dir,
      instructions: {
        full: "fix the bug",
        system: "",
        user: "",
        eventInstructions: "",
        event: "",
        runtime: "",
      },
      toolState: {} as unknown as ToolState,
      apiToken: "",
      ...overrides,
    };
    return ctx as unknown as AgentRunContext;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    // installManagedSettings shells out to sudo when CI === "true" — keep it off.
    vi.stubEnv("CI", "false");
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", undefined);
    vi.stubEnv("BEDROCK_MODEL_ID", undefined);
    vi.stubEnv("VERTEX_MODEL_ID", undefined);
    gateDispose = vi.fn(async () => {});
    startGateServerMock.mockResolvedValue({
      url: "http://127.0.0.1:9999/gates",
      token: "gate-token",
      [Symbol.asyncDispose]: gateDispose,
    });
    scriptSpawn({ stdout: [line(successResultEvent)] });
  });

  describe("gateway-only models", () => {
    afterEach(() => resetManagedProxySession());

    async function engageManagedRoute(model: string): Promise<void> {
      await applyManagedProxy({
        gate: {
          model: "opencode/big-pickle",
          effectiveSlug: "opencode/big-pickle",
          agent: claude,
          fallback: { from: model, to: "opencode/big-pickle" },
          warnings: [],
          validate: false,
        },
        plan: "payg",
        credential: "akw_x",
        resolveAgent: () => claude,
        slug: model,
        mint: async () => ({
          ok: true,
          token: "tmpx_t",
          endpoint: "https://proxy",
          ...(model.startsWith("anthropic/") ? {} : { model }),
        }),
      });
    }

    it("names the full id on every request path and lets the lens inherit it, on the managed route", async () => {
      await engageManagedRoute("openai/gpt-6.3-astra");
      await claude.run(makeRunCtx({ resolvedModel: "openai/gpt-6.3-astra" }));

      const opts = lastSpawnOptions();
      const args = opts.args;
      expect(args[args.indexOf("--model") + 1]).toBe("openai/gpt-6.3-astra");
      expect(opts.env?.ANTHROPIC_MODEL).toBe("openai/gpt-6.3-astra");
      expect(opts.env?.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("openai/gpt-6.3-astra");
      expect(opts.env?.ANTHROPIC_SMALL_FAST_MODEL).toBe("openai/gpt-6.3-astra");
      expect(opts.env?.CLAUDE_CODE_SUBAGENT_MODEL).toBe("openai/gpt-6.3-astra");
      expect(opts.env?.CLAUDE_CODE_SUBAGENT_MODEL_FORCE).toBe("1");
      expect(opts.env?.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe("1");
      expect(opts.env?.CLAUDE_CODE_DISABLE_STRUCTURED_OUTPUTS).toBe("1");
      expect(opts.env?.CLAUDE_CODE_DISABLE_THINKING).toBe("1");
      // the Claude-only effort parameter is not asked for
      expect(args).not.toContain("--effort");
      const lens = JSON.parse(args[args.indexOf("--agents") + 1] ?? "{}") as Record<
        string,
        { model?: string }
      >;
      expect(lens[REVIEWER_AGENT_NAME]?.model).toBeUndefined();
    });

    it("keeps the Claude path as it was on the managed route (prefix stripped, Sonnet lens)", async () => {
      await engageManagedRoute("anthropic/claude-opus-5-5");
      await claude.run(makeRunCtx({ resolvedModel: "anthropic/claude-opus-5-5" }));

      const args = lastSpawnOptions().args;
      expect(args[args.indexOf("--model") + 1]).toBe("claude-opus-5-5");
      expect(args).toContain("--effort");
      expect(lastSpawnOptions().env?.CLAUDE_CODE_DISABLE_THINKING).toBeUndefined();
      const lens = JSON.parse(args[args.indexOf("--agents") + 1] ?? "{}") as Record<
        string,
        { model?: string }
      >;
      expect(lens[REVIEWER_AGENT_NAME]?.model).toBe("claude-sonnet-5-5");
    });

    it("BYOK is unchanged: with no managed session the prefix is stripped and the lens is Sonnet", async () => {
      await claude.run(makeRunCtx({ resolvedModel: "openai/gpt-6.3-astra" }));

      const args = lastSpawnOptions().args;
      expect(args[args.indexOf("--model") + 1]).toBe("gpt-6.3-astra");
      const lens = JSON.parse(args[args.indexOf("--agents") + 1] ?? "{}") as Record<
        string,
        { model?: string }
      >;
      expect(lens[REVIEWER_AGENT_NAME]?.model).toBe("claude-sonnet-5-5");
    });
  });

  it("assembles the CLI invocation: args, MCP config, gate env, and result passthrough", async () => {
    const ctx = makeRunCtx();
    const result = await claude.run(ctx);

    expect(result.success).toBe(true);
    expect(result.output).toBe("final answer");
    expect(installMock).toHaveBeenCalled();
    expect(installBundledSkillsMock).toHaveBeenCalledWith({ home: ctx.tmpdir });

    const opts = lastSpawnOptions();
    expect(opts.cmd).toBe("/fake/bin/claude.exe");
    expect(opts.cwd).toBe(process.cwd());

    const args = opts.args;
    expect(args.slice(0, 2)).toEqual(["--output-format", "stream-json"]);
    expect(args).toContain("--dangerously-skip-permissions");
    expect(args.at(-2)).toBe("-p");
    expect(args.at(-1)).toBe("fix the bug");

    // model is stripped of the provider prefix
    expect(args[args.indexOf("--model") + 1]).toBe("claude-opus-4-6");

    // disallowed exec tools ride --disallowedTools
    const disallowed = args[args.indexOf("--disallowedTools") + 1] ?? "";
    expect(disallowed.split(",").sort()).toEqual([...CLAUDE_EXEC_TOOL_DENY_RULES].sort());

    // --agents carries the reviewer definition
    const agentsJson = JSON.parse(args[args.indexOf("--agents") + 1] ?? "{}") as Record<
      string,
      unknown
    >;
    expect(agentsJson[REVIEWER_AGENT_NAME]).toBeDefined();

    // nothing from the checkout configures the CLI: only the engine's own MCP config is
    // loaded (a project .mcp.json is auto-approved in non-interactive mode and its stdio
    // server would start with the agent's environment), and only the user settings source,
    // which is the run's own HOME. Project and local settings carry env, apiKeyHelper and
    // statusLine commands that allowManagedHooksOnly does not cover.
    expect(args).toContain("--strict-mcp-config");
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("user");

    // MCP config written into the per-run tmpdir
    const mcpConfigPath = args[args.indexOf("--mcp-config") + 1] ?? "";
    expect(mcpConfigPath).toBe(join(ctx.tmpdir, ".claude", "mcp.json"));
    const mcpConfig = JSON.parse(readFileSync(mcpConfigPath, "utf-8")) as {
      mcpServers: Record<string, { type: string; url: string; headers?: Record<string, string> }>;
    };
    expect(mcpConfig.mcpServers.arkwarden).toEqual({
      type: "http",
      url: "http://127.0.0.1:7777/mcp",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal ${VAR} placeholder, resolved by Claude Code at runtime
      headers: { Authorization: "Bearer ${ARKWARDEN_MCP_TOKEN}" },
      timeout: 660_000,
      alwaysLoad: true,
    });

    // flag settings + pretool gate script + stop hook all land in tmpdir
    const settingsPath = args[args.indexOf("--settings") + 1] ?? "";
    expect(settingsPath).toBe(join(ctx.tmpdir, "arkwarden-claude-settings.json"));
    expect(existsSync(settingsPath)).toBe(true);
    expect(existsSync(join(ctx.tmpdir, "arkwarden-stop-hook.sh"))).toBe(true);

    // gate server env wiring + HOME redirect
    const env = opts.env ?? {};
    expect(env.ARKWARDEN_GATE_URL).toBe("http://127.0.0.1:9999/gates");
    expect(env.ARKWARDEN_GATE_TOKEN).toBe("gate-token");
    // the MCP bearer token is delivered via env so Claude Code can expand
    // ${ARKWARDEN_MCP_TOKEN} in the mcp.json Authorization header.
    expect(env.ARKWARDEN_MCP_TOKEN).toBe("test-mcp-token");
    expect(env.HOME).toBe(ctx.tmpdir);
    expect(env.PWD).toBe(process.cwd());
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();

    expect(gateDispose).toHaveBeenCalledTimes(1);
    expect(finalizeMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to the preferred Anthropic model and records it when no model resolved", async () => {
    const ctx = makeRunCtx({ resolvedModel: undefined });
    await claude.run(ctx);
    const preferred = modelAliases.find(
      (a) => a.provider === "anthropic" && a.preferred && !a.hidden && !a.fallback && !a.routing,
    )?.resolve;
    expect(preferred).toBeDefined();
    const args = lastSpawnOptions().args;
    expect(args[args.indexOf("--model") + 1]).toBe(preferred?.replace(/^anthropic\//, ""));
    expect(ctx.toolState.model).toBe(preferred);
  });

  const transientStopEvent = {
    type: "result",
    subtype: "success",
    is_error: true,
    api_error_status: 529,
    result: "upstream overloaded",
    session_id: "ses_fail",
  };

  it("resumes the session after a transient synthetic-stop failure", async () => {
    spawnMock.mockReset();
    scriptSpawnOnce({ stdout: [line(transientStopEvent)] });
    scriptSpawnOnce({ stdout: [line(successResultEvent)] });

    const result = await claude.run(makeRunCtx());

    expect(result.success).toBe(true);
    expect(result.output).toBe("final answer");
    expect(spawnMock).toHaveBeenCalledTimes(2);
    // `!` not `?.`: the assertion above guarantees a second call, and `?.`
    // followed by a member access only moves the TypeError one step later
    // while reading as if it were guarded (biome noUnsafeOptionalChaining).
    const retryArgs = (spawnMock.mock.calls[1]![0] as SpawnOptions).args;
    expect(retryArgs[retryArgs.indexOf("--resume") + 1]).toBe("ses_fail");
    expect(retryArgs.at(-2)).toBe("-p");
    expect(retryArgs.at(-1)).toBe(TRANSIENT_RESUME_PROMPT);
  });

  describe("a retry delay the CLI reports", () => {
    const MINUTE = 60_000;
    const rateLimited = (resetsInMs: number) => [
      line({
        type: "rate_limit_event",
        rate_limit_info: {
          status: "rejected",
          resetsAt: Math.ceil((Date.now() + resetsInMs) / 1000),
        },
      }),
      line({ ...transientStopEvent, api_error_status: 429, result: "rate limited" }),
    ];

    it("waits for the reset before resuming, rather than for the fixed backoff", async () => {
      spawnMock.mockReset();
      scriptSpawnOnce({ stdout: rateLimited(3 * MINUTE) });
      scriptSpawnOnce({ stdout: [line(successResultEvent)] });

      const result = await claude.run(makeRunCtx({ runEndsAtMs: Date.now() + 60 * MINUTE }));

      expect(result.success).toBe(true);
      expect(spawnMock).toHaveBeenCalledTimes(2);
      const waited = vi.mocked(sleepMock).mock.calls[0]?.[0] as number;
      expect(waited).toBeGreaterThan(2.9 * MINUTE);
      expect(waited).toBeLessThanOrEqual(3 * MINUTE + 1000);
    });

    it("keeps the fixed backoff when the CLI reported no delay", async () => {
      spawnMock.mockReset();
      scriptSpawnOnce({ stdout: [line(transientStopEvent)] });
      scriptSpawnOnce({ stdout: [line(successResultEvent)] });

      await claude.run(makeRunCtx());

      expect(vi.mocked(sleepMock).mock.calls[0]?.[0]).toBe(5_000);
    });

    it("does not resume when the reset falls after the run's own end", async () => {
      spawnMock.mockReset();
      scriptSpawnOnce({ stdout: rateLimited(8 * MINUTE) });

      const result = await claude.run(makeRunCtx({ runEndsAtMs: Date.now() + 5 * MINUTE }));

      expect(result.success).toBe(false);
      expect(spawnMock).toHaveBeenCalledTimes(1);
    });

    it("does not resume for a reset too far off to count as a transient blip", async () => {
      spawnMock.mockReset();
      scriptSpawnOnce({ stdout: rateLimited(90 * MINUTE) });

      const result = await claude.run(makeRunCtx({ runEndsAtMs: Date.now() + 600 * MINUTE }));

      expect(result.success).toBe(false);
      expect(spawnMock).toHaveBeenCalledTimes(1);
    });

    it("ignores a window that is still open", async () => {
      spawnMock.mockReset();
      scriptSpawnOnce({
        stdout: [
          line({
            type: "rate_limit_event",
            rate_limit_info: {
              status: "allowed_warning",
              resetsAt: Math.ceil((Date.now() + 3 * MINUTE) / 1000),
            },
          }),
          line(transientStopEvent),
        ],
      });
      scriptSpawnOnce({ stdout: [line(successResultEvent)] });

      await claude.run(makeRunCtx({ runEndsAtMs: Date.now() + 60 * MINUTE }));

      expect(vi.mocked(sleepMock).mock.calls[0]?.[0]).toBe(5_000);
    });
  });

  describe("keyless Anthropic (workload identity federation)", () => {
    const unauthorizedEvent = {
      type: "result",
      subtype: "success",
      is_error: true,
      api_error_status: 401,
      result: "Failed to authenticate. API Error: 401",
      session_id: "ses_401",
    };

    beforeEach(() => {
      federationMock.active = true;
      federationMock.refresh.mockClear();
      federationMock.refresh.mockResolvedValue(true);
    });
    afterEach(() => {
      federationMock.active = false;
    });

    it("mints a fresh token for the process it spawns", async () => {
      await claude.run(makeRunCtx());
      expect(federationMock.refresh).toHaveBeenCalledTimes(1);
      const refreshedAt = federationMock.refresh.mock.invocationCallOrder[0] ?? Infinity;
      expect(refreshedAt).toBeLessThan(spawnMock.mock.invocationCallOrder[0] ?? -Infinity);
    });

    it("re-mints and resumes once when the token was refused (401)", async () => {
      spawnMock.mockReset();
      scriptSpawnOnce({ stdout: [line(unauthorizedEvent)] });
      scriptSpawnOnce({ stdout: [line(successResultEvent)] });

      const result = await claude.run(makeRunCtx());

      expect(result.success).toBe(true);
      expect(spawnMock).toHaveBeenCalledTimes(2);
      const retryArgs = (spawnMock.mock.calls[1]![0] as SpawnOptions).args;
      expect(retryArgs[retryArgs.indexOf("--resume") + 1]).toBe("ses_401");
      // once for the first spawn, once for the 401
      expect(federationMock.refresh).toHaveBeenCalledTimes(2);
    });

    it("does not resume when the token could not be re-minted", async () => {
      spawnMock.mockReset();
      scriptSpawnOnce({ stdout: [line(unauthorizedEvent)] });
      federationMock.refresh.mockResolvedValueOnce(true).mockResolvedValue(false);

      const result = await claude.run(makeRunCtx());

      expect(result.success).toBe(false);
      expect(spawnMock).toHaveBeenCalledTimes(1);
    });
  });

  it("does not resume a session once the model-call cap is reached", async () => {
    spawnMock.mockReset();
    scriptSpawnOnce({ stdout: [line(transientStopEvent)] });
    scriptSpawnOnce({ stdout: [line(successResultEvent)] });
    const cap = createCallCap(1);
    cap.observe("m1");

    const result = await claude.run(makeRunCtx({ callCap: cap }));

    expect(result.success).toBe(false);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("does not resume-retry a deterministic provider failure", async () => {
    spawnMock.mockReset();
    scriptSpawnOnce({
      stdout: [
        line({
          ...transientStopEvent,
          api_error_status: 401,
          result: "invalid x-api-key",
        }),
      ],
    });

    const result = await claude.run(makeRunCtx());

    expect(result.success).toBe(false);
    expect(result.error).toBe("invalid x-api-key");
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("spawns nothing more once the run has ended during the backoff", async () => {
    spawnMock.mockReset();
    const ended = new AbortController();
    scriptSpawnOnce({ stdout: [line(transientStopEvent)] });
    // the sleep is instant in these tests; the run ends while the loop is "waiting"
    vi.mocked(sleepMock).mockImplementationOnce(async () => {
      ended.abort();
    });

    const result = await claude.run(makeRunCtx({ signal: ended.signal }));

    expect(result.success).toBe(false);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("does not start a resume when the run had already ended", async () => {
    spawnMock.mockReset();
    const ended = new AbortController();
    scriptSpawnOnce({ stdout: [line(transientStopEvent)] });
    ended.abort();

    const result = await claude.run(makeRunCtx({ signal: ended.signal }));

    expect(result.success).toBe(false);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("gives up once the resume-retry budget is exhausted", async () => {
    spawnMock.mockReset();
    scriptSpawnOnce({ stdout: [line(transientStopEvent)] });
    scriptSpawnOnce({ stdout: [line(transientStopEvent)] });
    scriptSpawnOnce({ stdout: [line(transientStopEvent)] });

    const result = await claude.run(makeRunCtx());

    expect(result.success).toBe(false);
    expect(result.error).toBe("upstream overloaded");
    // initial attempt + two bounded retries, never more.
    expect(spawnMock).toHaveBeenCalledTimes(3);
  });

  describe("grace turn after a quota stop", () => {
    const quotaStop = (sessionId: string): SpawnScript => ({
      stdout: [line({ type: "system", subtype: "init", session_id: sessionId })],
      reject: new TokenQuotaExceededError("run token quota exhausted"),
    });

    it("resumes the session once, bounded by the grace quotas, and stays failed", async () => {
      // unsent before the turn; delivered by it
      vi.mocked(getUnsubmittedReview).mockReturnValueOnce("Review").mockReturnValueOnce(null);
      spawnMock.mockReset();
      scriptSpawnOnce(quotaStop("ses_quota"));
      scriptSpawnOnce({ stdout: [line(successResultEvent)] });
      const graceReserve = buildRunQuotas(10_000_000, 200);

      const result = await claude.run(
        makeRunCtx({
          tokenQuota: graceReserve.token,
          costQuota: graceReserve.cost,
          graceReserve,
        }),
      );

      expect(spawnMock).toHaveBeenCalledTimes(2);
      const graceArgs = (spawnMock.mock.calls[1]![0] as SpawnOptions).args;
      expect(graceArgs[graceArgs.indexOf("--resume") + 1]).toBe("ses_quota");
      expect(graceArgs.at(-1)).toContain("FINAL turn");
      // the turn charged fresh grace quotas, not the run's tripped ones
      expect(graceReserve.token.used()).toBe(0);
      expect(graceReserve.cost.used()).toBe(0);
      expect(result.success).toBe(false);
      expect(result.stopReason).toBe("quota");
      expect(result.usage?.costUsd).toBe(0.42);
    });

    // IncrementalReview may legitimately deliver via report_progress, which
    // never sets toolState.review — the outcome line must not call that a miss
    it("logs a report_progress delivery as delivered", async () => {
      vi.mocked(getUnsubmittedReview)
        .mockReturnValueOnce("IncrementalReview")
        .mockReturnValueOnce(null);
      const info = vi.spyOn(log, "info");
      spawnMock.mockReset();
      scriptSpawnOnce(quotaStop("ses_quota"));
      scriptSpawnOnce({ stdout: [line(successResultEvent)] });

      await claude.run(
        makeRunCtx({
          graceReserve: buildRunQuotas(10_000_000, 200),
          toolState: { finalSummaryWritten: true } as unknown as ToolState,
        }),
      );

      expect(info).toHaveBeenCalledWith("» grace turn delivered the review");
      info.mockRestore();
    });

    // Claude Code charges cost only on a spawn's terminal event, so the main
    // run can land past the operator's ceiling, not just the working one — a
    // grace turn then would spend on top of an already-exceeded maximum
    it("skips the grace turn when the run already spent the operator's whole ceiling", async () => {
      vi.mocked(getUnsubmittedReview).mockReturnValueOnce("Review");
      spawnMock.mockReset();
      scriptSpawnOnce({
        stdout: [line({ type: "system", subtype: "init", session_id: "ses_quota" })],
        reject: new CostQuotaExceededError("run cost quota exhausted"),
      });
      const graceReserve = buildRunQuotas(10_000_000, 200);
      graceReserve.cost.observe("main", 240);

      const result = await claude.run(
        makeRunCtx({
          tokenQuota: graceReserve.token,
          costQuota: graceReserve.cost,
          graceReserve,
        }),
      );

      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(result.stopReason).toBe("quota");
    });

    // the one-time nudges would spend the small reserve asking for more reads
    // or an audit, contradicting the grace prompt's "do not read further"
    it("stands down the one-time submission nudges before the grace turn", async () => {
      vi.mocked(getUnsubmittedReview).mockReturnValueOnce("Review").mockReturnValueOnce(null);
      spawnMock.mockReset();
      scriptSpawnOnce(quotaStop("ses_quota"));
      scriptSpawnOnce({ stdout: [line(successResultEvent)] });
      const toolState = {
        diffCoverage: { coveragePreflightRan: false },
      } as unknown as ToolState;

      await claude.run(makeRunCtx({ graceReserve: buildRunQuotas(10_000_000, 200), toolState }));

      expect(spawnMock).toHaveBeenCalledTimes(2);
      expect(toolState.diffCoverage?.coveragePreflightRan).toBe(true);
      expect(toolState.findingAuditNudged).toBe(true);
    });

    it("gives a call-cap stop no grace turn, where a quota stop gets one", async () => {
      vi.mocked(getUnsubmittedReview).mockReturnValueOnce("Review");
      spawnMock.mockReset();
      scriptSpawnOnce({
        stdout: [line({ type: "system", subtype: "init", session_id: "ses_cap" })],
        reject: new CallCapExceededError("run model-call cap reached"),
      });
      scriptSpawnOnce({ stdout: [line(successResultEvent)] });

      const result = await claude.run(
        makeRunCtx({ graceReserve: buildRunQuotas(10_000_000, 200) }),
      );

      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(result.stopReason).toBe("call_cap");
    });

    it("does not resume without a reserve", async () => {
      vi.mocked(getUnsubmittedReview).mockReturnValueOnce("Review");
      spawnMock.mockReset();
      scriptSpawnOnce(quotaStop("ses_quota"));

      const result = await claude.run(makeRunCtx());

      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(result.stopReason).toBe("quota");
    });
  });

  it("passes the bare Bedrock id through and sets CLAUDE_CODE_USE_BEDROCK", async () => {
    vi.stubEnv("BEDROCK_MODEL_ID", "eu.anthropic.claude-opus-4-7");
    await claude.run(makeRunCtx({ resolvedModel: "eu.anthropic.claude-opus-4-7" }));

    const opts = lastSpawnOptions();
    expect(opts.args[opts.args.indexOf("--model") + 1]).toBe("eu.anthropic.claude-opus-4-7");
    expect(opts.env?.CLAUDE_CODE_USE_BEDROCK).toBe("1");
  });

  it("does not let the CLI's stderr noise count as activity for the idle watchdog", async () => {
    await claude.run(makeRunCtx());

    const opts = lastSpawnOptions();
    expect(opts.activityTimeout).toBeGreaterThan(0);
    expect(opts.stderrIsActivity).toBe(false);
  });

  it("routes Vertex models through env instead of --model", async () => {
    vi.stubEnv("VERTEX_MODEL_ID", "claude-opus-4-1@20250805");
    await claude.run(makeRunCtx({ resolvedModel: "claude-opus-4-1@20250805" }));

    const opts = lastSpawnOptions();
    expect(opts.args).not.toContain("--model");
    expect(opts.env?.ANTHROPIC_MODEL).toBe("claude-opus-4-1@20250805");
    expect(opts.env?.CLAUDE_CODE_USE_VERTEX).toBe("1");
  });

  it("bounds subagent fan-out by default and lets the operator override it", async () => {
    await claude.run(makeRunCtx());
    let env = lastSpawnOptions().env ?? {};
    expect(env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe(CLAUDE_MAX_CONCURRENT_SUBAGENTS_DEFAULT);
    // the pinned CLI never reads a per-session total, so none is set.
    expect(env.CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION).toBeUndefined();
    // no default for depth — a wrong zero point would disable subagents outright.
    expect(env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBeUndefined();

    // an operator value wins, same contract as CLAUDE_CODE_AUTO_COMPACT_WINDOW.
    vi.stubEnv("CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS", "9");
    await claude.run(makeRunCtx());
    env = lastSpawnOptions().env ?? {};
    expect(env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe("9");
  });

  it("waits a bounded time for background subagents at stop unless the operator set it", async () => {
    await claude.run(makeRunCtx());
    expect(lastSpawnOptions().env?.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS).toBe(
      CLAUDE_BG_WAIT_CEILING_MS_DEFAULT,
    );
    expect(CLAUDE_BG_WAIT_CEILING_MS_DEFAULT).toBe("300000");

    vi.stubEnv("CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS", "60000");
    await claude.run(makeRunCtx());
    expect(lastSpawnOptions().env?.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS).toBe("60000");
  });

  it.each(["0", "-1", "4.5", "abc", " "])(
    "keeps the default when the operator's concurrency %j is one the CLI would ignore",
    async (value) => {
      // the CLI treats anything but a whole number ≥ 1 as unset and falls back to
      // 20, so passing it through would silently raise the cap five-fold.
      vi.stubEnv("CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS", value);
      await claude.run(makeRunCtx());
      expect(lastSpawnOptions().env?.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe(
        CLAUDE_MAX_CONCURRENT_SUBAGENTS_DEFAULT,
      );
    },
  );

  it("strips ANTHROPIC_API_KEY when the OAuth subscription preflight passes", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "api-key");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "oauth-token");
    preflightMock.mockResolvedValue({ usable: true });

    await claude.run(makeRunCtx());

    expect(preflightMock).toHaveBeenCalledWith({
      token: "oauth-token",
      model: "claude-opus-4-6",
    });
    const env = lastSpawnOptions().env ?? {};
    expect("ANTHROPIC_API_KEY" in env).toBe(false);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("oauth-token");
  });

  it("drops the OAuth token and keeps the API key when the preflight fails", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "api-key");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "oauth-token");
    preflightMock.mockResolvedValue({
      usable: false,
      reason: "weekly limit reached",
    });

    await claude.run(makeRunCtx());

    const env = lastSpawnOptions().env ?? {};
    expect("CLAUDE_CODE_OAUTH_TOKEN" in env).toBe(false);
    expect(env.ANTHROPIC_API_KEY).toBe("api-key");
  });

  it("skips the preflight when no API key competes with the OAuth token", async () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "oauth-token");

    await claude.run(makeRunCtx());

    expect(preflightMock).not.toHaveBeenCalled();
    expect(lastSpawnOptions().env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("oauth-token");
  });

  it("installs managed settings via sudo when running in CI", async () => {
    vi.stubEnv("CI", "true");

    await claude.run(makeRunCtx());

    expect(execFileSyncMock).toHaveBeenCalledWith("/usr/bin/sudo", [
      "mkdir",
      "-p",
      "/etc/claude-code",
    ]);
    const teeCall = execFileSyncMock.mock.calls.find((call) => call[1]?.[0] === "tee");
    expect(teeCall?.[1]).toEqual(["tee", "/etc/claude-code/managed-settings.json"]);
    const teeOptions = teeCall?.[2] as { input: string };
    const managed = JSON.parse(teeOptions.input) as {
      permissions: { deny: string[] };
    };
    expect(managed.permissions.deny).toContain("Bash");
  });

  it("removes the managed settings it wrote once the run ends, so no root-written policy file outlives it", async () => {
    vi.stubEnv("CI", "true");
    execFileSyncMock.mockReset();

    await claude.run(makeRunCtx());

    const calls = execFileSyncMock.mock.calls.map((c) => [c[0], c[1]]);
    const written = calls.findIndex((c) => (c[1] as string[])[0] === "tee");
    const removed = calls.findIndex((c) => (c[1] as string[]).includes("rm"));
    expect(written).toBeGreaterThanOrEqual(0);
    expect(calls[removed]).toEqual([
      "/usr/bin/sudo",
      ["-n", "rm", "-f", "/etc/claude-code/managed-settings.json"],
    ]);
    // removed AFTER the agent ran, not before
    expect(removed).toBeGreaterThan(written);
    expect(spawnMock).toHaveBeenCalled();
  });

  it("records the managed settings it wrote so the post step can remove them if this step is cancelled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "iw-state-"));
    const stateFile = join(dir, "state");
    vi.stubEnv("CI", "true");
    vi.stubEnv("GITHUB_STATE", stateFile);
    try {
      await claude.run(makeRunCtx());

      const teeCall = execFileSyncMock.mock.calls.find((call) => call[1]?.[0] === "tee");
      const teeOptions = teeCall?.[2] as { input: string };
      const written = teeOptions.input;
      const state = readFileSync(stateFile, "utf8");
      expect(state).toContain("arkwarden_managed_settings<<");
      expect(state).toContain(managedSettingsDigest(written));
      expect(state).toContain("/etc/claude-code/managed-settings.json");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not fail the run when the managed-settings file cannot be removed", () => {
    execFileSyncMock.mockImplementationOnce(() => {
      throw new Error("sudo: a password is required");
    });
    expect(() => removeManagedSettings("/etc/claude-code/managed-settings.json")).not.toThrow();
  });

  it("fails closed when the managed-settings install fails in CI", async () => {
    // the managed settings are the bypass-immune security layer; a CI run that
    // can't install them must abort rather than proceed under
    // --dangerously-skip-permissions with only the flag-settings deny.
    vi.stubEnv("CI", "true");
    execFileSyncMock.mockImplementation(() => {
      throw new Error("sudo: command not found");
    });

    await expect(claude.run(makeRunCtx())).rejects.toThrow(/refusing to run without it/);
  });

  it("skips the managed-settings install outside CI", async () => {
    await claude.run(makeRunCtx());
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });

  it("never strips credentials on the Bedrock route", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "api-key");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "oauth-token");
    vi.stubEnv("BEDROCK_MODEL_ID", "eu.anthropic.claude-opus-4-7");

    await claude.run(makeRunCtx({ resolvedModel: "eu.anthropic.claude-opus-4-7" }));

    expect(preflightMock).not.toHaveBeenCalled();
    const env = lastSpawnOptions().env ?? {};
    expect(env.ANTHROPIC_API_KEY).toBe("api-key");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("oauth-token");
  });
});
