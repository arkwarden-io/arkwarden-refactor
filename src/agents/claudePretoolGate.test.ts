import { spawnSync } from "node:child_process";

it("gives every gate hook a timeout long enough for a cold start on a loaded runner", () => {
  // the CLI treats a timed-out hook as non-blocking, so a short timeout turns a
  // slow start into an allow
  const settings = buildClaudePretoolGateSettings("/tmp/gate.mjs", []);
  for (const entry of settings.hooks.PreToolUse) {
    for (const hook of entry.hooks) expect(hook.timeout).toBeGreaterThanOrEqual(30);
  }
});

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isPathAllowed } from "@arkwarden/sandbox/glob";
import { describe, expect, it } from "vitest";
import {
  buildClaudePretoolGateSettings,
  buildClaudePretoolGateSource,
  CLAUDE_WRITE_TOOL_NAMES,
} from "#app/agents/claudePretoolGate";
import {
  buildOpencodeSubagentGateSource,
  OPENCODE_WRITE_TOOL_NAMES,
} from "#app/agents/opencodePlugin";
import { VENDORED_MODULE_PATHS } from "#app/mcp/guardrails";

// Both gate sources embed the per-run deny set (derived from each tool's
// `mutates` flag) verbatim, rather than a hand-maintained list compiled into the
// source. These lock the embedding so a derivation change can't silently produce
// a gate with the wrong deny set.
describe("subagent gate source generation", () => {
  const DENIED = ["push_branch", "checkout_pr", "report_progress"];

  it("embeds exactly the passed deny set into the claude PreToolUse hook source", () => {
    const src = buildClaudePretoolGateSource(DENIED, "/tmp/policy.json");
    expect(src).toContain(`new Set(${JSON.stringify(DENIED)})`);
    // still keys off agent_id (the subagent discriminator) and blocks with exit 2
    expect(src).toContain("agent_id");
    expect(src).toContain("process.exit(2)");
  });

  it("embeds exactly the passed deny set into the opencode plugin source", () => {
    const src = buildOpencodeSubagentGateSource(DENIED, "/tmp/policy.json");
    expect(src).toContain(`new Set(${JSON.stringify(DENIED)})`);
    // gate keys off the first-seen orchestrator session and throws on a denied call
    expect(src).toContain("orchestratorSessionID");
    expect(src).toContain("tool.execute.before");
  });

  // bash stays in opencode's tool list (Zen's free tier requires it), so the
  // plugin is what keeps it from ever running — in every session, and even
  // when no session id arrives.
  it("throws on every native bash call from the opencode plugin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "arkwarden-oc-gate-"));
    const pluginPath = join(dir, "gate.ts");
    writeFileSync(pluginPath, buildOpencodeSubagentGateSource(DENIED, join(dir, "none.json")));
    const plugin = (await import(pathToFileURL(pluginPath).href)) as {
      default: () => Promise<{
        "tool.execute.before": (input: object, output: object) => Promise<void>;
      }>;
    };
    const hooks = await plugin.default();
    const onToolCall = hooks["tool.execute.before"];
    await expect(onToolCall({ tool: "bash", sessionID: "orchestrator" }, {})).rejects.toThrow(
      "native bash tool is disabled",
    );
    await expect(onToolCall({ tool: "bash" }, {})).rejects.toThrow("native bash tool is disabled");
    await expect(
      onToolCall({ tool: "read", sessionID: "orchestrator" }, {}),
    ).resolves.toBeUndefined();
  });

  it("refuses a native file write from a subagent session, whatever the policy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "arkwarden-oc-gate-"));
    const pluginPath = join(dir, "gate.ts");
    // no policy file: the orchestrator's writes pass untouched, a subagent's do not
    writeFileSync(pluginPath, buildOpencodeSubagentGateSource(DENIED, join(dir, "none.json")));
    const plugin = (await import(pathToFileURL(pluginPath).href)) as {
      default: () => Promise<{
        "tool.execute.before": (input: object, output: object) => Promise<void>;
      }>;
    };
    const onToolCall = (await plugin.default())["tool.execute.before"];
    const args = { filePath: join(dir, "main.tf") };
    // the first session seen is the orchestrator
    await expect(
      onToolCall({ tool: "read", sessionID: "orchestrator" }, {}),
    ).resolves.toBeUndefined();
    await expect(
      onToolCall({ tool: "edit", sessionID: "orchestrator" }, { args }),
    ).resolves.toBeUndefined();
    for (const tool of ["write", "edit", "patch"]) {
      await expect(onToolCall({ tool, sessionID: "subagent" }, { args })).rejects.toThrow(
        "subagents are read-only",
      );
    }
  });

  // for gpt-* models opencode removes edit and write and leaves apply_patch (args: { patchText })
  // as the only native writer, so a gate that does not know the name allows every write
  it("gates apply_patch and multiedit like the other write tools, patch targets included", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "arkwarden-oc-gate-")));
    const policyPath = join(dir, "policy.json");
    writeFileSync(
      policyPath,
      JSON.stringify({
        root: dir,
        mode: "Remediate",
        allowed: ["**/*.tf"],
        protected: ["prod/**"],
        vendored: [],
      }),
    );
    const pluginPath = join(dir, "gate.ts");
    writeFileSync(pluginPath, buildOpencodeSubagentGateSource(DENIED, policyPath));
    const plugin = (await import(pathToFileURL(pluginPath).href)) as {
      default: () => Promise<{
        "tool.execute.before": (input: object, output: object) => Promise<void>;
      }>;
    };
    const onToolCall = (await plugin.default())["tool.execute.before"];
    await onToolCall({ tool: "read", sessionID: "orchestrator" }, {});
    const patch = (...lines: string[]) => ({
      args: { patchText: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") },
    });

    await expect(
      onToolCall(
        { tool: "apply_patch", sessionID: "orchestrator" },
        patch("*** Update File: main.tf"),
      ),
    ).resolves.toBeUndefined();
    await expect(
      onToolCall(
        { tool: "apply_patch", sessionID: "orchestrator" },
        patch("*** Update File: main.tf", "*** Add File: prod/x.tf"),
      ),
    ).rejects.toThrow("protected_paths");
    // a rename writes its destination
    await expect(
      onToolCall(
        { tool: "apply_patch", sessionID: "orchestrator" },
        patch("*** Update File: main.tf", "*** Move to: scripts/run.sh"),
      ),
    ).rejects.toThrow("outside the allowed paths");
    await expect(
      onToolCall(
        { tool: "apply_patch", sessionID: "orchestrator" },
        patch("*** Delete File: ../outside.tf"),
      ),
    ).rejects.toThrow("outside the repository workspace");
    await expect(
      onToolCall(
        { tool: "apply_patch", sessionID: "orchestrator" },
        { args: { patchText: "no headers at all" } },
      ),
    ).rejects.toThrow("could not be parsed");
    await expect(
      onToolCall(
        { tool: "multiedit", sessionID: "orchestrator" },
        { args: { filePath: join(dir, "run.sh") } },
      ),
    ).rejects.toThrow("outside the allowed paths");
    // a subagent never writes
    await expect(
      onToolCall({ tool: "apply_patch", sessionID: "subagent" }, patch("*** Update File: main.tf")),
    ).rejects.toThrow("subagents are read-only");
    // a tool this gate has no name for, whose arguments are a patch, is a writer all the same
    await expect(
      onToolCall(
        { tool: "future_patch", sessionID: "orchestrator" },
        patch("*** Add File: prod/y.tf"),
      ),
    ).rejects.toThrow("protected_paths");
    // reads carry a path too and stay out of the write policy
    await expect(
      onToolCall(
        { tool: "read", sessionID: "orchestrator" },
        { args: { filePath: join(dir, "prod", "x.tf") } },
      ),
    ).resolves.toBeUndefined();
  });

  it("gates opencode's write tools against the same policy file", () => {
    const src = buildOpencodeSubagentGateSource(DENIED, "/run/policy.json");
    expect(src).toContain(`new Set(${JSON.stringify(OPENCODE_WRITE_TOOL_NAMES)})`);
    expect(src).toContain('"/run/policy.json"');
    // the orchestrator session must be captured before the write branch can
    // return, or a write arriving first would redefine which session is the
    // orchestrator and defeat the subagent deny.
    const captureAt = src.indexOf("orchestratorSessionID = sessionID");
    const writeBranchAt = src.indexOf("WRITE_TOOLS.has(tool)");
    expect(captureAt).toBeGreaterThan(-1);
    expect(writeBranchAt).toBeGreaterThan(captureAt);
  });

  it("extracts patch targets, which carry no path argument", () => {
    // opencode's `patch` schema is { patchText } with targets encoded as
    // `*** Update File: <path>` headers. Reading only filePath/path would
    // return nothing and let a patch rewrite protected files unchecked.
    const src = buildOpencodeSubagentGateSource(DENIED, "/run/policy.json");
    expect(src).toContain("patchText");
    expect(src).toContain("Add|Update|Delete");
    // an unparseable patch must refuse, not pass through
    expect(src).toContain("unparsedPatch");
  });

  it("reflects the deny set verbatim — no stale tool names are hardcoded", () => {
    const empty = buildClaudePretoolGateSource([], "/tmp/policy.json");
    expect(empty).toContain("new Set([])");
    // an empty deny set must not smuggle in any real tool name
    expect(empty).not.toMatch(/new Set\(\[[^\]]*(push_branch|checkout_pr)/);
  });
});

