/**
 * Source for the opencode subagent-gate plugin, dropped into the per-run tmpdir
 * at `<XDG_CONFIG_HOME>/opencode/plugin/arkwarden-subagent-gate.ts`. The
 * harness already redirects `XDG_CONFIG_HOME` to `ctx.tmpdir/.config` (see
 * `opencode.ts` `homeEnv`), so opencode's auto-discovery scans the tmpdir, never
 * the user's working tree. opencode's `Global.Path.config` resolves to
 * `path.join(xdgConfig, "opencode")` and the config layer auto-discovers
 * plugins from every directory in its scan list — including
 * `Global.Path.config` — by globbing `{plugin,plugins}/*.{ts,js}` via
 * `ConfigPlugin.load(dir)`.
 *
 * We MUST NOT write into the user's repo working tree. The repo is a checkout
 * the agent operates on; only the agent's own tools (gated by
 * `OPENCODE_PERMISSION`) may modify it. The whole reason we redirect HOME and
 * XDG_CONFIG_HOME is so harness-side files (config, plugins, scratch state)
 * land in the tmpdir.
 *
 * The gate is the load-bearing security fence: a `tool.execute.before` hook that
 * hard-blocks state-mutating MCP tool calls from a subagent session and enforces
 * the write policy for every session. Deny set: derived per-run from each MCP
 * tool's `mutates` flag (`subagentDeniedToolNames` in src/mcp/server.ts).
 *
 * A second plugin used to ship beside it — an events re-emitter that forwarded
 * every bus event onto opencode's stdout, because the CLI's `cli/cmd/run.ts`
 * event loop filtered subagent parts out of the NDJSON stream we parsed. The
 * in-process harness reads subagent events straight off the SDK event stream, so
 * that plugin lost its only consumer with the CLI-parsing path and is gone. If a
 * future harness ever needs bus events again, note the reason it worked: a
 * plugin receives EVERY event via `bus.subscribeAll()`, regardless of session.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WRITE_GATE_HELPERS_SOURCE } from "@arkwarden/sandbox/writeGateSource";
import { GATE_CORE_SOURCE, type NativeFence } from "#app/agents/gateCore";
import { DEFAULT_WEB_FETCH_HOSTS, WEB_FETCH_GATE_HELPERS_SOURCE } from "#app/agents/webFetchPolicy";
import { PRODUCT_NAME } from "#app/brand";

/**
 * opencode's native file-writing tools (it lower-cases tool names). The Claude
 * runtime's equivalent set is `CLAUDE_WRITE_TOOL_NAMES`; both gates enforce the
 * same policy file so the two runtimes can't diverge on what a guarded mode is
 * allowed to touch.
 */
export const OPENCODE_WRITE_TOOL_NAMES = [
  "write",
  "edit",
  "patch",
  // the only native writer for gpt-* models (opencode drops edit and write for them); its
  // schema is { patchText } like `patch`
  "apply_patch",
  "multiedit",
] as const;

/** opencode's native tools that read the path they are given. */
const OPENCODE_READ_TOOL_NAMES = ["read", "glob", "grep", "list", "lsp"] as const;

export const ARKWARDEN_OPENCODE_GATE_PLUGIN_FILENAME = "arkwarden-subagent-gate.ts" as const;

/**
 * Record `@opencode-ai/plugin` as already installed in one of opencode's config
 * directories (`<XDG_CONFIG_HOME>/opencode`, `~/.opencode`), so the first request
 * does not wait for it.
 *
 * opencode installs that package, with its dependency tree, into every config
 * directory that exists in the background, and holds its first request until all of
 * the installs are done whenever a plugin is loaded. The run's directories are new
 * every run, so the gate plugin cost a full install in each, in parallel: about 80
 * seconds on a laptop and 2 to 3 minutes on a hosted runner, spent before the model
 * saw the prompt. Every directory the run creates needs this. The gate
 * imports nothing (see `buildOpencodeSubagentGateSource`), so the package is never
 * needed. opencode skips the install when `node_modules` exists and the lockfile
 * already names every dependency `package.json` declares, which is what this writes.
 */
