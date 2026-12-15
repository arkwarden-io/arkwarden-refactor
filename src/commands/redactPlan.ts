import { readFileSync, writeFileSync } from "node:fs";
import { errorMessage } from "@arkwarden/core/errors";
import { redactPlanJson } from "@arkwarden/core/planRedact";
import arg from "arg";

/**
 * `arkwarden-refactor redact-plan <plan.json> --out <redacted.json>` — the one step
 * between a credentialed `terraform plan` and an agent job that has no
 * credentials. Run it in the job that holds them; hand only its output on.
 *
 * It reads a `terraform show -json` document, removes every sensitive value (see
 * `@arkwarden/core/planRedact`), and writes the result. It prints nothing taken from the input,
 * and on any failure it writes no output file and exits non-zero, so a workflow
 * that uploads the output fails instead of uploading an unredacted plan.
 */

const USAGE = `usage: <prog> redact-plan <plan.json> [--out <redacted.json>]

Remove every sensitive value from a \`terraform show -json\` plan so it can be
handed to a job that holds no cloud credentials. The shape is kept; sensitive
values become "(sensitive value)". Without --out the result goes to stdout.

options:
  --out <file>   write the redacted plan here (default: stdout)
  -h, --help     show help`;

export async function runRedactPlanCli(params: {
  args: string[];
  prog: string;
  showHelp?: boolean;
}): Promise<void> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(params.args);
  } catch (error) {
    console.error(`redact-plan: ${errorMessage(error)}\n`);
    console.error(USAGE.replace("<prog>", params.prog));
    process.exitCode = 2;
    return;
  }
  if (params.showHelp || parsed["--help"]) {
    console.log(USAGE.replace("<prog>", params.prog));
    return;
  }
  const input = parsed._[0];
  if (!input || parsed._.length > 1) {
    console.error("redact-plan: exactly one plan file is required\n");
    console.error(USAGE.replace("<prog>", params.prog));
    process.exitCode = 2;
    return;
  }
  let redacted: string;
  try {
    redacted = redactPlanJson(readFileSync(input, "utf8"));
  } catch (error) {
    // the message names the problem, never the document
    console.error(`redact-plan: ${errorMessage(error)}`);
    process.exitCode = 1;
    return;
  }
  const out = parsed["--out"];
  if (out === undefined) {
    process.stdout.write(redacted);
    return;
  }
  try {
    writeFileSync(out, redacted);
  } catch (error) {
    console.error(`redact-plan: could not write ${out}: ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}

function parseArgs(argv: string[]) {
  return arg({ "--out": String, "--help": Boolean, "-h": "--help" }, { argv, permissive: false });
}