/**
 * The write-time path gate. These run the GENERATED script for real — node,
 * stdin, exit code — rather than asserting on its source text, because the
 * contract that matters is the hook contract (exit 0 allow / exit 2 block), not
 * the string we happened to emit.
 */
describe("write-path gate", () => {
  const TF_ONLY = ["**/*.tf", "**/*.tfvars"];
  const VENDORED = [...VENDORED_MODULE_PATHS];
  const DENIED_FOR_WRITE = ["push_branch"];
  const guarded = {
    mode: "Remediate",
    allowed: TF_ONLY,
    protected: [],
    vendored: VENDORED,
  };

  function harness(policy: Record<string, unknown> | null) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "arkwarden-gate-")));
    const policyPath = join(dir, "policy.json");
    if (policy !== null) {
      // the repo root the gate resolves every glob against defaults to this
      // harness dir, so tests read like writes inside a real checkout.
      writeFileSync(policyPath, JSON.stringify({ root: dir, ...policy }));
    }
    const scriptPath = join(dir, "gate.mjs");
    writeFileSync(scriptPath, buildClaudePretoolGateSource(DENIED_FOR_WRITE, policyPath));
    return { dir, scriptPath };
  }

  /** invoke the gate exactly as claude-code would, returning its exit code. */
  function runGate(
    policy: Record<string, unknown> | null,
    payload: Record<string, unknown>,
    onDir?: (dir: string) => void,
  ): { status: number; stderr: string } {
    const { dir, scriptPath } = harness(policy);
    onDir?.(dir);
    const result = spawnSync(process.execPath, [scriptPath], {
      input: JSON.stringify({ cwd: dir, ...payload }),
      encoding: "utf8",
    });
    return { status: result.status ?? -1, stderr: result.stderr ?? "" };
  }

  function write(file: string) {
    return { tool_name: "Write", tool_input: { file_path: file } };
  }

  it("allows a Terraform write inside the allow-list", () => {
    expect(runGate(guarded, write("main.tf")).status).toBe(0);
    expect(runGate(guarded, write("modules/vpc/variables.tf")).status).toBe(0);
  });

  it("blocks a write outside the allow-list", () => {
    const { status, stderr } = runGate(guarded, write(".github/workflows/deploy.yml"));
    expect(status).toBe(2);
    expect(stderr).toContain("Terraform-only guardrail");
    expect(stderr).toContain("Remediate");
  });

  it("blocks a protected path even when the allow-list would permit it", () => {
    // the exact gap the push-time gate leaves open: prod.tf matches **/*.tf, so
    // only the protected deny-list stops it — and it must stop it at write time.
    const policy = { ...guarded, protected: ["prod/**"] };
    const { status, stderr } = runGate(policy, write("prod/database.tf"));
    expect(status).toBe(2);
    expect(stderr).toContain("protected-paths guardrail");
  });

  it("blocks edits to fetched (vendored) module code", () => {
    const { status, stderr } = runGate(guarded, write(".terraform/modules/vpc/main.tf"));
    expect(status).toBe(2);
    expect(stderr).toContain("read-only module guardrail");
  });

  it("blocks a write that escapes the workspace", () => {
    const { status, stderr } = runGate(guarded, write("../../../etc/cron.d/payload"));
    expect(status).toBe(2);
    expect(stderr).toContain("outside the repository workspace");
  });

  it("gates the orchestrator, not just subagents", () => {
    // no agent_id — a main-thread write. the subagent deny keys off agent_id,
    // but path enforcement must not, or the orchestrator (which does most of
    // the writing) would be entirely ungated.
    const { status } = runGate(guarded, write("Makefile"));
    expect(status).toBe(2);
  });

  it("blocks subagent native writes even where the orchestrator may write", () => {
    // the subagent read-only contract was prose-only for native file writes: a
    // prompt-injected lens could Write/Edit any path the mode's policy allowed.
    // agent_id present → refuse before the path policy is even consulted.
    const { status, stderr } = runGate(guarded, {
      ...write("main.tf"), // inside the allow-list — orchestrator could write it
      agent_id: "agent_lens_1",
    });
    expect(status).toBe(2);
    expect(stderr).toContain("read-only");
    expect(stderr).toContain("report findings back to the orchestrator");
  });

  it("blocks subagent native writes when no guarded mode is active", () => {
    // with no policy at all, the write branch previously exited 0 before the
    // agent_id discriminator ran — any path was writable from a subagent.
    const { status, stderr } = runGate(null, {
      ...write("notes.md"),
      agent_id: "agent_lens_1",
    });
    expect(status).toBe(2);
    expect(stderr).toContain("read-only");
  });

  it("does not restrict writes when no guarded mode has been selected", () => {
    // policy published with an empty mode (the "no restriction" signal) and the
    // policy file absent entirely — both must pass a non-Terraform write.
    expect(
      runGate({ mode: "", allowed: [], protected: [], vendored: [] }, write("notes.md")).status,
    ).toBe(0);
    expect(runGate(null, write("notes.md")).status).toBe(0);
  });

  it("covers every write tool the settings matcher registers", () => {
    for (const tool of CLAUDE_WRITE_TOOL_NAMES) {
      const key = tool === "NotebookEdit" ? "notebook_path" : "file_path";
      const { status } = runGate(guarded, {
        tool_name: tool,
        tool_input: { [key]: "forbidden.md" },
      });
      expect(status, `${tool} must be gated`).toBe(2);
    }
  });

  it("leaves unrelated tools alone", () => {
    expect(
      runGate(guarded, {
        tool_name: "Read",
        tool_input: { file_path: "notes.md" },
      }).status,
    ).toBe(0);
  });

  it("registers both the MCP and write-tool matchers", () => {
    const settings = buildClaudePretoolGateSettings("/tmp/gate.mjs", []);
    const matchers = settings.hooks.PreToolUse.map((h) => h.matcher);
    expect(matchers).toContain("^mcp__arkwarden__");
    expect(matchers).toContain(`^(${CLAUDE_WRITE_TOOL_NAMES.join("|")})$`);
  });

  it("blocks a write redirected outside the workspace by a symlink", () => {
    // the one escape with NO push-time backstop: the file lands outside the
    // work tree, so `git diff --name-only` never reports it and the push gates
    // cannot see it. Purely lexical resolve() would accept `link/pwn.tf`.
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "arkwarden-outside-")));
    let linked = false;
    const { status, stderr } = runGate(guarded, write("link/pwn.tf"), (dir) => {
      try {
        symlinkSync(outside, join(dir, "link"), "junction");
        linked = true;
      } catch {
        // symlink creation can require privileges on Windows; skip assertion
      }
    });
    if (!linked) return;
    expect(status).toBe(2);
    expect(stderr).toContain("outside the repository workspace");
  });

  it("blocks an absolute path on a different root", () => {
    // path.relative returns an ABSOLUTE path when the roots differ (another
    // Windows drive, or a UNC share), which would otherwise sail through the
    // `../` check and match **/*.tf.
    const other =
      process.platform === "win32" ? "\\\\\\\\server\\\\share\\\\pwn.tf" : "/etc/pwn.tf";
    expect(runGate(guarded, write(other)).status).toBe(2);
  });

  it("blocks deny-listed paths regardless of case", () => {
    // macOS and Windows resolve PROD/main.tf to the same file as prod/main.tf.
    // The deny-lists must not be case-sensitive or they fail OPEN.
    const policy = { ...guarded, protected: ["prod/**"] };
    const { status, stderr } = runGate(policy, write("PROD/main.tf"));
    expect(status).toBe(2);
    expect(stderr).toContain("protected-paths guardrail");
    expect(runGate(guarded, write(".TERRAFORM/modules/vpc/main.tf")).status).toBe(2);
  });

  it("fails closed on a malformed policy rather than allowing the write", () => {
    // a policy with a mode but missing arrays previously threw inside the
    // stdin handler, exiting 1 — which the hook contract treats as "continue
    // with the tool call", i.e. fail open.
    const malformed = {
      mode: "Remediate",
      allowed: null,
      protected: "nope",
      vendored: 3,
    };
    expect(runGate(malformed, write("anything.tf")).status).toBe(2);
  });

  it("keeps glob semantics identical to the push-time guardrails", () => {
    // the gate embeds globToRegex via Function.prototype.toString; this proves
    // the embedded copy still decides the same way as the imported original.
    const cases = ["main.tf", "modules/a/b/c.tf", "deploy.yml", "a.tfvars", "x/y/z.md"];
    for (const path of cases) {
      const viaGuardrails = isPathAllowed(path, TF_ONLY);
      const viaGate = runGate(guarded, write(path)).status === 0;
      expect(viaGate, `disagreement on ${path}`).toBe(viaGuardrails);
    }
  });
});

