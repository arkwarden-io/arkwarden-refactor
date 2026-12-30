/**
 * The pre-tool gate, written once.
 *
 * Both runtimes refuse tool calls from a script that runs outside the engine:
 * Claude Code's PreToolUse hook (claudePretoolGate.ts) and opencode's
 * `tool.execute.before` plugin (opencodePlugin.ts). They used to carry two
 * copies of the rules, each in its runtime's vocabulary. The rules are now one
 * block of plain JavaScript source, embedded in both, that answers the
 * {@link RunHooks.beforeTool} hook of runHooks.ts with a {@link GateDecision};
 * each script only turns its runtime's tool call into a `BeforeToolEvent` and
 * turns the settled decision back into a runtime refusal (an exit code and
 * stderr, a thrown error).
 *
 * It is source text for the reason the write-policy helpers are: the scripts run
 * with no module resolution, so nothing here may import. It relies on three
 * helpers the scripts already embed before it, `webFetchRefusal`,
 * `readWritePolicy` and `refuseWrite`, and on the primitives next to them (`realDeepest`,
 * `realWithDotDot`, `SEPARATOR`, `lstatSync`). It must stay free of backslashes,
 * backticks and template placeholders, because it is spliced into another
 * template literal.
 */
import { settleGateDecision } from "#app/agents/runHooks";

/**
 * The `git` tool subcommands a subagent may run: the ones that only read. The tool itself
 * also runs `reset`, `clean`, `rm`, `commit` and the rest for the orchestrator, and a subagent
 * shares its working tree, so the gate refuses everything else from a subagent. `reflog` is
 * left out because `reflog expire` and `reflog delete` rewrite it; `branch`, `tag` and `stash`
 * because their listing forms share a name with the forms that write.
 */
export const SUBAGENT_GIT_SUBCOMMANDS: readonly string[] = [
  "status",
  "log",
  "diff",
  "show",
  "blame",
  "grep",
  "ls-files",
  "ls-tree",
  "cat-file",
  "rev-parse",
  "rev-list",
  "merge-base",
  "show-ref",
  "for-each-ref",
  "describe",
  "name-rev",
  "shortlog",
  "diff-tree",
  "range-diff",
  "check-ignore",
  "version",
];

/** Where the native file tools may go, checked on the path with every link followed. */
export interface NativeFence {
  /** directories a real path must lie in: the checkout and the run's temp dir */
  roots: readonly string[];
  /** further directories reads alone may reach */
  readRoots?: readonly string[];
  /** `*` wildcards no read may match, absolute or relative to a root */
  readDeny: readonly string[];
  /** the same for writes */
  writeDeny: readonly string[];
}

/**
 * Defines, for the scripts that embed it:
 *
 *  - `settleGateDecision(decision)`: the single place a `confirm` is resolved
 *    (the engine's own function, embedded verbatim).
 *  - `createGateHooks(config)`: `{ beforeTool(event) }`, where `config` is
 *    `{ productName, deniedTools, writePolicyPath, webFetchHosts, engineOwnedPaths?,
 *    nativeFence?, onWebFetchRefusal? }`. `nativeFence` ({@link NativeFence}) confines the native
 *    file tools to where a path REALLY leads; the runtime passes it when its own rules judge the
 *    path only as written. `engineOwnedPaths` are absolute paths (each stands for itself and
 *    everything beneath it) that no native write may reach in ANY mode. `onWebFetchRefusal(host)` is called when a fetch
 *    is refused so the runtime can record it; it cannot change the decision.
 */
