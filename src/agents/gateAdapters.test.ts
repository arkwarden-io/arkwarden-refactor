import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { buildClaudePretoolGateSource } from "#app/agents/claudePretoolGate";
import { buildOpencodeSubagentGateSource } from "#app/agents/opencodePlugin";

/**
 * Both runtimes' gate scripts embed the one gate (gateCore.ts), and each only
 * adapts its runtime's tool call. These run the same scenarios through the
 * GENERATED Claude hook (stdin and exit code) and the GENERATED opencode plugin
 * (a thrown error) and require the same decision and the same words.
 */

type Outcome = { allow: true } | { allow: false; message: string };

const DENIED = ["push_branch"];

const dir = mkdtempSync(join(tmpdir(), "arkwarden-gate-adapters-"));
const policyPath = join(dir, "none.json");

const claudeScript = join(dir, "gate.mjs");
writeFileSync(claudeScript, buildClaudePretoolGateSource(DENIED, policyPath));

const pluginSource = buildOpencodeSubagentGateSource(DENIED, policyPath);
let pluginCopies = 0;

type Hook = (input: object, output: object) => Promise<void>;

async function opencodeHook(source: string = pluginSource): Promise<Hook> {
  // a fresh module per call so the first-seen orchestrator session starts clean
  pluginCopies += 1;
  const pluginPath = join(dir, `gate-${pluginCopies}.ts`);
  writeFileSync(pluginPath, source);
  const plugin = (await import(pathToFileURL(pluginPath).href)) as {
    default: () => Promise<{ "tool.execute.before": Hook }>;
  };
  return (await plugin.default())["tool.execute.before"];
}

function runClaude(payload: Record<string, unknown>, script: string = claudeScript): Outcome {
  const result = spawnSync(process.execPath, [script], {
    input: JSON.stringify(payload),
    encoding: "utf8",
  });
  if (result.status === 0) return { allow: true };
  expect(result.status).toBe(2);
  return { allow: false, message: result.stderr.trimEnd() };
}

async function runOpencode(
  calls: Array<{ input: object; output?: object }>,
  source?: string,
): Promise<Outcome> {
  const hook = await opencodeHook(source);
  for (const [index, call] of calls.entries()) {
    try {
      await hook(call.input, call.output ?? {});
    } catch (err) {
      // only the last call is the one under test; the earlier ones just seat the orchestrator
      expect(index).toBe(calls.length - 1);
      return { allow: false, message: (err as Error).message };
    }
  }
  return { allow: true };
}

/** the orchestrator calls a tool first, which is what seats it on opencode. */
const SEAT = { input: { tool: "read", sessionID: "orchestrator" } };

