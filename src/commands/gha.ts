import { dirname } from "node:path";
import * as core from "@actions/core";
import { errorMessage, errorMessageOr } from "@arkwarden/core/errors";
import arg from "arg";
import { detectHost } from "#app/host/detect";
import { main } from "#app/main";
import { acquireInstallationToken, revokeInstallationToken } from "#app/utils/github/token";
import { adoptHandedOffOidc } from "#app/utils/oidcHandoff";
import { liveEnv, runnerEnv, setEnvVar } from "#app/utils/processEnv";

// GitHub Actions runs the action entry point with the node24 binary specified
// in action.yml, but doesn't add that binary's directory to PATH. Without this,
// spawned processes (pnpm, npm, etc.) resolve to the runner's default node (v20).
setEnvVar("PATH", `${dirname(process.execPath)}:${runnerEnv.PATH}`);

const STATE_TOKEN = "token";

interface GhaCliParams {
  args: string[];
  prog: string;
  showHelp?: boolean;
}

async function runMain(): Promise<void> {
  try {
    // The agent runtime's guards against an untrusted trigger (the triggerer's permission, a fork's
    // pull request, the event that started the run) and its token minting read GitHub's event and
    // APIs only. On another CI they have no equivalent yet, so the run is refused there rather
    // than started with those checks blind. Off CI (a local run) nothing is detected.
    const host = detectHost(liveEnv());
    if (host !== undefined && host !== "github") {
      throw new Error(
        `the agent modes run on GitHub Actions only: on ${host} their trigger, fork and token guards have no equivalent yet, so the run is refused.`,
      );
    }
    const result = await main();
    if (!result.success) {
      throw new Error(result.error || "agent execution failed");
    }
  } catch (error) {
    core.setFailed(`action failed: ${errorMessageOr(error, "unknown error occurred")}`);
  }
}

async function tokenMain(): Promise<void> {
  const reposInput = core.getInput("repos");
  const additionalRepos = reposInput
    ? reposInput
        .split(",")
        .map((r) => r.trim())
        .filter(Boolean)
    : [];

  const token = await acquireInstallationToken({ repos: additionalRepos });

  core.setSecret(token);
  core.saveState(STATE_TOKEN, token);
  core.setOutput("token", token);

  const scope = additionalRepos.length
    ? `current repo + ${additionalRepos.join(", ")}`
    : "current repo only";
  core.info(`» installation token acquired (${scope})`);
}

async function tokenPost(): Promise<void> {
  const token = core.getState(STATE_TOKEN);
  if (!token) {
    core.debug("no token found in state, skipping revocation");
    return;
  }
  await revokeInstallationToken(token);
  core.info("» installation token revoked");
}

function printGhaUsage(params: { stream: typeof console.log; prog: string }): void {
  params.stream(`usage: ${params.prog} gha [subcommand]\n`);
  params.stream("run the github action runtime flow.");
  params.stream("");
  params.stream("subcommands:");
  params.stream("  token        acquire a github app installation token");
  params.stream("");
  params.stream("options:");
  params.stream("  -h, --help   show help");
}

function printGhaTokenUsage(params: { stream: typeof console.log; prog: string }): void {
  params.stream(`usage: ${params.prog} gha token [--post]\n`);
  params.stream("acquire a github app installation token, or revoke it in the post step.");
  params.stream("");
  params.stream("options:");
  params.stream("  -h, --help   show help");
  params.stream("  --post       revoke the previously-acquired token (post-step usage only)");
}

function parseGhaArgs(args: string[]) {
  return arg(
    {
      "--help": Boolean,
      "-h": "--help",
    },
    {
      argv: args,
      stopAtPositional: true,
    },
  );
}

function parseGhaTokenArgs(args: string[]) {
  return arg(
    {
      "--help": Boolean,
      "--post": Boolean,
      "-h": "--help",
    },
    {
      argv: args,
    },
  );
}

export async function runCli(params: GhaCliParams): Promise<void> {
  // the action's entry point starts this process without the OIDC request variables and hands
  // them over in a file: take them first, before anything needs an OIDC token
  adoptHandedOffOidc();

  if (params.showHelp) {
    printGhaUsage({ stream: console.log, prog: params.prog });
    return;
  }

  let parsed: ReturnType<typeof parseGhaArgs>;
  try {
    parsed = parseGhaArgs(params.args);
  } catch (error) {
    console.error(`${errorMessage(error)}\n`);
    printGhaUsage({ stream: console.error, prog: params.prog });
    process.exit(1);
  }

  if (parsed["--help"]) {
    printGhaUsage({ stream: console.log, prog: params.prog });
    return;
  }

  const positional = parsed._;
  const subcommand = positional[0];

  if (!subcommand) {
    await run(["gha"]);
    return;
  }

  if (subcommand !== "token") {
    console.error(`unknown gha subcommand: ${subcommand}\n`);
    printGhaUsage({ stream: console.error, prog: params.prog });
    process.exit(1);
  }

  // gha token [--post]
  let tokenParsed: ReturnType<typeof parseGhaTokenArgs>;
  try {
    tokenParsed = parseGhaTokenArgs(positional.slice(1));
  } catch (error) {
    console.error(`${errorMessage(error)}\n`);
    printGhaTokenUsage({ stream: console.error, prog: params.prog });
    process.exit(1);
  }

  if (tokenParsed["--help"]) {
    printGhaTokenUsage({ stream: console.log, prog: params.prog });
    return;
  }

  if (tokenParsed._.length > 0) {
    console.error(`unexpected positional arguments for gha token: ${tokenParsed._.join(" ")}\n`);
    printGhaTokenUsage({ stream: console.error, prog: params.prog });
    process.exit(1);
  }

  const normalizedArgs = ["gha", "token"];
  if (tokenParsed["--post"]) {
    normalizedArgs.push("--post");
  }
  await run(normalizedArgs);
}

export async function run(args: string[]) {
  try {
    if (args.includes("token")) {
      if (args.includes("--post")) {
        await tokenPost();
      } else {
        await tokenMain();
      }
    } else {
      await runMain();
    }
  } catch (error) {
    core.setFailed(errorMessage(error));
  }
}
