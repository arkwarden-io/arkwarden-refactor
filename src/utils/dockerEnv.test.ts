import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BASE64_ENV_LIST,
  containerEnvFile,
  DOCKER_ENV_ALLOW_NAMES,
  DOCKER_ENV_ALLOW_PREFIXES,
  isForwardedToContainer,
  loadActionDotenv,
  selectContainerEnv,
  writePrivateEnvFile,
} from "#app/utils/dockerEnv";
import { actionEnv, cloudEnv, runnerEnv } from "#app/utils/processEnv";

describe("loadActionDotenv", () => {
  let root: string;
  let actionDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "docker-env-"));
    actionDir = join(root, "action");
    mkdirSync(actionDir);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("does not load a file from the parent directory", () => {
    writeFileSync(join(root, ".env"), "PARENT_ONLY_SENTINEL=leaked\n");
    const target: NodeJS.ProcessEnv = {};
    loadActionDotenv(actionDir, target);
    expect(target).toEqual({});
  });

  it("still loads the action directory's own file", () => {
    writeFileSync(join(actionDir, ".env"), "ACTION_LOCAL_SENTINEL=kept\n");
    writeFileSync(join(root, ".env"), "PARENT_ONLY_SENTINEL=leaked\n");
    const target: NodeJS.ProcessEnv = {};
    loadActionDotenv(actionDir, target);
    expect(target).toEqual({ ACTION_LOCAL_SENTINEL: "kept" });
  });
});

describe("selectContainerEnv", () => {
  it("does not forward a host variable that is not on the list", () => {
    const out = selectContainerEnv({
      STRIPE_API_KEY: "sk_live_x",
      NPM_TOKEN: "npm_x",
      SSH_AUTH_SOCK: "/tmp/agent.1",
      MY_PERSONAL_SECRET: "x",
      ANTHROPIC_API_KEY: "sk-ant-x",
    });
    expect(out).toEqual({ ANTHROPIC_API_KEY: "sk-ant-x" });
  });

  it("forwards a listed name", () => {
    const out = selectContainerEnv({
      GITHUB_TOKEN: "ghs_x",
      UNSAFE_OVERRIDES: "{}",
      INFRACOST_API_KEY: "ico_x",
      GEMINI_API_KEY: "g_x",
    });
    expect(out).toEqual({
      GITHUB_TOKEN: "ghs_x",
      UNSAFE_OVERRIDES: "{}",
      INFRACOST_API_KEY: "ico_x",
      GEMINI_API_KEY: "g_x",
    });
  });

  it("forwards names under an allowed prefix", () => {
    const names = [
      "INPUT_API_TOKEN",
      "STATE_TOKEN",
      "RUNNER_TEMP",
      "ACTIONS_ID_TOKEN_REQUEST_URL",
      "ARKWARDEN_INIT_CONCURRENCY",
      "ANTHROPIC_BASE_URL",
      "CLAUDE_CODE_USE_BEDROCK",
      "OPENAI_COMPATIBLE_BASE_URL",
      "VERTEX_LOCATION",
      "OTEL_EXPORTER_OTLP_ENDPOINT",
      "AWS_REGION",
      "TF_VAR_anything",
    ];
    const env = Object.fromEntries(names.map((n) => [n, "v"]));
    expect(Object.keys(selectContainerEnv(env)).sort()).toEqual([...names].sort());
  });

  it("matches a prefix only at the start of the name", () => {
    expect(isForwardedToContainer("MY_INPUT_FLAG")).toBe(false);
    expect(isForwardedToContainer("NOT_ANTHROPIC_KEY")).toBe(false);
    expect(isForwardedToContainer("GITHUB_PAT_PERSONAL")).toBe(false);
    expect(isForwardedToContainer("INPUT")).toBe(false);
  });

  it("drops variables the container sets for itself", () => {
    const out = selectContainerEnv({ HOME: "/home/dev", PATH: "/usr/bin", PWD: "/work" });
    expect(out).toEqual({});
  });

  it("drops the outer CI run identifiers but keeps the repository and token", () => {
    const out = selectContainerEnv({
      GITHUB_RUN_ID: "1",
      GITHUB_REF: "refs/heads/x",
      GITHUB_SHA: "abc",
      GITHUB_BASE_REF: "main",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_TOKEN: "t",
    });
    expect(out).toEqual({ GITHUB_REPOSITORY: "o/r", GITHUB_TOKEN: "t" });
  });

  it("does not forward variables the action sets itself", () => {
    for (const name of ["AUTHORIZED", "YARN_ENABLE_SCRIPTS", "COREPACK_NPM_REGISTRY", "PATHEXT"]) {
      expect(isForwardedToContainer(name), name).toBe(false);
    }
  });

  it("skips undefined values", () => {
    expect(selectContainerEnv({ GITHUB_TOKEN: undefined })).toEqual({});
  });
});

