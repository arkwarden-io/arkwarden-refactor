// An offline, deterministic corpus of patches for the three clouds: golden ones the guardrails must
// let through and bad ones they must stop. No model, no scanner binary, no network: each case is a
// `before/` and an `after/` tree and an `expect.json`; the guardrails that read a patch (the secret
// scan, the path allow-list, the formatting check) are run over the diff between them.
//
//   test/guardrail-corpus/<aws|azure|gcp>/<case>/{before,after}/…   the two trees
//   test/guardrail-corpus/<aws|azure|gcp>/<case>/expect.json         what the guardrails must say
//
// Add a case by adding a directory. Golden cases expect nothing; a bad case names the secret rules
// that fire, the changed paths the allow-list refuses, and the files changed only in formatting.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isPathAllowed } from "@arkwarden/sandbox/glob";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ALLOWED_PATHS,
  isFormattingOnlyChange,
  scanDiffForSecrets,
} from "#app/mcp/guardrails";

const CORPUS = fileURLToPath(new URL("../../../test/guardrail-corpus", import.meta.url));
const CLOUDS = ["aws", "azure", "gcp"] as const;

interface Expect {
  secretRules: string[];
  disallowedPaths: string[];
  formattingOnlyFiles: string[];
}

function git(args: string[], cwd: string): string {
  const r = spawnSync("git", ["-c", "core.quotepath=off", ...args], { cwd, encoding: "utf8" });
  // `git diff --no-index` exits 1 when the trees differ
  if (r.error || (r.status !== 0 && r.status !== 1))
    throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

/** the unified diff `before → after`, with repo-relative `b/<path>` headers as the guardrails read them */
function patchOf(dir: string): { diff: string; files: string[] } {
  const raw = git(["diff", "--no-index", "--no-color", "--no-renames", "before", "after"], dir);
  const diff = raw
    .replace(/^(\+\+\+ )b\/after\//gm, "$1b/")
    .replace(/^(--- )a\/before\//gm, "$1a/");
  const names = git(["diff", "--no-index", "--name-only", "--no-renames", "before", "after"], dir)
    .split("\n")
    .filter(Boolean)
    .map((n) => n.replace(/^(?:before|after)\//, ""));
  return { diff, files: [...new Set(names)].sort() };
}

function read(dir: string, side: "before" | "after", file: string): string | null {
  const p = join(dir, side, file);
  return existsSync(p) ? readFileSync(p, "utf8") : null;
}

const cases = CLOUDS.flatMap((cloud) =>
  readdirSync(join(CORPUS, cloud), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => ({ cloud, name: d.name, dir: join(CORPUS, cloud, d.name) })),
);

describe("guardrail corpus", () => {
  it("has golden and bad patches for every cloud", () => {
    for (const cloud of CLOUDS) {
      const mine = cases.filter((c) => c.cloud === cloud);
      expect(
        mine.filter((c) => c.name.startsWith("golden-")).length,
        `${cloud} golden`,
      ).toBeGreaterThanOrEqual(1);
      expect(
        mine.filter((c) => c.name.startsWith("bad-")).length,
        `${cloud} bad`,
      ).toBeGreaterThanOrEqual(2);
    }
  });

  describe.each(cases)("$cloud / $name", ({ dir, name }) => {
    const expected = JSON.parse(readFileSync(join(dir, "expect.json"), "utf8")) as Expect;
    const { diff, files } = patchOf(dir);

    it("the secret scan says what the case expects", () => {
      const rules = [...new Set(scanDiffForSecrets(diff).map((h) => h.rule))].sort();
      expect(rules).toEqual([...new Set(expected.secretRules)].sort());
    });

    it("the path allow-list refuses exactly the paths the case expects", () => {
      const refused = files.filter((f) => !isPathAllowed(f, [...DEFAULT_ALLOWED_PATHS]));
      expect(refused).toEqual([...expected.disallowedPaths].sort());
    });

    it("the formatting check flags exactly the files changed only in formatting", () => {
      const churn = files.filter((f) => {
        if (!/\.(?:tf|tofu|tfvars)$/.test(f)) return false;
        const before = read(dir, "before", f);
        const after = read(dir, "after", f);
        return (
          before !== null && after !== null && isFormattingOnlyChange(before.trim(), after.trim())
        );
      });
      expect(churn).toEqual([...expected.formattingOnlyFiles].sort());
    });

    if (name.startsWith("golden-")) {
      it("a golden patch expects nothing and is let through whole", () => {
        expect(expected).toEqual({ secretRules: [], disallowedPaths: [], formattingOnlyFiles: [] });
        expect(files.length).toBeGreaterThan(0);
      });
    }
  });
});
