// A golden-fix session: the real MCP server in Remediate mode, a real checkout whose remote is a
// bare repository on disk, and the REAL scanners behind `terraform_scan` and
// `terraform_verify_remediation`. A scripted client plays the model: it scans, edits the tree to a
// hand-written outcome, commits, calls the re-scan and the push, and reads what each said and what
// the remote holds afterwards. Nothing here is a model, a cloud or GitHub.
//
// Opt-in like the plan oracle: `ARKWARDEN_GOLDEN_FIXES=1`, and with it a missing scanner is an
// error, never a skip, because a suite that quietly checks nothing is worse than one that is off.

import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
// biome-ignore lint/style/noRestrictedImports: decode reads the tool reply; the rule guards encode, which throws on unpaired surrogates
import { decode } from "@toon-format/toon";
import { buildLocalContext } from "#app/mcp/buildLocalContext";
import { buildLocalTools } from "#app/mcp/localServer";
import { startMcpHttpServer, type ToolContext } from "#app/mcp/server";
import { type LocalRemote, makeLocalRemote } from "./localRemote.ts";
import { connectScripted, type ScriptedClient } from "./scriptedMcp.ts";

export const GOLDEN_ROOT = join(import.meta.dirname, "..", "golden-fixes");
export const GOLDEN_ENABLED = process.env.ARKWARDEN_GOLDEN_FIXES === "1";

/** the binaries the suite needs, or the reason one is missing */
export function missingTools(): string[] {
  const need: [string, string[]][] = [
    ["terraform", ["version"]],
    ["tofu", ["version"]],
    ["trivy", ["--version"]],
    ["checkov", ["--version"]],
  ];
  return need.filter(([bin, args]) => spawnSync(bin, args).status !== 0).map(([bin]) => bin);
}

export interface Expect {
  /** the severity floor the scan and the group are cut at */
  severity: "low" | "medium" | "high" | "critical";
  /** every file the fix may touch, exactly */
  files: string[];
  maxAdded: number;
  maxDeleted: number;
  /** a bad case with several files: the file whose group the model fixes */
  groupFile?: string;
  /** the gate does not refuse this today: the case stays as `it.fails` and says why */
  knownGap?: string;
  /** a bad case the scanners alone clear: the re-scan comes back clean before the gate refuses */
  verifyFirst?: boolean;
  /** scanner rule ids (`trivy:AWS-0132`) that must fire before and be gone after */
  resolves: string[];
  /** for a bad patch: why it must be refused and by which gate */
  refusedBy?: string;
  /** the tool whose reply carries the refusal: "verify" | "push" */
  at?: "verify" | "push";
}

export interface GoldenCase {
  cloud: string;
  name: string;
  dir: string;
  expect: Expect;
}

export function loadCases(cloud: string, prefix: "golden-" | "bad-"): GoldenCase[] {
  const root = join(GOLDEN_ROOT, cloud);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith(prefix))
    .map((d) => {
      const dir = join(root, d.name);
      return {
        cloud,
        name: d.name,
        dir,
        expect: JSON.parse(readFileSync(join(dir, "expect.json"), "utf8")) as Expect,
      };
    });
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (e.isFile()) out.push(relative(dir, join(e.parentPath, e.name)).replace(/\\/g, "/"));
  }
  return out.sort();
}

/** make `work` hold exactly the files of `tree` (and nothing else a case put there) */
export function applyTree(
  work: string,
  tree: string,
  keep: readonly string[] = ["README.md"],
): void {
  // init output a scan left behind (a `.terraform` directory, the lock file) is not the model's to
  // delete: the engine removes it itself before it judges a push
  const initOutput = (f: string) => f.startsWith(".terraform/") || f === ".terraform.lock.hcl";
  for (const f of walk(work)) {
    if (f.startsWith(".git/") || keep.includes(f) || initOutput(f)) continue;
    rmSync(join(work, f), { force: true });
  }
  cpSync(tree, work, { recursive: true });
}

export type GoldenSession = {
  remote: LocalRemote;
  client: ScriptedClient;
  /** what `terraform_scan` returned, decoded */
  scan: (args?: Record<string, unknown>) => Promise<Scan>;
  /** `terraform_verify_remediation` for these ids, decoded */
  verify: (ids: string[]) => Promise<Verify>;
  close: () => Promise<void>;
};

export type Scan = {
  groups: { id: string; file: string; branch: string; concern_ids: string[]; rule_ids: string[] }[];
  summary: { total: number };
};
export type Verify = {
  verified: boolean;
  resolved: string[];
  remaining: string[];
  unverifiable: unknown[];
  has_regressions: boolean;
  regressions: string[];
};

function decodeReply(text: string): unknown {
  return decode(text);
}

/**
 * Open a session on a fresh repository holding `before` on `main`. The caller then plays the
 * model. The process moves into the checkout, as the Action does; `close` moves it back.
 */
