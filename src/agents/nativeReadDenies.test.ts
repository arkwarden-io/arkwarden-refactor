import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  nativeFileDenyOpencode,
  nativeReadDenyClaude,
  runnerDenyPaths,
} from "#app/agents/nativeReadDenies";

const RUNNER_ENV = {
  RUNNER_TEMP: "/home/runner/work/_temp",
  GITHUB_STATE: "/home/runner/work/_temp/_runner_file_commands/save_state_1",
  GITHUB_ENV: "/home/runner/work/_temp/_runner_file_commands/set_env_1",
  GITHUB_PATH: "/home/runner/work/_temp/_runner_file_commands/add_path_1",
  GITHUB_OUTPUT: "/home/runner/work/_temp/_runner_file_commands/set_output_1",
  GITHUB_STEP_SUMMARY: "/home/runner/work/_temp/_runner_file_commands/step_summary_1",
  HOME: "/home/runner",
} satisfies NodeJS.ProcessEnv;

describe("runnerDenyPaths", () => {
  it("names every runner file that carries state between steps", () => {
    const { files } = runnerDenyPaths(RUNNER_ENV);
    expect(files).toEqual(
      expect.arrayContaining([
        RUNNER_ENV.GITHUB_STATE,
        RUNNER_ENV.GITHUB_ENV,
        RUNNER_ENV.GITHUB_PATH,
        RUNNER_ENV.GITHUB_OUTPUT,
        RUNNER_ENV.GITHUB_STEP_SUMMARY,
      ]),
    );
  });

  it("names the Anthropic federation token file, wherever it sits", () => {
    const file = "/somewhere/else/identity-token";
    const { files } = runnerDenyPaths({ ...RUNNER_ENV, ANTHROPIC_IDENTITY_TOKEN_FILE: file });
    expect(files).toContain(file);
    // a relative value would name the cwd's file: not a rule
    expect(
      runnerDenyPaths({ ...RUNNER_ENV, ANTHROPIC_IDENTITY_TOKEN_FILE: "token" }).files,
    ).not.toContain("token");
  });

  it("denies $RUNNER_TEMP whole when the agent's own temp dir is elsewhere", () => {
    const { dirs } = runnerDenyPaths(RUNNER_ENV, "/tmp/arkwarden-abc");
    expect(dirs).toContain("/home/runner/work/_temp");
  });

  it("denies only the runner-owned subtrees when the agent's temp dir lives under $RUNNER_TEMP", () => {
    const { dirs } = runnerDenyPaths(RUNNER_ENV, "/home/runner/work/_temp/arkwarden-abc");
    expect(dirs).not.toContain("/home/runner/work/_temp");
    expect(dirs).toContain("/home/runner/work/_temp/_runner_file_commands");
    expect(dirs).toContain("/home/runner/work/_temp/_github_workflow");
  });

  it("covers the real home's .config and the runner install", () => {
    const { dirs } = runnerDenyPaths(RUNNER_ENV, "/tmp/x");
    expect(dirs).toEqual(expect.arrayContaining(["/home/runner/.config", "/home/runner/runners"]));
  });

  it("ignores unset and relative values rather than emitting a rule for the cwd", () => {
    const { files, dirs } = runnerDenyPaths({ GITHUB_STATE: "relative/state", RUNNER_TEMP: "" });
    expect(files).toEqual([]);
    expect(dirs).toEqual(["/home/runner/runners"]);
  });
});

describe("nativeReadDenyClaude", () => {
  const rules = nativeReadDenyClaude(RUNNER_ENV, "/tmp/arkwarden-abc");

  it("denies the state file to every native tool, read and write", () => {
    for (const tool of ["Read", "Grep", "Glob", "Edit", "Write"]) {
      const dir = "//home/runner/work/_temp/_runner_file_commands";
      expect(rules).toContain(`${tool}(${dir}/save_state_1)`);
      expect(rules).toContain(`${tool}(${dir}/set_env_1)`);
    }
  });

  it("denies the runner temp tree with an absolute (//) glob", () => {
    expect(rules).toContain("Read(//home/runner/work/_temp/**)");
  });

  it("denies Terraform state anywhere in the tree, with its backups", () => {
    for (const tool of ["Read", "Grep", "Glob", "Edit", "Write"]) {
      expect(rules).toContain(`${tool}(**/*.tfstate)`);
      expect(rules).toContain(`${tool}(**/*.tfstate.backup)`);
      expect(rules).toContain(`${tool}(**/*.tfstate.*.backup)`);
    }
  });
});

describe("nativeFileDenyOpencode", () => {
  it("denies state globs and the runner files, as opencode wildcards", () => {
    const rules = nativeFileDenyOpencode(RUNNER_ENV, "/tmp/arkwarden-abc");
    expect(rules["*.tfstate"]).toBe("deny");
    expect(rules["*.tfstate.backup"]).toBe("deny");
    expect(rules[RUNNER_ENV.GITHUB_STATE]).toBe("deny");
    expect(rules["/home/runner/work/_temp/*"]).toBe("deny");
  });

  it("is what opencode's edit permission is built from, after the git write denies", () => {
    const src = readFileSync("src/agents/opencode.ts", "utf8");
    expect(src).toMatch(
      /nativeEditRules = \{[^}]*GIT_NATIVE_WRITE_DENY_OPENCODE,[^}]*nativeFileDenyOpencode\(liveEnv\(\), ctx\.tmpdir\)/s,
    );
  });
});
