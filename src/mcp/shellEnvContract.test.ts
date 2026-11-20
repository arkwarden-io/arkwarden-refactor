import { $ } from "@infraweaver-io/sandbox/shell";
import { describe, expect, it } from "vitest";

/**
 * The git tool and the guardrails pass a handful of `GIT_CONFIG_*` variables as
 * `{ env }` to `$`. That is only safe while `$` MERGES them over its restricted
 * base: if it replaced the environment, git would lose PATH and HOME. The merge
 * lives in another package, and the other tests here mock `$`, so this one runs
 * the real helper and pins what the callers rely on.
 */
describe("$ with a custom env object", () => {
  const printEnv = [
    "-e",
    "console.log(JSON.stringify({ path: process.env.PATH, home: process.env.HOME, extra: process.env.IW_EXTRA }))",
  ];

  it("keeps PATH and HOME and adds the given variables", () => {
    const seen = JSON.parse($(process.execPath, printEnv, { env: { IW_EXTRA: "1" } }));
    expect(seen.extra).toBe("1");
    expect(seen.path).toBe(process.env.PATH);
    expect(seen.home).toBe(process.env.HOME);
  });
});