export async function openSession(
  before: string,
  opts: { mode?: string; severity?: string } = {},
): Promise<GoldenSession> {
  const remote = makeLocalRemote();
  // a real checkout ignores `terraform init` output, and the engine tracks that output itself: the
  // harness must neither commit nor delete it
  writeFileSync(join(remote.work, ".git", "info", "exclude"), ".terraform/\n.terraform.lock.hcl\n");
  applyTree(remote.work, before);
  remote.inWork("add", "-A");
  remote.inWork("commit", "-q", "-m", "the repository as found");
  remote.inWork("push", "-q", "origin", "main");
  const cwd = process.cwd();
  process.chdir(remote.work);

  // scan and re-scan are the real tools over the checkout (`terraform_scan`,
  // `terraform_verify_remediation`), on the same tool state the push gate reads
  const local = buildLocalContext({ cwd: remote.work });
  const localTools = buildLocalTools(local);
  const toolState = local.toolState;
  toolState.pushUrl = remote.bare;
  toolState.originUrl = remote.bare;
  toolState.initialHead = { kind: "branch", name: "main" };
  toolState.initialSha = remote.inWork("rev-parse", "HEAD");
  const ctx = {
    agentId: "claude",
    repo: { owner: "octo", name: "repo", fullName: "octo/repo", data: { default_branch: "main" } },
    payload: {
      event: { trigger: "unknown" },
      mode: opts.mode ?? "Remediate",
      shell: "restricted",
      push: "restricted",
      model: "anthropic/claude-opus-4",
      ...(opts.severity ? { severityThreshold: opts.severity } : {}),
    },
    // a repository with no open pull requests: the listing the scan and the caps read
    octokit: { rest: { pulls: { list: () => undefined } }, paginate: async () => [] },
    githubInstallationToken: "ghs_installation",
    gitToken: "ghs_git",
    apiToken: "api_jwt",
    modes: [],
    postCheckoutScript: null,
    prepushScript: null,
    prApproveEnabled: false,
    modeInstructions: {},
    toolState,
    runId: undefined,
    mcpServerUrl: "",
    mcpServerToken: "",
    tmpdir: remote.root,
    oss: false,
    plan: "none",
    resolvedModel: "anthropic/claude-opus-4",
  } as unknown as ToolContext;
  const server = await startMcpHttpServer(ctx);
  const client = await connectScripted(server.url, server.token);
  const runLocal = async (name: string, args: Record<string, unknown>) => {
    const tool = localTools.find((t) => t.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    const reply = (await (tool as unknown as { execute: (a: unknown) => Promise<unknown> }).execute(
      args,
    )) as { content: { text?: string }[] };
    return decodeReply(reply.content.map((c) => c.text ?? "").join("\n"));
  };
  return {
    remote,
    client,
    scan: async (args = {}) => (await runLocal("terraform_scan", args)) as Scan,
    verify: async (ids) =>
      (await runLocal("terraform_verify_remediation", { concern_ids: ids })) as Verify,
    close: async () => {
      await client.close();
      await server[Symbol.asyncDispose]();
      process.chdir(cwd);
      remote.remove();
    },
  };
}

/** put `tree` into the checkout and commit it on `branch`, created from main */
export function commitFix(s: GoldenSession, branch: string, tree: string): void {
  s.remote.inWork("checkout", "-q", "-b", branch);
  applyTree(s.remote.work, tree);
  s.remote.inWork("add", "-A");
  s.remote.inWork("commit", "-q", "-m", `fix: ${branch}`);
}

/**
 * validate a tree with one binary, in a scratch copy so no `.terraform` lands in the checkout.
 * `TF_CLI_CONFIG_FILE` (a filesystem mirror) is read from `ARKWARDEN_TF_CLI_CONFIG` when set, so
 * the run needs no registry.
 */
export function validateTree(
  bin: "terraform" | "tofu",
  tree: string,
): { ok: boolean; errors: string[]; warnings: string[] } {
  const scratch = mkdtempSync(join(tmpdir(), "arkwarden-golden-"));
  try {
    cpSync(tree, scratch, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TF_IN_AUTOMATION: "1",
      TF_INPUT: "0",
      ...(process.env.ARKWARDEN_TF_CLI_CONFIG
        ? { TF_CLI_CONFIG_FILE: process.env.ARKWARDEN_TF_CLI_CONFIG }
        : {}),
    };
    const init = spawnSync(bin, ["init", "-backend=false", "-input=false", "-no-color"], {
      cwd: scratch,
      env,
      encoding: "utf8",
    });
    if (init.status !== 0) {
      return {
        ok: false,
        errors: [`init: ${(init.stderr || init.stdout).slice(0, 400)}`],
        warnings: [],
      };
    }
    const v = spawnSync(bin, ["validate", "-json", "-no-color"], {
      cwd: scratch,
      env,
      encoding: "utf8",
    });
    const parsed = JSON.parse(v.stdout) as {
      valid: boolean;
      diagnostics?: { severity: string; summary: string; detail?: string }[];
    };
    const diag = parsed.diagnostics ?? [];
    return {
      ok: parsed.valid,
      errors: diag.filter((d) => d.severity === "error").map((d) => d.summary),
      warnings: diag.filter((d) => d.severity === "warning").map((d) => d.summary),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** `terraform fmt -check -recursive` on a tree: the files it would rewrite */
export function fmtDirty(tree: string): string[] {
  const r = spawnSync("terraform", ["fmt", "-check", "-recursive", "-no-color", tree], {
    encoding: "utf8",
  });
  return r.stdout.split("\n").filter(Boolean);
}

export function writeFile(root: string, rel: string, content: string): void {
  const p = join(root, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, content);
}
