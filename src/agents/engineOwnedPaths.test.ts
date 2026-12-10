import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  engineOwnedEditDenyOpencode,
  engineOwnedPaths,
  engineOwnedWriteDenyClaude,
} from "#app/agents/engineOwnedPaths";

function layout() {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "arkwarden-owned-paths-")));
  const repo = join(work, "repo");
  const temp = join(work, "_temp", "arkwarden-x");
  const action = join(work, "_actions", "arkwarden-io", "arkwarden-refactor", "v1");
  for (const dir of [repo, temp, action]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(action, "package.json"), "{}");
  return { work, repo, temp, action };
}

describe("engineOwnedPaths", () => {
  it("covers the harness files, the CLI's config trees, the shim dir and the action's code", () => {
    const { work, repo, temp, action } = layout();
    const paths = engineOwnedPaths({
      tmpdir: temp,
      files: [join(temp, "arkwarden-stop-hook.sh")],
      repoDir: repo,
      actionPath: action,
      entryModule: join(action, "dist", "main.mjs"),
    });
    expect(paths).toEqual(
      expect.arrayContaining([
        join(temp, "arkwarden-stop-hook.sh"),
        join(temp, ".claude"),
        join(temp, ".claude.json"),
        join(temp, ".gitconfig"),
        join(temp, ".config", "opencode"),
        join(temp, "pm-bin"),
        action,
        join(work, "_actions"),
      ]),
    );
  });

  it("leaves out the agent's own files in the temp dir", () => {
    const { repo, temp, action } = layout();
    const paths = engineOwnedPaths({ tmpdir: temp, files: [], repoDir: repo, actionPath: action });
    expect(paths).not.toContain(temp);
    expect(paths.filter((path) => /summary|learnings|evidence/.test(path))).toEqual([]);
  });

  it("leaves out an action that runs from inside the checkout (uses: ./)", () => {
    const { repo, temp } = layout();
    const paths = engineOwnedPaths({
      tmpdir: temp,
      files: [],
      repoDir: repo,
      actionPath: repo,
      entryModule: join(repo, "dist", "main.mjs"),
    });
    expect(paths).not.toContain(repo);
    expect(paths.every((path) => !path.startsWith(`${repo}/`) || path.startsWith(temp))).toBe(true);
  });

  it("is empty without a usable temp dir rather than throwing", () => {
    expect(engineOwnedPaths({ tmpdir: undefined as unknown as string, files: [] })).toEqual([]);
    expect(engineOwnedPaths({ tmpdir: "relative/dir", files: [] })).toEqual([]);
  });
});

describe("deny forms", () => {
  it("writes each path and its subtree for every Claude write tool, with an absolute // prefix", () => {
    expect(engineOwnedWriteDenyClaude(["/tmp/x/.claude"], ["Write", "Edit"])).toEqual([
      "Write(//tmp/x/.claude)",
      "Write(//tmp/x/.claude/**)",
      "Edit(//tmp/x/.claude)",
      "Edit(//tmp/x/.claude/**)",
    ]);
  });

  it("writes each path and its subtree as OpenCode edit keys", () => {
    expect(engineOwnedEditDenyOpencode(["/tmp/x/.claude/"])).toEqual({
      "/tmp/x/.claude": "deny",
      "/tmp/x/.claude/*": "deny",
    });
  });
});
