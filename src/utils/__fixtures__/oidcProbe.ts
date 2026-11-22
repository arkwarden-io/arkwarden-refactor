// A stand-in for `entry.ts`, run as a real `node` process by `oidcHandoff.process.test.ts`.
// It does what the entry point does (re-exec without the OIDC variables, then pick the handoff
// up) and reports what the process and a child of it can see. Not shipped: tests only.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { adoptHandedOffOidc, heldOidcCreds, reexecWithoutOidc } from "#app/utils/oidcHandoff";
import { readRawEnv, runnerEnv } from "#app/utils/processEnv";

const [mode = "report", ...flags] = process.argv.slice(2);

// every start of this script, so a test can count them (a loop would show as more than two)
console.log(
  JSON.stringify({
    boot: true,
    pid: process.pid,
    hadOidcVars: Boolean(runnerEnv.ACTIONS_ID_TOKEN_REQUEST_TOKEN),
  }),
);

if (flags.includes("no-execve")) {
  (process as { execve?: unknown }).execve = undefined;
}
if (flags.includes("bad-execpath")) {
  Object.defineProperty(process, "execPath", { value: "/nonexistent/node" });
}
if (!flags.includes("no-reexec")) {
  try {
    reexecWithoutOidc();
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

const handoffPath = readRawEnv("INFRAWEAVER_OIDC_HANDOFF");
const handoffExistedBeforeAdopt = handoffPath ? existsSync(handoffPath) : false;
adoptHandedOffOidc();

// what a shell the model runs (a child of this process, same user) reads from this process's environ
const shellView = spawnSync("sh", ["-c", `tr '\\0' '\\n' < /proc/${process.pid}/environ`], {
  encoding: "utf8",
}).stdout;
const ownEnviron = readFileSync("/proc/self/environ", "utf8");

if (mode === "report") {
  console.log(
    JSON.stringify({
      report: true,
      pid: process.pid,
      ownEnvironHasOidc: /ACTIONS_ID_TOKEN_REQUEST/.test(ownEnviron),
      shellViewHasOidc: /ACTIONS_ID_TOKEN_REQUEST/.test(shellView),
      secretInEnviron:
        ownEnviron.includes("probe-secret-token") || shellView.includes("probe-secret-token"),
      processEnvHasOidc: Boolean(
        runnerEnv.ACTIONS_ID_TOKEN_REQUEST_URL || runnerEnv.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
      ),
      handoffEnvAfterAdopt: readRawEnv("INFRAWEAVER_OIDC_HANDOFF") ?? null,
      handoffExistedBeforeAdopt,
      handoffGone: handoffPath ? !existsSync(handoffPath) : null,
      held: heldOidcCreds() ?? null,
      other: readRawEnv("PROBE_KEEP") ?? null,
      argv: process.argv.slice(2),
    }),
  );
} else if (mode === "exit") {
  process.exit(Number(flags[0] ?? 0));
} else if (mode === "wait") {
  console.log("ready");
  setInterval(() => {}, 1000);
}