describe("the allow-list", () => {
  it("covers every variable processEnv.ts lists, except those the container owns", () => {
    const owned = new Set(["HOME", "PATH"]);
    const outerRun = new Set([
      "GITHUB_ACTION",
      "GITHUB_REF",
      "GITHUB_BASE_REF",
      "GITHUB_RUN_ID",
      "GITHUB_RUN_NUMBER",
      "GITHUB_RUN_ATTEMPT",
      "GITHUB_JOB",
      "GITHUB_SHA",
      "GITHUB_WORKFLOW",
      "GITHUB_WORKFLOW_SHA",
    ]);
    const missing = [...Object.keys(runnerEnv), ...Object.keys(actionEnv), ...Object.keys(cloudEnv)]
      .filter((n) => !owned.has(n) && !outerRun.has(n))
      .filter((n) => !isForwardedToContainer(n));
    expect(missing).toEqual([]);
  });

  it("holds no secret-bearing catch-all prefix", () => {
    for (const bare of ["", "GITHUB_", "GOOGLE_", "GH_", "NODE_", "NPM_", "PATH", "HOME"]) {
      expect(DOCKER_ENV_ALLOW_PREFIXES, bare).not.toContain(bare);
    }
    expect(DOCKER_ENV_ALLOW_NAMES.has("HOME")).toBe(false);
    expect(DOCKER_ENV_ALLOW_NAMES.has("PATH")).toBe(false);
  });
});

describe("writePrivateEnvFile", () => {
  it("writes the content to a file only this user can open, inside a private directory", () => {
    const { file, remove } = writePrivateEnvFile("KEY=value\n");
    try {
      expect(readFileSync(file, "utf8")).toBe("KEY=value\n");
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(file, "..")).mode & 0o777).toBe(0o700);
    } finally {
      remove();
    }
  });

  it("uses a fresh directory each time, so a planted name is never reused", () => {
    const a = writePrivateEnvFile("A=1\n");
    const b = writePrivateEnvFile("B=2\n");
    try {
      expect(a.file).not.toBe(b.file);
    } finally {
      a.remove();
      b.remove();
    }
  });

  it("removes the whole directory, and removing twice is harmless", () => {
    const { file, remove } = writePrivateEnvFile("KEY=value\n");
    remove();
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(file, ".."))).toBe(false);
    expect(() => remove()).not.toThrow();
  });
});

describe("containerEnvFile", () => {
  const PEM = "-----BEGIN PRIVATE KEY-----\nMIIabc\r\n-----END PRIVATE KEY-----\n";
  const parse = (content: string) =>
    new Map(
      content
        .split("\n")
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );

  it("keeps one variable per line, with multi-line values base64-encoded and listed", () => {
    const content = containerEnvFile({ GITHUB_TOKEN: "ghs_x", GITHUB_PRIVATE_KEY: PEM });
    const vars = parse(content);
    expect(content.split("\n").filter(Boolean)).toHaveLength(3);
    expect(vars.get("GITHUB_TOKEN")).toBe("ghs_x");
    expect(Buffer.from(vars.get("GITHUB_PRIVATE_KEY") ?? "", "base64").toString("utf8")).toBe(PEM);
    expect(vars.get(BASE64_ENV_LIST)).toBe("GITHUB_PRIVATE_KEY");
  });

  it("writes no list when no value spans lines, and ignores a host variable of that name", () => {
    const content = containerEnvFile({ GITHUB_TOKEN: "ghs_x", [BASE64_ENV_LIST]: "GITHUB_TOKEN" });
    expect(parse(content).has(BASE64_ENV_LIST)).toBe(false);
  });

  it("is decoded by the container's entrypoint under the same name", () => {
    const entrypoint = readFileSync(
      join(import.meta.dirname, "..", "..", "docker-entrypoint.sh"),
      "utf8",
    );
    expect(entrypoint).toContain(`\${${BASE64_ENV_LIST}:-}`);
    expect(entrypoint).toContain("base64 -d");
  });
});