export const GATE_CORE_SOURCE = `
const settleGateDecision = ${settleGateDecision.toString()};

function gateAllow() {
  return { kind: "allow" };
}

function gateDeny(reason) {
  return { kind: "deny", reason: reason };
}

/**
 * Refusal text when a native write would land on an engine-owned path (a hook script, the gate,
 * the agent CLI's config, the action's own code), or null. Independent of the write policy,
 * which only restricts the guarded modes: these files run with the run's secrets, so a write to
 * one is command execution in every mode. The target is judged by where it REALLY lands
 * (symlinks followed, a dot-dot applied to the real directory), and a case variant counts as
 * the same path. A path that exists but cannot be resolved is refused.
 */
function refuseEngineOwnedWrite(rawPath, roots, cwd) {
  if (!roots || roots.length === 0) return null;
  if (typeof rawPath !== "string" || rawPath === "") return null;
  const refusal = function (why) {
    return "write blocked (engine-owned path): '" + rawPath + "' " + why +
      ". Files the engine runs, and the agent CLI's own configuration, are never written by the agent.";
  };
  const base = realDeepest(resolve(cwd || process.cwd()));
  if (base === null) return refusal("cannot be checked");
  const lexical = isAbsolute(rawPath) ? resolve(rawPath) : resolve(base, rawPath);
  const real = realDeepest(lexical);
  if (real === null) return refusal("cannot be resolved, so it cannot be checked");
  const targets = [lexical, real];
  if (rawPath.split(SEPARATOR).includes("..")) {
    const viaDotDot = realWithDotDot(rawPath, base);
    if (viaDotDot === null) return refusal("cannot be resolved, so it cannot be checked");
    targets.push(viaDotDot);
  }
  const inside = function (target, root) {
    const rel = relative(root, target);
    return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
  };
  for (const root of roots) {
    const rootForms = [resolve(root)];
    const realRoot = realDeepest(resolve(root));
    if (realRoot !== null && realRoot !== rootForms[0]) rootForms.push(realRoot);
    for (const rootForm of rootForms) {
      for (const target of targets) {
        if (inside(target, rootForm) || inside(target.toLowerCase(), rootForm.toLowerCase())) {
          return refusal("is a path the engine owns (" + root + ")");
        }
      }
    }
  }
  return null;
}

/** Whether "text" matches "pattern", where "*" stands for anything, "/" included. */
function wildcardMatches(pattern, text) {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (pattern[p] === "*") {
      star = p++;
      mark = t;
    } else if (pattern[p] === text[t]) {
      p++;
      t++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++mark;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/**
 * Refusal text when a native file tool names a path that really leads outside the fence's roots
 * or to a denied file, or null. A committed link is judged by its target, not by its name.
 * A path that cannot be resolved (a dangling link among them) is refused.
 */
function refuseFencedPath(rawPath, fence, roots, deny, cwd) {
  if (!fence || typeof rawPath !== "string" || rawPath === "") return null;
  const refusal = function (why) {
    return "file access blocked (workspace fence): '" + rawPath + "' " + why +
      ". The file tools reach only the checkout and the run's temporary directory.";
  };
  const base = realDeepest(resolve(cwd || process.cwd()));
  if (base === null) return refusal("cannot be checked");
  const targets = [realDeepest(isAbsolute(rawPath) ? resolve(rawPath) : resolve(base, rawPath))];
  if (rawPath.split(SEPARATOR).includes("..")) targets.push(realWithDotDot(rawPath, base));
  for (const target of targets) {
    if (target === null) return refusal("cannot be resolved, so it cannot be checked");
    const names = [target];
    let contained = false;
    for (const root of roots) {
      const realRoot = realDeepest(resolve(root));
      if (realRoot === null) continue;
      const rel = relative(realRoot, target);
      if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) continue;
      contained = true;
      names.push(rel);
    }
    if (!contained) return refusal("leads outside them");
    if (deny.some((pattern) => names.some((name) => wildcardMatches(pattern, name)))) {
      return refusal("leads to a file the agent may not use");
    }
  }
  return null;
}

/**
 * Refusal text when the write policy path is not a plain, singly linked file, or null. The file
 * sits in a directory the shell can write; the engine creates it before any shell starts and
 * publishes into it in place, so anything else at that name is tampering. A FIFO there would
 * block the policy read until the hook times out, which the CLI treats as a non-blocking error
 * and lets the write through, so it is refused before it is opened. Missing is not refused: the
 * policy has not been published yet.
 */
function writePolicyFileRefusal(policyPath) {
  const refusal = "write blocked (write-policy guardrail): the write policy file is not a plain file with a single link, so no write can be checked. No write is allowed until the policy is restored.";
  try {
    const info = lstatSync(policyPath);
    return info.isFile() && info.nlink === 1 ? null : refusal;
  } catch (err) {
    return err && err.code === "ENOENT" ? null : refusal;
  }
}

const SUBAGENT_GIT_SUBCOMMANDS = new Set(${JSON.stringify(SUBAGENT_GIT_SUBCOMMANDS)});

/**
 * The subcommand a call to the git tool runs, read from its arguments the way the tool reads
 * them: "command" as one word, or a "git ..." command line, then "args", with leading
 * "git" words dropped. The command line is split on spaces only, so any spelling the tool
 * would split differently (a quote, a tab) yields a word that is no subcommand, and is refused.
 */
function gitSubcommandOf(input) {
  if (!input || typeof input !== "object") return "";
  const words = [];
  if (typeof input.command === "string") {
    if (input.command.startsWith("git ")) {
      for (const word of input.command.split(" ")) if (word !== "") words.push(word);
    } else {
      words.push(input.command);
    }
  }
  if (Array.isArray(input.args)) words.push(...input.args);
  while (words[0] === "git") words.shift();
  return typeof words[0] === "string" ? words[0] : "";
}

function createGateHooks(config) {
  const deniedTools = new Set(config.deniedTools);
  return {
    beforeTool(event) {
      // the native shell: opencode keeps it in the tool list (its free tier needs it)
      // and this keeps it from ever running, in every session
      if (event.kind === "bash") {
        return gateDeny("the native bash tool is disabled in " + config.productName + " runs.");
      }

      // web access, for every session: a fetch is how a prompt-injected agent would
      // carry a file or a credential out. a search has no host to check, so it is
      // refused outright
      if (event.kind === "webfetch") {
        const refusal = webFetchRefusal(event.url, config.webFetchHosts);
        if (!refusal) return gateAllow();
        if (config.onWebFetchRefusal) config.onWebFetchRefusal(refusal.host);
        return gateDeny(refusal.message);
      }
      if (event.kind === "websearch") {
        return gateDeny("the native " + event.tool + " tool is disabled in " + config.productName + " runs.");
      }

      if (event.kind === "read") {
        for (const rawPath of event.readPaths) {
          const fenced = config.nativeFence &&
            refuseFencedPath(rawPath, config.nativeFence,
              config.nativeFence.roots.concat(config.nativeFence.readRoots || []),
              config.nativeFence.readDeny, event.cwd);
          if (fenced) return gateDeny(fenced);
        }
        return gateAllow();
      }

      // write-path enforcement applies to every session, the orchestrator included, since it
      // does most of the writing, so it precedes the subagent-only deny below
      if (event.kind === "write") {
        // subagents are read-only, unconditionally and before the path policy (which only
        // constrains guarded modes): they share the orchestrator's working tree, and file
        // mutations are reserved for it
        if (event.isSubagent) {
          return gateDeny(
            "subagent attempted a native file write via '" + event.tool + "'. " +
              "subagents are read-only: they share the orchestrator's in-process working tree, " +
              "and file mutations are reserved for the orchestrator. " +
              "report findings back to the orchestrator and let it perform the write."
          );
        }
        // before the policy, which only exists for the guarded modes: these paths are fenced in all of them
        for (const rawPath of event.writePaths) {
          const owned = refuseEngineOwnedWrite(rawPath, config.engineOwnedPaths, event.cwd);
          if (owned) return gateDeny(owned);
        }
        if (config.nativeFence) {
          // targets that cannot be read cannot be fenced
          if (event.unparsedPatch) {
            return gateDeny(
              "file access blocked (workspace fence): this patch's file headers could not be " +
                "parsed, so its targets cannot be checked. Use the write or edit tool instead."
            );
          }
          for (const rawPath of event.writePaths) {
            const fenced = refuseFencedPath(rawPath, config.nativeFence, config.nativeFence.roots,
              config.nativeFence.writeDeny, event.cwd);
            if (fenced) return gateDeny(fenced);
          }
        }
        const unusable = writePolicyFileRefusal(config.writePolicyPath);
        if (unusable) return gateDeny(unusable);
        const policy = readWritePolicy(config.writePolicyPath);
        if (!policy) return gateAllow();
        // a patch whose targets cannot be read must not sail through unchecked
        if (event.unparsedPatch) {
          return gateDeny(
            "write blocked (Terraform-only guardrail): this patch's file headers could not be parsed, " +
              "so its targets cannot be checked against the allowed paths. Use the write or edit tool instead."
          );
        }
        // a write with no resolvable path (an unexpected shape from a future runtime version) is
        // passed through: the push-time guardrails still catch it, and failing closed on an
        // unknown shape would break the run
        for (const rawPath of event.writePaths) {
          const refusal = refuseWrite(policy, rawPath, policy.root);
          if (refusal) return gateDeny(refusal);
        }
        return gateAllow();
      }

      // state-changing MCP tools are the orchestrator's alone
      if (!event.isSubagent) return gateAllow();
      if (event.bareTool === "git") {
        const subcommand = gitSubcommandOf(event.input);
        if (SUBAGENT_GIT_SUBCOMMANDS.has(subcommand)) return gateAllow();
        return gateDeny(
          "subagent attempted 'git " + subcommand + "'. subagents are read-only: they share the " +
            "orchestrator's working tree and history, so the git tool runs only these for them: " +
            Array.from(SUBAGENT_GIT_SUBCOMMANDS).join(", ") + ". " +
            "report findings back to the orchestrator and let it perform the change."
        );
      }
      if (!deniedTools.has(event.bareTool)) return gateAllow();
      return gateDeny(
        "subagent attempted to call denied tool '" + event.bareTool + "'. " +
          "subagents share the orchestrator's in-process working tree and toolState; " +
          "state-changing MCP tools (checkout_pr, push_branch, create_pull_request_review, " +
          "report_progress, etc.) are reserved for the orchestrator. " +
          "report findings back to the orchestrator and let it perform the mutation."
      );
    },
  };
}
`;
