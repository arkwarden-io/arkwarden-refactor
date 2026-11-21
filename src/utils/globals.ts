import { existsSync } from "node:fs";
import { runnerEnv } from "#app/utils/processEnv";

export const isGitHubActions = !!runnerEnv.GITHUB_ACTIONS;

// detect if running inside Docker container (CI tests run in Docker with host env vars)
export const isInsideDocker = existsSync("/.dockerenv");
