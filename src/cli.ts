// arktype reads its config when it builds its scopes: this must run before anything reaches
// arktype (scripts/arkConfigOrder.ts checks the built entry).
import "#app/mcp/arkConfig";
import { basename } from "node:path";
import { errorMessage } from "@arkwarden/core/errors";
import arg from "arg";
import pc from "picocolors";
import { CLI_BIN } from "#app/brand";
import { runAssessCli } from "#app/commands/assess";
import { runExplainCli } from "#app/commands/explain";
import { runCli as runGhaCli } from "#app/commands/gha";
import { runMcpCli } from "#app/commands/mcp";
import { runPlanBundleCli } from "#app/commands/planBundle";
import { runPlanPreflightCli } from "#app/commands/planPreflight";
import { runPlanVerdictCli } from "#app/commands/planVerdict";
import { runRedactPlanCli } from "#app/commands/redactPlan";
import { runVerifyEvidenceCli } from "#app/commands/verifyEvidence";
import { actionEnv } from "#app/utils/processEnv";

const VERSION = actionEnv.CLI_VERSION ?? "0.0.0";
const bin = basename(process.argv[1] || "");
const PROG = bin === "pf" || bin === CLI_BIN ? bin : CLI_BIN;
const rawArgs = process.argv.slice(2);

function printMainUsage(stream: typeof console.log): void {
  stream(`usage: ${PROG} <command>\n`);
  stream("commands:");
  stream("  assess           score a directory read-only and exit on the posture (CI gate)");
  stream("  gha              run the github action runtime flow (used by action.yml)");
  stream("  mcp              start the local MCP server (stdio) with read-only terraform tools");
  stream(
    "  redact-plan      strip sensitive values from a terraform show -json plan (credential-free hand-off)",
  );
  stream(
    "  plan-bundle      plan every root with this job's cloud role and write one redacted bundle (credentials job)",
  );
  stream(
    '  plan-preflight   refuse a diff that adds a data "external", a provider or a module source, or changes the state backend (before the plan job)',
  );
  stream(
    "  plan-verdict     judge a plan bundle by rule (no credentials, no model) and post the verdict on the PR",
  );
  stream("  verify-evidence  verify a signed evidence bundle's detached Ed25519 signature");
  stream("  explain          show how this repo's config applies to one path (no scan, no model)");
  stream("");
  stream("global options:");
  stream("  -h, --help      show help");
  stream("  -v, --version   show version");
}

function parseGlobalArgs(args: string[]) {
  return arg(
    {
      "--help": Boolean,
      "--version": Boolean,
      "-h": "--help",
      "-v": "--version",
    },
    {
      argv: args,
      stopAtPositional: true,
    },
  );
}

function exitWithUsageError(message: string): never {
  console.error(`${message}\n`);
  printMainUsage(console.error);
  process.exit(1);
}

async function run(): Promise<void> {
  let globalParsed: ReturnType<typeof parseGlobalArgs>;
  try {
    globalParsed = parseGlobalArgs(rawArgs);
  } catch (error) {
    exitWithUsageError(errorMessage(error));
  }

  if (globalParsed["--version"]) {
    console.log(VERSION);
    process.exit(0);
  }

  const command = globalParsed._[0];
  const commandArgs = globalParsed._.slice(1);

  if (!command) {
    if (globalParsed["--help"]) {
      console.log(`${pc.bold(CLI_BIN)} v${VERSION}\n`);
      printMainUsage(console.log);
      process.exit(0);
    }
    printMainUsage(console.log);
    process.exit(0);
  }

  if (command === "assess") {
    await runAssessCli({
      args: commandArgs,
      prog: PROG,
      showHelp: globalParsed["--help"] === true,
    });
    return;
  }

  if (command === "gha") {
    await runGhaCli({
      args: commandArgs,
      prog: PROG,
      showHelp: globalParsed["--help"] === true,
    });
    return;
  }

  if (command === "mcp") {
    await runMcpCli({
      args: commandArgs,
      prog: PROG,
      showHelp: globalParsed["--help"] === true,
    });
    return;
  }

  if (command === "explain") {
    await runExplainCli({
      args: commandArgs,
      prog: PROG,
      showHelp: globalParsed["--help"] === true,
    });
    return;
  }

  if (command === "redact-plan") {
    await runRedactPlanCli({
      args: commandArgs,
      prog: PROG,
      showHelp: globalParsed["--help"] === true,
    });
    return;
  }

  if (command === "plan-bundle") {
    await runPlanBundleCli({
      args: commandArgs,
      prog: PROG,
      showHelp: globalParsed["--help"] === true,
    });
    return;
  }

  if (command === "plan-preflight") {
    await runPlanPreflightCli({
      args: commandArgs,
      prog: PROG,
      showHelp: globalParsed["--help"] === true,
    });
    return;
  }

  if (command === "plan-verdict") {
    await runPlanVerdictCli({
      args: commandArgs,
      prog: PROG,
      showHelp: globalParsed["--help"] === true,
    });
    return;
  }

  if (command === "verify-evidence") {
    await runVerifyEvidenceCli({
      args: commandArgs,
      prog: PROG,
      showHelp: globalParsed["--help"] === true,
    });
    return;
  }

  if (globalParsed["--help"]) {
    printMainUsage(console.log);
    process.exit(0);
  }

  console.error(`unknown command: ${pc.bold(command)}\n`);
  printMainUsage(console.error);
  process.exit(1);
}

try {
  await run();
} catch (error) {
  console.error(pc.red(errorMessage(error)));
  process.exit(1);
}
