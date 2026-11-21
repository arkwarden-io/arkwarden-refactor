import { basename } from "node:path";
import { errorMessage } from "@infraweaver-io/core/errors";
import arg from "arg";
import pc from "picocolors";
import { PRODUCT_SLUG } from "#app/brand";
import { runAssessCli } from "#app/commands/assess";
import { runExplainCli } from "#app/commands/explain";
import { runCli as runGhaCli } from "#app/commands/gha";
import { runMcpCli } from "#app/commands/mcp";
import { runRedactPlanCli } from "#app/commands/redactPlan";
import { runVerifyEvidenceCli } from "#app/commands/verifyEvidence";
import { actionEnv } from "#app/utils/processEnv";

const VERSION = actionEnv.CLI_VERSION ?? "0.0.0";
const bin = basename(process.argv[1] || "");
const PROG = bin === "pf" || bin === PRODUCT_SLUG ? bin : PRODUCT_SLUG;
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
      console.log(`${pc.bold(PRODUCT_SLUG)} v${VERSION}\n`);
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