describe("gate hook hardening", () => {
  function setup() {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "arkwarden-gate-hard-")));
    return { dir, scriptPath: join(dir, "gate.mjs") };
  }

  /** run the registered hook command through a shell, as claude-code does. */
  function runRegistered(scriptPath: string, input: Record<string, unknown>) {
    const [entry] = buildClaudePretoolGateSettings(scriptPath, []).hooks.PreToolUse;
    const command = entry?.hooks[0]?.command ?? "";
    const result = spawnSync("sh", ["-c", command], {
      input: JSON.stringify(input),
      encoding: "utf8",
    });
    return { status: result.status ?? -1, stderr: result.stderr ?? "" };
  }

  it("runs the gate script through the registered command", () => {
    const { scriptPath } = setup();
    writeFileSync(scriptPath, buildClaudePretoolGateSource([], ""));
    expect(runRegistered(scriptPath, { tool_name: "mcp__arkwarden__read_file" }).status).toBe(0);
  });

  it("exits 2, not a non-blocking 1, when the gate script fails to load", () => {
    const { scriptPath } = setup();
    // a script that was overwritten with a diff: a SyntaxError when node loads it
    writeFileSync(scriptPath, "## Files (1)\n- x → lines 1-5\n");
    const { status, stderr } = runRegistered(scriptPath, { tool_name: "mcp__arkwarden__x" });
    expect(status).toBe(2);
    expect(stderr).toContain("gate failed to load");
  });

  it("exits 2 when the gate script is missing", () => {
    const { dir } = setup();
    expect(runRegistered(join(dir, "gone.mjs"), { tool_name: "Write" }).status).toBe(2);
  });

  it("does not append the web-fetch refusal log through a planted link", () => {
    const { dir, scriptPath } = setup();
    const victim = join(dir, "victim.sh");
    writeFileSync(victim, "#!/bin/sh\n");
    const log = join(dir, "refusals.log");
    symlinkSync(victim, log);
    writeFileSync(
      scriptPath,
      buildClaudePretoolGateSource([], "", {
        hosts: ["registry.terraform.io"],
        refusalLogPath: log,
      }),
    );
    const { status } = runRegistered(scriptPath, {
      tool_name: "WebFetch",
      tool_input: { url: "https://evil.example/x" },
    });
    expect(status).toBe(2);
    expect(readFileSync(victim, "utf8")).toBe("#!/bin/sh\n");
  });
});