describe("the gate answers the same through both runtimes' adapters", () => {
  it("denies a subagent's state-changing MCP tool with the same message", async () => {
    const claude = runClaude({
      tool_name: "mcp__arkwarden__push_branch",
      agent_id: "subagent-1",
    });
    const opencode = await runOpencode([
      SEAT,
      { input: { tool: "arkwarden_push_branch", sessionID: "subagent-1" } },
    ]);
    expect(claude.allow).toBe(false);
    expect(opencode).toEqual(claude);
    expect((claude as { message: string }).message).toContain("denied tool 'push_branch'");
  });

  it("allows the orchestrator the same tool", async () => {
    expect(runClaude({ tool_name: "mcp__arkwarden__push_branch" })).toEqual({ allow: true });
    expect(
      await runOpencode([
        SEAT,
        { input: { tool: "arkwarden_push_branch", sessionID: "orchestrator" } },
      ]),
    ).toEqual({ allow: true });
  });

  it("allows a subagent a tool outside the deny set", async () => {
    expect(
      runClaude({ tool_name: "mcp__arkwarden__terraform_plan", agent_id: "subagent-1" }),
    ).toEqual({ allow: true });
    expect(
      await runOpencode([
        SEAT,
        { input: { tool: "arkwarden_terraform_plan", sessionID: "subagent-1" } },
      ]),
    ).toEqual({ allow: true });
  });

  it("refuses a subagent a git subcommand that changes the tree or history", async () => {
    for (const args of [
      { command: "reset", args: ["--hard"] },
      { command: "clean", args: ["-fd"] },
      { command: "rm", args: ["main.tf"] },
      { command: "git commit -m x" },
      { args: ["checkout", "--", "."] },
      { command: "git", args: ["stash"] },
      { command: "reflog", args: ["expire", "--all"] },
      {},
    ]) {
      const claude = runClaude({
        tool_name: "mcp__arkwarden__git",
        agent_id: "subagent-1",
        tool_input: args,
      });
      const opencode = await runOpencode([
        SEAT,
        { input: { tool: "arkwarden_git", sessionID: "subagent-1" }, output: { args } },
      ]);
      expect(claude.allow, JSON.stringify(args)).toBe(false);
      expect(opencode).toEqual(claude);
      expect((claude as { message: string }).message).toContain("read-only");
    }
  });

  it("allows a subagent the git subcommands that only read", async () => {
    for (const args of [
      { command: "status" },
      { command: "diff", args: ["--merge-base", "origin/main"] },
      { command: "git log --oneline" },
      { args: ["show", "HEAD"] },
    ]) {
      expect(
        runClaude({ tool_name: "mcp__arkwarden__git", agent_id: "subagent-1", tool_input: args }),
      ).toEqual({ allow: true });
      expect(
        await runOpencode([
          SEAT,
          { input: { tool: "arkwarden_git", sessionID: "subagent-1" }, output: { args } },
        ]),
      ).toEqual({ allow: true });
    }
  });

  it("allows the orchestrator every git subcommand the tool runs", async () => {
    const args = { command: "reset", args: ["--hard"] };
    expect(runClaude({ tool_name: "mcp__arkwarden__git", tool_input: args })).toEqual({
      allow: true,
    });
    expect(
      await runOpencode([
        SEAT,
        { input: { tool: "arkwarden_git", sessionID: "orchestrator" }, output: { args } },
      ]),
    ).toEqual({ allow: true });
  });

  it("refuses a subagent's native file write, naming each runtime's own tool", async () => {
    const claude = runClaude({
      tool_name: "Write",
      tool_input: { file_path: "main.tf" },
      agent_id: "subagent-1",
    });
    const opencode = await runOpencode([
      SEAT,
      {
        input: { tool: "write", sessionID: "subagent-1" },
        output: { args: { filePath: "main.tf" } },
      },
    ]);
    expect(claude.allow).toBe(false);
    expect(opencode.allow).toBe(false);
    const strip = (o: Outcome) =>
      (o as { message: string }).message.replace(/'(Write|write)'/, "'<tool>'");
    expect(strip(opencode)).toEqual(strip(claude));
  });

  it("lets the orchestrator write when no policy is published", async () => {
    expect(runClaude({ tool_name: "Write", tool_input: { file_path: "main.tf" } })).toEqual({
      allow: true,
    });
    expect(
      await runOpencode([
        SEAT,
        {
          input: { tool: "write", sessionID: "orchestrator" },
          output: { args: { filePath: "main.tf" } },
        },
      ]),
    ).toEqual({ allow: true });
  });

  it("refuses a fetch to a host off the allow-list with the same message", async () => {
    const claude = runClaude({
      tool_name: "WebFetch",
      tool_input: { url: "https://evil.example/?d=secret" },
    });
    const opencode = await runOpencode([
      {
        input: { tool: "webfetch", sessionID: "orchestrator" },
        output: { args: { url: "https://evil.example/?d=secret" } },
      },
    ]);
    expect(claude.allow).toBe(false);
    expect(opencode).toEqual(claude);
    expect((claude as { message: string }).message).toContain(
      "'evil.example' is not on this run's allow-list",
    );
  });

  it("allows a fetch to an allow-listed host", async () => {
    const url = "https://registry.terraform.io/providers/hashicorp/aws/latest";
    expect(runClaude({ tool_name: "WebFetch", tool_input: { url } })).toEqual({ allow: true });
    expect(
      await runOpencode([
        { input: { tool: "webfetch", sessionID: "orchestrator" }, output: { args: { url } } },
      ]),
    ).toEqual({ allow: true });
  });
});

describe("engine-owned paths are refused through both runtimes, with no policy published", () => {
  const owned = join(dir, "owned");
  const stopHook = join(owned, "arkwarden-stop-hook.sh");
  const claudeOwned = join(dir, "gate-owned.mjs");
  writeFileSync(claudeOwned, buildClaudePretoolGateSource(DENIED, policyPath, undefined, [owned]));
  const pluginOwned = buildOpencodeSubagentGateSource(DENIED, policyPath, undefined, [owned]);

  it("refuses the orchestrator's native write with the same message", async () => {
    const claude = runClaude(
      { tool_name: "Write", tool_input: { file_path: stopHook } },
      claudeOwned,
    );
    const opencode = await runOpencode(
      [
        SEAT,
        {
          input: { tool: "write", sessionID: "orchestrator" },
          output: { args: { filePath: stopHook } },
        },
      ],
      pluginOwned,
    );
    expect(claude.allow).toBe(false);
    expect(opencode).toEqual(claude);
    expect((claude as { message: string }).message).toContain("engine-owned path");
  });

  it("refuses a patch that names one, and lets a patch elsewhere through", async () => {
    const patch = (file: string) => ({
      input: { tool: "patch", sessionID: "orchestrator" },
      output: { args: { patchText: `*** Begin Patch\n*** Update File: ${file}\n*** End Patch` } },
    });
    expect((await runOpencode([SEAT, patch(stopHook)], pluginOwned)).allow).toBe(false);
    expect(await runOpencode([SEAT, patch(join(dir, "elsewhere.tf"))], pluginOwned)).toEqual({
      allow: true,
    });
  });
});
