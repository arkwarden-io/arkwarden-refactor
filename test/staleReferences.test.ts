import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Guards against dead cross-references in comments and docs.
 *
 * This repo was extracted from a monorepo where it lived under `action/` in a
 * repo slugged `infraweaver/app`, alongside a `wiki/` directory. The extraction
 * left ~70 comments pointing at paths, a repo and design docs that do not exist
 * here — the kind of rot nothing else catches, because a stale comment compiles,
 * lints and passes every other test. These checks are cheap and exact: each bans
 * a pattern with no legitimate use in this tree, so a hit is always a real
 * defect rather than a judgement call.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** This file's own repo-relative path. It has to be excluded from its own scan:
 *  every pattern below is banned BECAUSE it appears here, in the test name and
 *  the comment explaining it, so a self-scan reports itself forever. Derived
 *  from `import.meta.url` rather than hardcoded, so renaming the file cannot
 *  silently re-arm the self-report. */
const SELF = relative(ROOT, fileURLToPath(import.meta.url)).replaceAll(
  "\\",
  "/",
);

/** Tracked text files, minus vendored schema fixtures (third-party prose we
 *  neither own nor may edit — CycloneDX's schemas cite Wikipedia constantly). */
const FILES = execSync("git ls-files", { cwd: ROOT, encoding: "utf8" })
  .split("\n")
  .filter(
    (f) =>
      f &&
      /(\.(ts|tsx|js|mjs|yml|yaml|md|sh|json)|Dockerfile)$/.test(f) &&
      !f.startsWith("fixtures/") &&
      f !== SELF,
  );

interface Hit {
  file: string;
  line: number;
  text: string;
}

function scan(
  predicate: (line: string) => boolean,
  fileFilter: (f: string) => boolean = () => true,
): Hit[] {
  const hits: Hit[] = [];
  for (const file of FILES.filter(fileFilter)) {
    const lines = readFileSync(join(ROOT, file), "utf8").split(/\r?\n/);
    lines.forEach((text, i) => {
      if (predicate(text)) hits.push({ file, line: i + 1, text: text.trim() });
    });
  }
  return hits;
}

const format = (hits: Hit[]) =>
  hits.map((h) => `${h.file}:${h.line}  ${h.text.slice(0, 100)}`);

describe("stale cross-references", () => {
  it("no comment points at a `wiki/` directory (this repo has none)", () => {
    // wikipedia.org URLs are a different thing entirely.
    const hits = scan((l) => /(^|[^.\w])wiki\/[a-z0-9-]+\.md/i.test(l));
    expect(format(hits)).toEqual([]);
  });

  it("no comment uses the monorepo-era `action/<dir>/` path prefix", () => {
    // `action.yml`, `action/` inside a container path (`/app/action`) and the
    // word "action" in prose are all fine; a repo-relative `action/src/…`,
    // `action/mcp/…` etc. is not — those directories became `src/`, `test/`
    // and `scripts/` at this repo's root.
    const hits = scan((l) =>
      /(^|[^\w./-])action\/(mcp|utils|agents|internal|skills|modes|prep|commands|i18n|test|scripts)\//.test(
        l,
      ),
    );
    expect(format(hits)).toEqual([]);
  });

  it("no comment references the pre-extraction `infraweaver/app` repo", () => {
    // Its issue, PR and workflow-run numbers resolve nowhere reachable, so a
    // citation of one is worse than no citation. This repo is
    // `infraweaver-io/infraweaver-action`.
    const hits = scan((l) => /infraweaver\/app\b/.test(l));
    expect(format(hits)).toEqual([]);
  });

  it("every `docs/…` path named in source or docs actually exists", () => {
    // Catches both directions of rot: a doc that was renamed, and a comment
    // citing an internal design doc that was never published. Test files are
    // excluded — they use `docs/foo.md` as throwaway fixture data.
    const hits = scan(
      (l) => {
        const matches = l.match(/(?<!\/)\bdocs\/[A-Za-z0-9_./-]+\.[a-z]+/g);
        if (!matches) return false;
        // A `docs/` segment inside a URL belongs to somebody else's repo.
        return matches.some(
          (m) => !existsSync(join(ROOT, m)) && !l.includes(`/${m}`),
        );
      },
      (f) => !/\.test\.ts$/.test(f),
    );
    expect(format(hits)).toEqual([]);
  });

  it("every namespaced `pnpm <script>` mentioned is defined in package.json", () => {
    // `pnpm runtest:docker`, `pnpm play:docker` and `pnpm dev:run:docker` were
    // documented in four places and defined in none. Only namespaced names are
    // checked: bare `pnpm <word>` is undistinguishable from English prose.
    const scripts = new Set(
      Object.keys(
        JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts,
      ),
    );
    const hits = scan((l) => {
      const matches = l.matchAll(
        /\bpnpm (?:run )?([a-z][a-z0-9_-]*:[a-z0-9:_-]+)/g,
      );
      return [...matches].some((m) => m[1] !== undefined && !scripts.has(m[1]));
    });
    expect(format(hits)).toEqual([]);
  });
});