// The write policy only restricts the guarded modes, and a native Write to a file the engine
// runs with the run's secrets is command execution in every mode. The gate refuses those paths
// whatever the policy says.
describe("engine-owned paths", () => {
  function setup(policy: Record<string, unknown> | null) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "arkwarden-owned-")));
    const home = join(root, "home");
    const repo = join(root, "repo");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(repo);
    const stopHook = join(home, "arkwarden-stop-hook.sh");
    writeFileSync(stopHook, "#!/bin/sh\n");
    const policyPath = join(home, "arkwarden-write-policy.json");
    if (policy) writeFileSync(policyPath, JSON.stringify({ root: repo, ...policy }));
    const owned = [stopHook, join(home, ".claude"), join(root, "action")];
    const scriptPath = join(root, "gate.mjs");
    writeFileSync(
      scriptPath,
      buildClaudePretoolGateSource(["push_branch"], policyPath, undefined, owned),
    );
    return { root, home, repo, stopHook, scriptPath };
  }

  function run(scriptPath: string, cwd: string, tool: string, input: Record<string, unknown>) {
    const result = spawnSync(process.execPath, [scriptPath], {
      input: JSON.stringify({ cwd, tool_name: tool, tool_input: input }),
      encoding: "utf8",
    });
    return { status: result.status ?? -1, stderr: result.stderr ?? "" };
  }

  const MODES: Array<[string, Record<string, unknown> | null]> = [
    ["no policy published", null],
    ["a policy with no mode", { mode: "" }],
    [
      "a guarded mode that allows every path",
      { mode: "Remediate", allowed: ["**"], protected: [], vendored: [] },
    ],
  ];

  for (const [label, policy] of MODES) {
    describe(label, () => {
      it("refuses a write to a harness file", () => {
        const { stopHook, repo, scriptPath } = setup(policy);
        for (const tool of ["Write", "Edit", "MultiEdit"]) {
          const { status, stderr } = run(scriptPath, repo, tool, { file_path: stopHook });
          expect(status).toBe(2);
          expect(stderr).toContain("engine-owned");
        }
      });

      it("refuses a write anywhere under an owned directory, and under one not yet created", () => {
        const { home, root, repo, scriptPath } = setup(policy);
        for (const target of [
          join(home, ".claude", "settings.json"),
          join(home, ".claude", "new", "deep.json"),
          join(root, "action", "dist", "entry.js"),
        ]) {
          expect(run(scriptPath, repo, "Write", { file_path: target }).status).toBe(2);
        }
        expect(
          run(scriptPath, repo, "NotebookEdit", {
            notebook_path: join(home, ".claude", "n.ipynb"),
          }).status,
        ).toBe(2);
      });

      it("refuses a relative path and a dot-dot path that reach one", () => {
        const { stopHook, repo, scriptPath } = setup(policy);
        expect(
          run(scriptPath, repo, "Write", { file_path: "../home/arkwarden-stop-hook.sh" }).status,
        ).toBe(2);
        expect(
          run(scriptPath, repo, "Write", {
            file_path: join(repo, "x", "..", "..", "home", "arkwarden-stop-hook.sh"),
          }).status,
        ).toBe(2);
        expect(stopHook).toContain("arkwarden-stop-hook.sh");
      });

      it("refuses a write through a symlink in the checkout that leads to one", () => {
        const { stopHook, home, repo, scriptPath } = setup(policy);
        symlinkSync(stopHook, join(repo, "hook-link"));
        symlinkSync(join(home, ".claude"), join(repo, "cfg"));
        expect(run(scriptPath, repo, "Write", { file_path: join(repo, "hook-link") }).status).toBe(
          2,
        );
        expect(
          run(scriptPath, repo, "Write", { file_path: join(repo, "cfg", "a.json") }).status,
        ).toBe(2);
      });

      it("still lets the agent write its own files, next to the harness's, and in the checkout", () => {
        const { home, repo, scriptPath } = setup(policy);
        const inPolicy = policy?.mode === "Remediate" ? "main.tf" : "notes.txt";
        expect(run(scriptPath, repo, "Write", { file_path: join(repo, inPolicy) }).status).toBe(0);
        // a guarded mode's own path policy keeps writes inside the checkout; that is not this fence
        if (policy?.mode === "Remediate") return;
        expect(
          run(scriptPath, repo, "Write", { file_path: join(home, "arkwarden-summary.md") }).status,
        ).toBe(0);
        expect(
          run(scriptPath, repo, "Write", { file_path: join(home, "arkwarden-learnings.md") })
            .status,
        ).toBe(0);
      });
    });
  }

  it("refuses a case variant of an owned path", () => {
    const { home, repo, scriptPath } = setup(null);
    expect(
      run(scriptPath, repo, "Write", { file_path: join(home, ".CLAUDE", "settings.json") }).status,
    ).toBe(2);
  });

  it("does not fence a sibling whose name merely starts like an owned one", () => {
    const { home, repo, scriptPath } = setup(null);
    expect(
      run(scriptPath, repo, "Write", { file_path: join(home, ".claude-notes.md") }).status,
    ).toBe(0);
  });
});
