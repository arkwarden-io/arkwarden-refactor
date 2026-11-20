/**
 * Claude Code `PreToolUse` hook source — written into `ctx.tmpdir` at runtime
 * and registered via a tmpdir-scoped `settings.json` referenced by
 * `--settings <path>` (see src/agents/claude.ts).
 *
 * Closes the subagent → state-mutating MCP tool path that motivated the
 * 2026-05-18 zed-industries/cloud incident (`terralens` lens called
 * `checkout_pr` mid-review and the orchestrator's next push clobbered an
 * unrelated branch). Pairs with the `tool.execute.before` hook in
 * src/agents/opencodePlugin.ts; both runtimes embed the same per-run deny
 * set, derived from each MCP tool's `mutates` flag (`subagentDeniedToolNames`
 * in src/mcp/server.ts).
 *
 * PreToolUse hook contract (verified against yasasbanukaofficial/claude-code
 * `src/utils/hooks/hooksConfigManager.ts` and `src/utils/hooks.ts`):
 *   - stdin: JSON with `hook_event_name: "PreToolUse"`, `tool_name`,
 *     `tool_input`, `tool_use_id`, `session_id`, `cwd`, `transcript_path`,
 *     and crucially `agent_id` / `agent_type` populated when the call
 *     originates from a subagent (set by the SDK when a Task/Agent
 *     dispatches a tool — see `createBaseHookInput` in claude-code source).
 *   - exit 0 → allow, no output shown
 *   - exit 2 → block tool call AND show stderr to model (this is the path
 *     we want for the deny case — the subagent gets a clear refusal it can
 *     reason about and pick a different action)
 *   - other → show stderr to user only, continue with tool call
 *
 * The hook itself is intentionally tiny: stdin → JSON → check `agent_id`
 * presence + `tool_name` against the deny list → exit 0 or 2. No deps.
 *
 * Why the script source is a string template, not a separate `.ts` file
 * shipped with the action: the action runs as a published npm package; at
 * install time we don't have the source on disk in a stable place. Embedding
 * the source into `dist/main.mjs` and writing it out per-run keeps the path
 * inside `ctx.tmpdir` (where `--settings` can find it) and survives bundle
 * minification.
 */

import { WRITE_GATE_HELPERS_SOURCE } from "@infraweaver-io/sandbox/writeGateSource";
import { DEFAULT_WEB_FETCH_HOSTS, WEB_FETCH_GATE_HELPERS_SOURCE } from "#app/agents/webFetchPolicy";
import { PRODUCT_NAME } from "#app/brand";

/*
 * The subagent gate's `agent_id` discriminator (see the contract notes in the
 * gate source below) is an assumption about claude-code's PreToolUse hook
 * payload. The gate fails OPEN for subagents if claude-code ever stops
 * populating `agent_id`, so it is worth re-checking `createBaseHookInput` when
 * claude-code moves a long way.
 *
 * 2.1.285 verified 2026-10-07 by grepping the installed binary
 * (`node_modules/@anthropic-ai/claude-code/bin/claude.exe`, which embeds
 * `VERSION:"2.1.285"`): the schema text below is byte-for-byte unchanged; the
 * PreToolUse input is still built as `{ ...createBaseHookInput(session, cwd,
 * permissionMode, toolUseContext), hook_event_name: "PreToolUse", tool_name,
 * tool_input, tool_use_id, ...mcpServerInfo }`, and the trailing spread only
 * ever adds `mcp_server`, so nothing after the base input can drop `agent_id`;
 * the base builder still returns `agent_id: toolUseContext?.agentId`, now on
 * both of its paths (a new early return for remotely-served calls carries it
 * too); and the subagent runner still builds the subagent's tool-use context
 * with `agentId` set. Contract unchanged.
 *
 * 2.1.266 verified 2026-09-26 against the schema embedded in the installed
 * binary: the base hook input still declares `agent_id` as
 * `string().optional().describe("Subagent identifier. Present only when the
 * hook fires from within a subagent (e.g., a tool called by an AgentTool
 * worker). Absent for the main thread, even in --agent sessions. Use this
 * field (not agent_type) to distinguish subagent calls from main-thread
 * calls.")` — exactly the discriminator the gate relies on, byte-for-byte
 * unchanged from the 2.1.220 verification (2026-07-28), which was itself
 * unchanged from 2.1.198 (2026-07-10), 2.1.195 (2026-07-01) and 2.1.190
 * (2026-06-25), the last of which was more explicit than the 2.1.177 schema it
 * replaced. The 2.1.266 pass also re-confirmed the field is POPULATED and not
 * merely declared: `createBaseHookInput` (minified; the names change per build)
 * returns `{ …, agent_id: o?.agentId, agent_type: d, … }` — read off the caller's
 * context object, not a hardcoded empty string. (The bundle does contain an
 * `agent_id:""` literal, but on a different path — the coercion
 * `Xu(e.agent_id) ? String(e.agent_id) : ""` that normalises an ABSENT id on
 * the main thread, which is the documented behaviour, not the hook builder.)
 *
 * Scope of this verification, stated honestly: it is static inspection of the
 * shipped binary. No CI job exercises the Claude subagent gate against a live
 * agent — `security-tests.yml` is deliberately opencode-only (free keyless
 * model; Claude Code cannot use an `opencode/*` gateway model).
 */

