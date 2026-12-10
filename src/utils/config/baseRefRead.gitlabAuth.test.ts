import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The one base fetch of a GitLab CI job authenticates with the job's own token, to the CI server's
 * host only, because a shallow checkout of a merge request does not carry the target branch.
 */

const runs: { args: string[]; env: Record<string, string> | undefined }[] = [];

vi.mock("#app/mcp/terraform/subprocess", () => ({
  run: (cmd: string, args: string[], _cwd: string, env?: Record<string, string>) => {
    runs.push({ args: [cmd, ...args], env });
    // nothing resolves until the fetch has run
    const fetched = runs.some((r) => r.args[1] === "fetch");
    if (args[0] === "rev-parse" && args.includes("--is-shallow-repository")) {
      return { status: 0, stdout: "true\n", stderr: "", missing: false };
    }
    if (args[0] === "rev-parse") {
      return fetched
        ? { status: 0, stdout: `${"c".repeat(40)}\n`, stderr: "", missing: false }
        : { status: 1, stdout: "", stderr: "", missing: false };
    }
    return { status: 0, stdout: "", stderr: "", missing: false };
  },
}));

import { ensureBaseRef } from "#app/utils/config/baseRefRead";

const fetchEnv = () => runs.find((r) => r.args[1] === "fetch")?.env;
let n = 0;
const nextDir = () => `/repo-${++n}`;

beforeEach(() => {
  runs.length = 0;
});

describe("ensureBaseRef in a GitLab CI job", () => {
  it("authorises the fetch with the job token as the gitlab-ci-token user, for the CI server's host only", () => {
    ensureBaseRef(nextDir(), "main", {
      CI_JOB_TOKEN: "jobtoken",
      CI_SERVER_URL: "https://gitlab.com",
    });

    const basic = Buffer.from("gitlab-ci-token:jobtoken").toString("base64");
    expect(fetchEnv()).toEqual({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://gitlab.com/.extraheader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    });
  });

  it("keeps a port in the host the header is scoped to", () => {
    ensureBaseRef(nextDir(), "main", {
      CI_JOB_TOKEN: "t",
      CI_SERVER_URL: "https://gitlab.example.com:8443/",
    });
    expect(fetchEnv()?.GIT_CONFIG_KEY_0).toBe("http.https://gitlab.example.com:8443/.extraheader");
  });

  it.each([
    ["no job token", { CI_SERVER_URL: "https://gitlab.com" }],
    ["an empty job token", { CI_JOB_TOKEN: " ", CI_SERVER_URL: "https://gitlab.com" }],
    ["no server url", { CI_JOB_TOKEN: "t" }],
    ["a server url that does not parse", { CI_JOB_TOKEN: "t", CI_SERVER_URL: "not a url" }],
    ["a plain http server", { CI_JOB_TOKEN: "t", CI_SERVER_URL: "http://gitlab.com" }],
    [
      "a server url with credentials in it",
      { CI_JOB_TOKEN: "t", CI_SERVER_URL: "https://u:p@gitlab.com" },
    ],
  ])("sends no credential with %s", (_name, env) => {
    ensureBaseRef(nextDir(), "main", env);
    expect(fetchEnv()).toBeUndefined();
  });
});