export function skipOpencodePluginInstall(opencodeConfigDir: string): void {
  const dependencies = { "@opencode-ai/plugin": "*" };
  mkdirSync(join(opencodeConfigDir, "node_modules"), { recursive: true });
  writeFileSync(
    join(opencodeConfigDir, "package.json"),
    JSON.stringify({ private: true, dependencies }),
  );
  writeFileSync(
    join(opencodeConfigDir, "package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, requires: true, packages: { "": { dependencies } } }),
  );
}

/**
 * Standalone subagent gate plugin written to
 * `<XDG_CONFIG_HOME>/opencode/plugin/arkwarden-subagent-gate.ts`. Installed by
 * the in-process `opencode.ts` harness.
 *
 * Hard-blocks state-mutating MCP tool calls originating from a subagent
 * session via `tool.execute.before`, complementing the runtime backstops in
 * src/mcp/checkout.ts and src/mcp/git.ts.
 *
 * Also hard-blocks the native `bash` tool for EVERY session. bash stays in the
 * tool list because OpenCode Zen's free tier rejects a request without it;
 * `permission.bash: "ask"` in `buildSecurityConfig` is the fail-closed backstop
 * should this plugin ever not load.
 *
 * `deniedTools` is the per-run deny set derived from each MCP tool's `mutates`
 * flag (see `subagentDeniedToolNames`), embedded into the plugin's `Set` literal
 * so it fences exactly the mutating tools registered for this run.
 */
export function buildOpencodeSubagentGateSource(
  deniedTools: readonly string[],
  writePolicyAbsolutePath: string,
  webFetchHosts: readonly string[] = DEFAULT_WEB_FETCH_HOSTS,
  /** absolute paths (each with everything beneath it) no native write may reach in any mode. */
  engineOwnedPaths: readonly string[] = [],
  /** where the native file tools may go once links are followed; see {@link NativeFence}. */
  nativeFence?: NativeFence,
): string {
  return `// AUTOGENERATED by ${PRODUCT_NAME}. do not edit; it'll be overwritten on the next run.
// hard-blocks state-mutating MCP tool calls from opencode subagents, and
// enforces the allowed_paths / protected_paths policy at write time. see
// src/agents/opencodePlugin.ts in arkwarden-io/arkwarden-refactor for why
// this exists. lives inside the per-run tmpdir
// (XDG_CONFIG_HOME/opencode/plugin/), never inside the user's working tree.

// embedded at template-render time (derived from each tool's \`mutates\` flag)
// so the plugin source needs no project imports.
const SUBAGENT_DENIED_TOOLS = new Set(${JSON.stringify(deniedTools)});

// opencode's native file-writing tools, lower-cased (its naming convention).
// The Claude runtime gates the equivalent set via CLAUDE_WRITE_TOOL_NAMES.
const WRITE_TOOLS = new Set(${JSON.stringify(OPENCODE_WRITE_TOOL_NAMES)});
const READ_TOOLS = new Set(${JSON.stringify(OPENCODE_READ_TOOL_NAMES)});
// where a native file path may really lead (src/agents/gateCore.ts).
const NATIVE_FENCE = ${JSON.stringify(nativeFence ?? null)};
const WRITE_POLICY_PATH = ${JSON.stringify(writePolicyAbsolutePath)};
// hosts the native webfetch tool may reach (see src/agents/webFetchPolicy.ts).
const WEB_FETCH_HOSTS = ${JSON.stringify([...webFetchHosts])};
// paths no native write may reach in any mode (src/agents/engineOwnedPaths.ts).
const ENGINE_OWNED_PATHS = ${JSON.stringify([...engineOwnedPaths])};
${WRITE_GATE_HELPERS_SOURCE}
${WEB_FETCH_GATE_HELPERS_SOURCE}
/**
 * Every path a tool call would write, across opencode's arg shapes.
 *
 * \`patch\` is the awkward one: it carries no path argument at all — its schema
 * is \`{ patchText }\`, with targets encoded inside the payload as
 * \`*** Add File: <path>\` / \`*** Update File: <path>\` / \`*** Delete File: <path>\`.
 * Returning nothing for it would let a single \`patch\` call rewrite protected
 * or vendored files with no write-time check whatsoever, so the header lines
 * are parsed out and every one of them is gated.
 */
function writeTargetsOf(args: Record<string, unknown> | undefined): { writePaths: string[]; unparsedPatch: boolean } {
  if (!args || typeof args !== "object") return { writePaths: [], unparsedPatch: false };
  const patchText = (args as Record<string, unknown>).patchText;
  if (typeof patchText === "string" && patchText) {
    const paths: string[] = [];
    for (const line of patchText.split("\\n")) {
      const match = /^\\*\\*\\*\\s+(?:(?:Add|Update|Delete)\\s+File|Move\\s+to):\\s*(.+?)\\s*$/.exec(line);
      if (match && match[1]) paths.push(match[1]);
    }
    // a patch whose headers we cannot parse must NOT sail through unchecked —
    // the gate refuses it.
    return { writePaths: paths, unparsedPatch: paths.length === 0 };
  }
  for (const key of ["filePath", "file_path", "path"]) {
    const value = (args as Record<string, unknown>)[key];
    if (typeof value === "string" && value) return { writePaths: [value], unparsedPatch: false };
  }
  return { writePaths: [], unparsedPatch: false };
}

// opencode presents MCP tools as \`arkwarden_<bare>\`; strip that to compare
// against the canonical bare names in SUBAGENT_DENIED_TOOLS. native tools
// (read, write, bash, task, etc.) lack the prefix and never match the deny
// list anyway.
function stripArkwardenPrefix(toolName: string): string {
  if (toolName.startsWith("arkwarden_")) return toolName.slice("arkwarden_".length);
  return toolName;
}

// orchestratorSessionID locks to the first sessionID we observe on
// \`tool.execute.before\`. the orchestrator must invoke a tool (e.g. its
// \`task\` dispatch) before any subagent session exists, so first-seen-wins
// always captures the orchestrator; every subagent call therefore has a
// non-matching sessionID and is subject to the deny check.
let orchestratorSessionID: string | undefined;

// the rules are the shared gate (src/agents/gateCore.ts); this plugin only turns
// opencode's tool call into a tool-call event and the decision into a thrown error.
${GATE_CORE_SOURCE}
const gate = createGateHooks({
  productName: ${JSON.stringify(PRODUCT_NAME)},
  deniedTools: SUBAGENT_DENIED_TOOLS,
  writePolicyPath: WRITE_POLICY_PATH,
  webFetchHosts: WEB_FETCH_HOSTS,
  engineOwnedPaths: ENGINE_OWNED_PATHS,
  nativeFence: NATIVE_FENCE,
  onWebFetchRefusal(host: string) {
    // the plugin runs inside the engine process, so this reaches the job log
    console.error("» refused web fetch to " + (host || "(unparsable URL)") + ": not on the allow-list");
  },
});

export default async function arkwardenSubagentGatePlugin() {
  return {
    "tool.execute.before": async (
      input: { tool?: string; sessionID?: string; callID?: string },
      output: { args?: Record<string, unknown> }
    ) => {
      // input: { tool, sessionID, callID } — confirmed against
      // anomalyco/opencode packages/opencode/src/session/tools.ts which
      // calls plugin.trigger("tool.execute.before", { tool, sessionID,
      // callID }, { args }). throwing here surfaces as a tool error to the
      // model (Effect's run.promise propagates the rejection through the
      // AI SDK's tool-runtime), so the subagent sees a denial and can
      // pick a different action.
      const sessionID = typeof input?.sessionID === "string" ? input.sessionID : "";
      const tool = typeof input?.tool === "string" ? input.tool : "";
      const base = { tool, bareTool: stripArkwardenPrefix(tool), isSubagent: false, writePaths: [] as string[] };
      let event: Record<string, unknown> | undefined;
      // the first three are decided whether or not a session id arrived: the bash
      // block must never depend on one, and a fetch is how a prompt-injected agent
      // would carry a file or a credential out
      if (tool === "bash") {
        event = { ...base, kind: "bash" };
      } else if (tool === "webfetch") {
        event = { ...base, kind: "webfetch", url: output?.args?.url };
      } else if (tool === "websearch" || tool === "codesearch") {
        event = { ...base, kind: "websearch" };
      } else if (READ_TOOLS.has(tool)) {
        // fenced whether or not a session id arrived; it still counts for who came first
        if (orchestratorSessionID === undefined && sessionID) orchestratorSessionID = sessionID;
        const readPaths = [output?.args?.filePath, output?.args?.path].filter(
          (value): value is string => typeof value === "string" && value !== "",
        );
        event = { ...base, kind: "read", readPaths };
      } else {
        if (!sessionID || !tool) return;
        // capture the orchestrator session BEFORE any branch below can return,
        // so a write tool arriving first can't shift which session is treated as
        // the orchestrator (first-seen-wins is the whole basis of the deny).
        if (orchestratorSessionID === undefined) orchestratorSessionID = sessionID;
        const isSubagent = sessionID !== orchestratorSessionID;
        // a tool this list has no name for whose arguments are a patch is a writer all the same
        // (a later opencode version's rename of apply_patch): gate it as one, never as "tool"
        const carriesPatch = typeof output?.args?.patchText === "string";
        if (WRITE_TOOLS.has(tool) || carriesPatch) {
          // an unrecognised arg shape (a future opencode version) has no paths and passes
          // through: the push-time guardrails still catch it, and failing closed on an
          // unknown shape would break the run outright.
          event = { ...base, kind: "write", isSubagent, ...writeTargetsOf(output?.args) };
        } else {
          event = { ...base, kind: "tool", isSubagent, input: output?.args };
        }
      }
      const settled = settleGateDecision(gate.beforeTool(event as never));
      if (settled.allow) return;
      if (tool === "websearch" || tool === "codesearch") {
        console.error("» refused " + tool + ": web search is disabled in ${PRODUCT_NAME} runs");
      }
      throw new Error(settled.message);
    },
  };
}
`;
}