/**
 * Source written to `<ctx.tmpdir>/infraweaver-pretool-gate.mjs`. Plain ESM,
 * no TypeScript, no dependencies — node executes it directly via the
 * `#!/usr/bin/env node` shebang and the executable bit set by the harness.
 *
 * `deniedTools` is the per-run deny set derived from each MCP tool's `mutates`
 * flag (see `subagentDeniedToolNames`), embedded into the hook's `Set` literal so
 * the gate fences exactly the mutating tools registered for this run — no
 * hand-maintained list to drift.
 */
export const CLAUDE_PRETOOL_GATE_FILENAME = "infraweaver-pretool-gate.mjs" as const;

/**
 * Claude Code's native file-writing tools. The gate intercepts these to enforce
 * `allowed_paths` / `protected_paths` at WRITE time; without them the only
 * enforcement is the push-time diff scan, which lets a disallowed file exist in
 * the tree for the rest of the run (see src/agents/writePolicy.ts).
 *
 * `MultiEdit` is included even though recent claude-code folds it into `Edit` —
 * an extra name in the matcher is inert, a missing one is a hole.
 */
export const CLAUDE_WRITE_TOOL_NAMES = ["Write", "Edit", "MultiEdit", "NotebookEdit"] as const;

/** Claude Code's native web fetch tool, gated by host. */
export const CLAUDE_WEB_FETCH_TOOL_NAME = "WebFetch" as const;

/**
 * Claude Code's native web search. A search has no host to check, so it is denied
 * outright (see `webFetchPolicy.ts`).
 */
export const CLAUDE_WEB_SEARCH_DENY_RULES = ["WebSearch"] as const;

/** What the gate script needs to decide a web fetch. */
export type ClaudeWebFetchGate = {
  /** the allowed hosts (see `resolveWebFetchAllow`). */
  hosts: readonly string[];
  /** a file the hook appends each refused host to, one per line, for the engine
   *  to report at the end of the run. Empty: refusals are not recorded. */
  refusalLogPath: string;
};

