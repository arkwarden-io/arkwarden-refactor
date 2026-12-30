import { existsSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { errorMessage } from "@arkwarden/core/errors";
import arg from "arg";
import { CLI_BIN, PRODUCT_SLUG } from "#app/brand";
import { startLocalMcpServer } from "#app/mcp/localServer";
import {
  applyLocalTreeTrust,
  SEVERITIES,
  type Severity,
  warnUnexpandableOrgSources,
} from "#app/scan/index";
import { setLogSink } from "#app/utils/log";
import packageJson from "#package.json" with { type: "json" };

/** How long a signalled `arkwarden mcp` waits for the server to stop before it exits anyway. */
const MCP_SHUTDOWN_DEADLINE_MS = 5_000;
const SCAN_SCOPES = ["full", "diff"] as const;
type ScanScopeFlag = (typeof SCAN_SCOPES)[number];

function isSeverity(value: string): value is Severity {
  return (SEVERITIES as readonly string[]).includes(value);
}

function isScanScope(value: string): value is ScanScopeFlag {
  return (SCAN_SCOPES as readonly string[]).includes(value);
}

interface McpCliParams {
  args: string[];
  prog: string;
  showHelp?: boolean;
}

function printMcpUsage(params: { stream: typeof console.log; prog: string }): void {
  params.stream(`usage: ${params.prog} mcp [options]\n`);
  params.stream(`start the local MCP server (stdio) exposing ${PRODUCT_SLUG}'s read-only`);
  params.stream("terraform tools — scan, validate, verify, plan, version currency,");
  params.stream("modules, provider schema, roots — to MCP clients like Claude Code,");
  params.stream("Cursor, or Windsurf. install once, from outside the repository (npx run inside");
  params.stream("it can pick up a package or .npmrc planted there), then register:");
  params.stream(`  npm install -g @${PRODUCT_SLUG}/refactor@${packageJson.version}`);
  params.stream(`  claude mcp add ${PRODUCT_SLUG} -- ${CLI_BIN} mcp`);
  params.stream("");
  params.stream("options:");
  params.stream("  --cwd <dir>                   workspace to operate on (default: current dir)");
  params.stream(`  --severity-threshold <sev>    minimum severity (${SEVERITIES.join("|")})`);
  params.stream("  --scan-scope <scope>          full (default) or diff (vs base branch)");
  params.stream(
    "  --iac-languages <list>        Assess scope: auto (default) | terraform | comma list",
  );
  params.stream("  --module-catalogue <list>     approved modules to prefer (comma/newline-sep)");
  params.stream(
    "  --trust-tree                  the workspace is your own code: let the tools run",
  );
  params.stream(
    "                                terraform init/validate/plan (loads the providers it",
  );
  params.stream(
    "                                names; plan gets your ambient cloud credentials) and use",
  );
  params.stream(
    "                                its scanner config. Without it only static scanners run",
  );
  params.stream("  -h, --help                    show help");
}

function parseMcpArgs(args: string[]) {
  return arg(
    {
      "--help": Boolean,
      "--cwd": String,
      "--severity-threshold": String,
      "--scan-scope": String,
      "--iac-languages": String,
      "--module-catalogue": String,
      "--trust-tree": Boolean,
      "-h": "--help",
    },
    { argv: args },
  );
}

export async function runMcpCli(params: McpCliParams): Promise<void> {
  if (params.showHelp) {
    printMcpUsage({ stream: console.log, prog: params.prog });
    return;
  }

  let parsed: ReturnType<typeof parseMcpArgs>;
  try {
    parsed = parseMcpArgs(params.args);
  } catch (error) {
    console.error(`${errorMessage(error)}\n`);
    printMcpUsage({ stream: console.error, prog: params.prog });
    process.exit(1);
  }

  if (parsed["--help"]) {
    printMcpUsage({ stream: console.log, prog: params.prog });
    return;
  }

  if (parsed._.length > 0) {
    console.error(`unexpected positional arguments for mcp: ${parsed._.join(" ")}\n`);
    printMcpUsage({ stream: console.error, prog: params.prog });
    process.exit(1);
  }

  const rawCwd = parsed["--cwd"];
  let cwd = process.cwd();
  if (rawCwd) {
    cwd = isAbsolute(rawCwd) ? rawCwd : resolve(process.cwd(), rawCwd);
  }
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
    console.error(`--cwd is not a directory: ${cwd}`);
    process.exit(1);
  }

  const severityRaw = parsed["--severity-threshold"];
  if (severityRaw !== undefined && !isSeverity(severityRaw)) {
    console.error(
      `invalid --severity-threshold: ${severityRaw} (expected ${SEVERITIES.join("|")})`,
    );
    process.exit(1);
  }
  const scopeRaw = parsed["--scan-scope"];
  if (scopeRaw !== undefined && !isScanScope(scopeRaw)) {
    console.error(`invalid --scan-scope: ${scopeRaw} (expected ${SCAN_SCOPES.join("|")})`);
    process.exit(1);
  }

  // stdout is the JSON-RPC channel from here on — every diagnostic goes to stderr.
  setLogSink("stderr");
  applyLocalTreeTrust({ trustTree: parsed["--trust-tree"] === true, surface: "arkwarden mcp" });

  // The stdio server takes no token, so an `org:` entry here cannot be
  // enumerated. Announce it instead of dropping it silently.
  warnUnexpandableOrgSources(parsed["--module-catalogue"], "arkwarden mcp");

  const server = await startLocalMcpServer({
    cwd,
    severityThreshold: severityRaw,
    scanScope: scopeRaw,
    iacLanguages: parsed["--iac-languages"],
    moduleCatalogue: parsed["--module-catalogue"],
  });

  // A stop() that never settles must not make the server unkillable but by SIGKILL: a second
  // signal exits at once, and the first gives stop() a bounded time. The timer is unref'd so it
  // never holds the event loop open by itself.
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) process.exit(1);
    stopping = true;
    setTimeout(() => process.exit(1), MCP_SHUTDOWN_DEADLINE_MS).unref();
    void server.stop().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
