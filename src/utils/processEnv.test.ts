import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  actionEnv,
  cloudEnv,
  isCiRun,
  liveEnv,
  readRawEnv,
  runnerEnv,
  setEnvVar,
  unsetEnvVar,
} from "#app/utils/processEnv";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const MODULE = join(SRC, "utils", "processEnv.ts");

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (path.endsWith(".ts") && !path.endsWith(".test.ts")) out.push(path);
  }
  return out;
}

const isCommentLine = (line: string): boolean => /^\s*(\/\/|\*|\/\*)/.test(line);

/** `process.env`, `process["env"]`, or a destructured `{ env } = process`. */
const ENV_ACCESS =
  /process\.env\b|process\s*\[\s*["'`]env["'`]\s*\]|\{[^}]*\benv\b[^}]*\}\s*=\s*process\b/;

describe("process.env is read through processEnv.ts", () => {
  it("has no unmarked process.env access outside the module", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      if (file === MODULE) continue;
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, index) => {
        if (isCommentLine(line) || !ENV_ACCESS.test(line)) return;
        // A deliberate direct read (child-process env construction) names itself on
        // the line above or at the end of the same line.
        const marked = /env-direct:/.test(line) || /env-direct:/.test(lines[index - 1] ?? "");
        if (!marked) offenders.push(`${relative(SRC, file)}:${index + 1}  ${line.trim()}`);
      });
    }
    expect(
      offenders,
      "read the variable through runnerEnv / actionEnv / cloudEnv (or readRawEnv / setEnvVar) from #app/utils/processEnv, " +
        "or mark a child-process env construction with `// env-direct: <reason>`",
    ).toEqual([]);
  });

  it("keeps the module itself free of package and app imports (it sits in the entrypoint graph)", () => {
    const imports = readFileSync(MODULE, "utf8")
      .split("\n")
      .filter((line) => /^\s*(import|export)\b.*\bfrom\b/.test(line));
    expect(imports).toEqual([]);
  });
});

describe("processEnv accessors", () => {
  const touched = ["GITHUB_RUN_ID", "ARKWARDEN_MODEL", "ANTHROPIC_AUTH_TOKEN", "PE_TEST_DYNAMIC"];
  const saved = new Map(touched.map((name) => [name, process.env[name]]));

  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("reads the value at the moment of access, not at import", () => {
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    expect(cloudEnv.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    process.env.ANTHROPIC_AUTH_TOKEN = "minted-later";
    expect(cloudEnv.ANTHROPIC_AUTH_TOKEN).toBe("minted-later");
    process.env.ANTHROPIC_AUTH_TOKEN = "rotated";
    expect(cloudEnv.ANTHROPIC_AUTH_TOKEN).toBe("rotated");
  });

  it("returns values raw: no trimming and no defaults", () => {
    process.env.ARKWARDEN_MODEL = "  spaced  ";
    expect(actionEnv.ARKWARDEN_MODEL).toBe("  spaced  ");
    process.env.GITHUB_RUN_ID = "";
    expect(runnerEnv.GITHUB_RUN_ID).toBe("");
    delete process.env.GITHUB_RUN_ID;
    expect(runnerEnv.GITHUB_RUN_ID).toBeUndefined();
  });

  it("sets, reads and unsets a variable by name", () => {
    setEnvVar("PE_TEST_DYNAMIC", "1");
    expect(readRawEnv("PE_TEST_DYNAMIC")).toBe("1");
    expect(process.env.PE_TEST_DYNAMIC).toBe("1");
    unsetEnvVar("PE_TEST_DYNAMIC");
    expect(readRawEnv("PE_TEST_DYNAMIC")).toBeUndefined();
  });

  it("hands out the live environment object", () => {
    expect(liveEnv()).toBe(process.env);
  });
});

describe("isCiRun", () => {
  const names = ["CI", "GITHUB_ACTIONS", "TF_BUILD", "GITLAB_CI"] as const;
  const saved = new Map(names.map((name) => [name, process.env[name]]));

  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const only = (env: Partial<Record<(typeof names)[number], string>>): boolean => {
    for (const name of names) delete process.env[name];
    Object.assign(process.env, env);
    return isCiRun();
  };

  it("is false with no CI signal", () => {
    expect(only({})).toBe(false);
    expect(only({ CI: "false", TF_BUILD: "False" })).toBe(false);
  });

  it("is true on each signal alone", () => {
    expect(only({ CI: "true" })).toBe(true);
    expect(only({ GITHUB_ACTIONS: "true" })).toBe(true);
  });

  it("is true on an Azure Pipelines agent, which sets TF_BUILD=True and no CI", () => {
    expect(only({ TF_BUILD: "True" })).toBe(true);
    expect(only({ TF_BUILD: "true" })).toBe(true);
  });

  it("is true on a GitLab runner even when the job sets CI=false", () => {
    expect(only({ GITLAB_CI: "true" })).toBe(true);
    expect(only({ CI: "false", GITLAB_CI: "true" })).toBe(true);
    expect(only({ GITLAB_CI: "false" })).toBe(false);
  });
});