export function buildClaudePretoolGateSource(
  deniedTools: readonly string[],
  writePolicyAbsolutePath: string,
  webFetch: ClaudeWebFetchGate = { hosts: DEFAULT_WEB_FETCH_HOSTS, refusalLogPath: "" },
): string {
  return `#!/usr/bin/env node
// AUTOGENERATED by ${PRODUCT_NAME}. PreToolUse hook that (a) hard-blocks
// state-mutating MCP tool calls from subagents, (b) enforces the
// allowed_paths / protected_paths policy at write time and (c) refuses a web
// fetch to a host that is not on the run's allow-list.
// See src/agents/claudePretoolGate.ts.
import { appendFileSync as appendWebFetchRefusal } from "node:fs";

const SUBAGENT_DENIED_TOOLS = new Set(${JSON.stringify(deniedTools)});
const WRITE_TOOLS = new Set(${JSON.stringify(CLAUDE_WRITE_TOOL_NAMES)});
const WRITE_POLICY_PATH = ${JSON.stringify(writePolicyAbsolutePath)};
const WEB_FETCH_TOOL = ${JSON.stringify(CLAUDE_WEB_FETCH_TOOL_NAME)};
const WEB_FETCH_HOSTS = ${JSON.stringify([...webFetch.hosts])};
const WEB_FETCH_REFUSAL_LOG = ${JSON.stringify(webFetch.refusalLogPath)};
${WRITE_GATE_HELPERS_SOURCE}
${WEB_FETCH_GATE_HELPERS_SOURCE}
function stripMcpPrefix(toolName) {
  if (toolName.startsWith("mcp__infraweaver__")) return toolName.slice("mcp__infraweaver__".length);
  return toolName;
}

/** the write path a given tool call targets, across the write-tool shapes. */
function targetPathOf(toolInput) {
  if (!toolInput || typeof toolInput !== "object") return "";
  if (typeof toolInput.file_path === "string") return toolInput.file_path;
  if (typeof toolInput.notebook_path === "string") return toolInput.notebook_path;
  return "";
}

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdin += chunk;
});
process.stdin.on("end", () => {
  let payload;
  try {
    payload = JSON.parse(stdin);
  } catch {
    // malformed input — exit non-blocking so the run continues. user-only
    // stderr per the hook contract.
    process.stderr.write("infraweaver-pretool-gate: malformed stdin JSON\\n");
    process.exit(1);
  }
  const toolName = typeof payload?.tool_name === "string" ? payload.tool_name : "";

  // claude-code populates agent_id whenever a tool call originates inside
  // a Task/Agent subagent dispatch (createBaseHookInput in claude-code
  // source) — see the full contract note above the MCP deny branch below.
  const agentId = typeof payload?.agent_id === "string" ? payload.agent_id : "";

  // web fetch: host allow-list, for every session. a fetch is how a prompt-injected
  // agent would carry a file or a credential out, so it is checked before anything
  // that only constrains subagents. a fault while deciding refuses rather than
  // allows (exit 1 would mean "continue with the tool call").
  if (toolName === WEB_FETCH_TOOL) {
    let refusal = null;
    try {
      refusal = webFetchRefusal(payload?.tool_input?.url, WEB_FETCH_HOSTS);
    } catch (err) {
      process.stderr.write("web fetch blocked (guardrail fault): " + String(err && err.message) + "\\n");
      process.exit(2);
    }
    if (!refusal) process.exit(0);
    if (WEB_FETCH_REFUSAL_LOG) {
      try {
        appendWebFetchRefusal(WEB_FETCH_REFUSAL_LOG, (refusal.host || "(unparsable URL)") + "\\n");
      } catch {
        // the record is for the job log; failing to write it must not allow the fetch
      }
    }
    process.stderr.write(refusal.message + "\\n");
    process.exit(2);
  }

  // write-path enforcement. deliberately BEFORE the subagent MCP deny
  // below: a disallowed write is disallowed whoever makes it, and the
  // orchestrator does most of the writing. no guarded mode selected yet (or a
  // non-guarded mode) leaves ORCHESTRATOR writes untouched.
  if (WRITE_TOOLS.has(toolName)) {
    // subagents are read-only, unconditionally — before the path policy, which
    // only constrains paths for guarded modes and would otherwise let a
    // Task-dispatched lens Write/Edit the orchestrator's tree mid-review (the
    // read-only contract was previously prose-only for native file writes).
    if (agentId) {
      process.stderr.write(
        "subagent attempted a native file write via '" + toolName + "'. " +
          "subagents are read-only: they share the orchestrator's in-process working tree, " +
          "and file mutations are reserved for the orchestrator. " +
          "report findings back to the orchestrator and let it perform the write.\\n"
      );
      process.exit(2);
    }
    let refusal = null;
    try {
      const policy = readWritePolicy(WRITE_POLICY_PATH);
      if (!policy) process.exit(0);
      const rawPath = targetPathOf(payload?.tool_input);
      // a write tool with no resolvable path (an unexpected shape from a future
      // claude-code version) is passed through — the push-time guardrails still
      // catch it, and failing closed on an unknown shape would break the run.
      if (!rawPath) process.exit(0);
      refusal = refuseWrite(policy, rawPath, policy.root);
    } catch (err) {
      // an unexpected fault while DECIDING must not become an allow. exit 1
      // would mean "show the user and continue with the tool call" per the
      // hook contract, so refuse explicitly instead.
      process.stderr.write("write blocked (guardrail fault): " + String(err && err.message) + "\\n");
      process.exit(2);
    }
    if (!refusal) process.exit(0);
    process.stderr.write(refusal + "\\n");
    process.exit(2);
  }

  // subagent discriminator: on the orchestrator's main thread agent_id is
  // undefined. agent_type can be set on the orchestrator itself via --agent,
  // so it's not a reliable subagent discriminator on its own; agent_id is.
  // contract last verified against @anthropic-ai/claude-code 2.1.285 — if
  // agent_id ever stops being populated the gate fails OPEN.
  if (!agentId) process.exit(0);
  const bare = stripMcpPrefix(toolName);
  if (!SUBAGENT_DENIED_TOOLS.has(bare)) process.exit(0);
  process.stderr.write(
    "subagent attempted to call denied tool '" + bare + "'. " +
      "subagents share the orchestrator's in-process working tree and toolState; " +
      "state-changing MCP tools (checkout_pr, push_branch, create_pull_request_review, " +
      "report_progress, etc.) are reserved for the orchestrator. " +
      "report findings back to the orchestrator and let it perform the mutation.\\n"
  );
  process.exit(2);
});
`;
}

/**
 * Settings JSON shape registered via `claude --settings <path>`. The
 * matcher `^mcp__infraweaver__` is treated as a regex by claude-code's
 * `matchesPattern` helper (anything outside `[a-zA-Z0-9_|]` triggers the
 * regex branch — verified in claude-code's own `src/utils/hooks.ts`), so this
 * anchors at the
 * start of the tool name and fires for every Infraweaver MCP tool. We narrow
 * inside the script itself rather than declaring per-tool matchers because
 * the deny list is the source of truth.
 *
 * The hook process inherits the parent's PATH, so `node` resolves to the
 * runner's node binary; the `--settings` flag accepts either a path or a
 * literal JSON string per claude-code source `src/main.tsx` (`Path to a
 * settings JSON file or a JSON string`), but we use a path so the script
 * and its config sit side-by-side under `ctx.tmpdir`.
 *
 * `execToolDenyRules` are the native exec tools (Bash/Monitor/REPL/Workflow +
 * their `Agent(...)` forms) to deny at a settings-source rule — the
 * authoritative, bypass-immune layer. `--disallowedTools` alone (a `cliArg`
 * deny) was observed to leak under `--dangerously-skip-permissions`, so the
 * deny is carried here too. Both consumers use both returned fields: the flag
 * `--settings` JSON (covers non-CI runs) writes the whole object, and
 * `buildManagedSettings` (CI, /etc managed settings) spreads `hooks` and folds
 * `permissions.deny` into its richer deny list.
 */
export function buildClaudePretoolGateSettings(
  scriptAbsolutePath: string,
  execToolDenyRules: string[],
): {
  hooks: {
    PreToolUse: Array<{
      matcher: string;
      hooks: Array<{ type: "command"; command: string; timeout?: number }>;
    }>;
    /** layered in by writePretoolGateAssets so non-CI runs (no managed
     * settings) still fire the gate-server Stop hook. */
    Stop?: Array<{ hooks: Array<{ type: "command"; command: string }> }>;
  };
  permissions: { deny: string[] };
} {
  // shell-quote-safe because tmpdir paths created via node:fs.mkdtempSync
  // don't contain spaces, but pass via a literal that node parses as a single
  // argv entry to be defensive against future tmpdir layout changes.
  const invoke = [
    {
      type: "command" as const,
      command: `node ${JSON.stringify(scriptAbsolutePath)}`,
      // a hook that times out is a non-blocking error: the tool call goes ahead. The
      // gate is a cold `node` start, so a loaded runner must not turn a slow start
      // into an allow; 30s is far above any normal start and still bounded.
      timeout: 30,
    },
  ];
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: "^mcp__infraweaver__",
          hooks: invoke,
        },
        {
          // the native web fetch, gated by host (see webFetchPolicy.ts).
          matcher: `^${CLAUDE_WEB_FETCH_TOOL_NAME}$`,
          hooks: invoke,
        },
        {
          // the native write tools, gated for allowed_paths / protected_paths.
          // Built from CLAUDE_WRITE_TOOL_NAMES so the matcher and the set the
          // script checks can't drift apart. Anchored `^(...)$` keeps the
          // regex branch of claude-code's matchesPattern and avoids matching
          // an unrelated tool that merely starts with "Edit".
          matcher: `^(${CLAUDE_WRITE_TOOL_NAMES.join("|")})$`,
          hooks: invoke,
        },
      ],
    },
    // copy so callers that extend the deny list (writePretoolGateAssets adds
    // the harness-tmpdir fence) can't mutate the shared CLAUDE_EXEC_TOOL_DENY_RULES
    // constant, which would grow it every run and leak into --disallowedTools.
    permissions: { deny: [...execToolDenyRules, ...CLAUDE_WEB_SEARCH_DENY_RULES] },
  };
}
