/**
 * Generates the arkwarden-cloud website's action-inputs data module from
 * `action.yml`, so the public `/docs/action-inputs` page can't silently drift
 * from what the action actually accepts. `action.yml` is the single source of
 * truth; the website table is a render of it — the same guarantee
 * `generate-input-docs.ts` gives the in-repo `docs/action-inputs.md`.
 *
 * The website is a SEPARATE, independently-deployed repo (a sibling checkout,
 * `../arkwarden-cloud`), so it can't read `action.yml` at its own build time. This
 * Action script (the repo that OWNS `action.yml`) writes a committed TS data
 * module into that sibling instead:
 *   ../arkwarden-cloud/src/app/[locale]/(marketing)/docs/action-inputs/generated-manifest.ts
 *
 * - regenerate: `pnpm docs:ui-inputs` (writes only when the sibling exists)
 * - drift guard: `test/uiInputDocs.test.ts` imports the committed sibling module
 *   and deep-equals its rows against `actionRows()`, and SKIPS when the sibling
 *   isn't checked out (e.g. the Action's own isolated CI). Run the Action test
 *   suite locally, where both repos live side by side, to catch an `action.yml`
 *   change that wasn't regenerated into the website.
 *
 * The same run also keeps the website's Action pin (`ACTION_REF` in
 * `../arkwarden-cloud/src/config/action.ts`, which generated workflows and docs use after
 * `uses:`) on the commit of the latest RELEASED version of this repo: the version comes
 * from `package.json`, the commit from `git rev-parse v<version>^{commit}`. When that tag
 * does not resolve locally (shallow clone, no tags, or a release PR whose tag is not cut
 * yet) the pin is left alone and the run says so; the drift guard skips the same way.
 *
 * The guard compares DATA, not bytes. It used to string-compare the committed
 * file against a fresh render, which made it fail on formatting alone: the
 * website repo reflows the generated file (its Prettier breaks long description
 * lines) and every reflow looked like drift. Formatting is not a correctness
 * property of a table of inputs, and a guard that cries wolf about indentation
 * gets ignored — so `actionRows()` is the seam both sides agree on.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "yaml";

interface ActionInput {
  description?: string;
  required?: boolean;
  default?: string;
}

interface ActionManifest {
  inputs?: Record<string, ActionInput>;
  outputs?: Record<string, { description?: string }>;
}

const scriptDir = dirname(fileURLToPath(import.meta.url));
const actionYmlPath = join(scriptDir, "..", "action.yml");

/** the committed data module inside the sibling arkwarden-cloud checkout. The
 * marketing docs moved under a `[locale]` segment in the next-intl restructure —
 * keep this path in step with the app tree or the manifest silently stops
 * regenerating (it did: `iac_languages`/`opentofu_mcp` were missing until this
 * fix). */
export const UI_MANIFEST_PATH = join(
  scriptDir,
  "..",
  "..",
  "arkwarden-cloud",
  "src",
  "app",
  "[locale]",
  "(marketing)",
  "docs",
  "action-inputs",
  "generated-manifest.ts",
);

/** the Action pin inside the sibling arkwarden-cloud checkout. */
export const UI_ACTION_PATH = join(
  scriptDir,
  "..",
  "..",
  "arkwarden-cloud",
  "src",
  "config",
  "action.ts",
);

/** a release of this repo: its version and the commit its tag points at. */
export interface ReleasedAction {
  version: string;
  commit: string;
}

/**
 * The latest released version (`package.json`) and the commit its `v<version>` tag points
 * at, or `{ skip }` saying why neither can be known locally. `package.json` runs ahead of the
 * tag while a release PR is open, and a shallow or tagless clone has no tag at all; in both
 * cases the pin must not move, so this never guesses a commit.
 */
export function resolveReleasedAction(
  repoDir: string = join(scriptDir, ".."),
): ReleasedAction | { skip: string } {
  const pkg = JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8")) as {
    version?: string;
  };
  const version = pkg.version ?? "";
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    return { skip: `package.json has no plain x.y.z version (got ${JSON.stringify(version)})` };
  }
  try {
    const commit = execFileSync(
      "git",
      ["rev-parse", "--verify", "--quiet", `v${version}^{commit}`],
      {
        cwd: repoDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    // 40 hex digits for a SHA-1 repository, 64 for a SHA-256 one (this repository is SHA-256).
    if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) return { version, commit };
  } catch {
    // fall through: the tag is not here
  }
  return {
    skip: `tag v${version} does not resolve in this clone (shallow clone, no tags fetched, or the release is not tagged yet)`,
  };
}

const COMMIT_LINE = /^(export const ACTION_COMMIT = )"[^"]*"(;)$/m;
const VERSION_LINE = /^(export const ACTION_VERSION = )"[^"]*"(;)$/m;

/** the commit and version the website's `action.ts` currently pins, or null when its shape is unrecognised. */
export function parseUiActionPin(source: string): { commit: string; version: string } | null {
  const commit = /^export const ACTION_COMMIT = "([^"]*)";$/m.exec(source)?.[1];
  const version = /^export const ACTION_VERSION = "([^"]*)";$/m.exec(source)?.[1];
  return commit === undefined || version === undefined ? null : { commit, version };
}

/**
 * `source` (the website's `src/config/action.ts`) with its pin moved to `release`.
 * `ACTION_REF` is derived from the two constants in that file, so rewriting them rewrites
 * the ref. Throws when the file no longer has those constants, rather than skipping quietly.
 */
export function renderUiActionConfig(source: string, release: ReleasedAction): string {
  if (!COMMIT_LINE.test(source) || !VERSION_LINE.test(source)) {
    throw new Error(
      "arkwarden-cloud src/config/action.ts no longer declares ACTION_COMMIT and ACTION_VERSION as string constants; update scripts/generate-ui-inputs.ts",
    );
  }
  return source
    .replace(COMMIT_LINE, `$1"${release.commit}"$2`)
    .replace(VERSION_LINE, `$1"v${release.version}"$2`)
    .replace(
      /`v\d+\.\d+\.\d+` is the commit the `v\d+\.\d+` tag points at/,
      `\`v${release.version}\` is the commit the \`v${release.version.split(".").slice(0, 2).join(".")}\` tag points at`,
    );
}

/** fold a multi-line description into one line, exactly as the markdown renderer
 * does, so the website text matches `docs/action-inputs.md` cell-for-cell. */
function flatten(text: string | undefined): string {
  if (!text) return "";
  return text.replaceAll(/\s*\n\s*/g, " ").trim();
}

/** one row of the website's inputs table, as the generated module declares it. */
export interface ActionInputRow {
  name: string;
  required: boolean;
  default: string | null;
  description: string;
}

/** one row of the website's outputs table. */
export interface ActionOutputRow {
  name: string;
  description: string;
}

/**
 * The DATA the website's table is made of, read straight from `action.yml`.
 *
 * Split out from the renderer because this — not the file's byte layout — is
 * what the drift guard compares. `test/uiInputDocs.test.ts` imports the
 * committed module and deep-equals it against these rows, so the sibling repo
 * stays free to format the generated file however it likes (its Prettier setup
 * reflows long descriptions; ours does not) while a renamed, added, removed or
 * reworded input still fails the build.
 */
export function actionRows(): {
  inputs: ActionInputRow[];
  outputs: ActionOutputRow[];
} {
  const manifest = parse(readFileSync(actionYmlPath, "utf8")) as ActionManifest;
  return {
    inputs: Object.entries(manifest.inputs ?? {}).map(([name, input]) => ({
      name,
      required: input.required === true,
      default: input.default === undefined ? null : String(input.default),
      description: flatten(input.description),
    })),
    outputs: Object.entries(manifest.outputs ?? {}).map(([name, output]) => ({
      name,
      description: flatten(output.description),
    })),
  };
}

/** Render the website's generated TS data module from `action.yml`. Values are
 * serialized with JSON.stringify, so any quote/newline/backtick/`${` in a
 * description becomes a correctly-escaped double-quoted string literal. */
export function renderUiInputsModule(): string {
  const { inputs, outputs } = actionRows();

  const inputRow = (row: ActionInputRow) =>
    `  { name: ${JSON.stringify(row.name)}, required: ${row.required}, ` +
    `default: ${row.default === null ? "null" : JSON.stringify(row.default)}, ` +
    `description: ${JSON.stringify(row.description)} },`;

  const outputRow = (row: ActionOutputRow) =>
    `  { name: ${JSON.stringify(row.name)}, description: ${JSON.stringify(row.description)} },`;

  return `${[
    "// GENERATED FILE — do not edit by hand.",
    "// Source of truth: arkwarden-refactor/action.yml. Regenerate from the arkwarden-refactor",
    "// repo with `pnpm docs:ui-inputs`; drift-guarded by arkwarden's",
    "// test/uiInputDocs.test.ts (which fails locally when both repos are checked out",
    "// side by side and action.yml changed without a re-render).",
    "",
    "export interface ActionInputRow {",
    "  name: string;",
    "  required: boolean;",
    "  /** the action's default, or null when unset (applied at the consumer). */",
    "  default: string | null;",
    "  description: string;",
    "}",
    "",
    "export interface ActionOutputRow {",
    "  name: string;",
    "  description: string;",
    "}",
    "",
    "export const ACTION_INPUTS: ActionInputRow[] = [",
    ...inputs.map(inputRow),
    "];",
    "",
    "export const ACTION_OUTPUTS: ActionOutputRow[] = [",
    ...outputs.map(outputRow),
    "];",
  ].join("\n")}\n`;
}

// pathToFileURL (not a `file://${argv[1]}` template) so the check also works on
// Windows, where argv[1] is a backslashed path with a drive letter.
const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  if (!existsSync(dirname(UI_MANIFEST_PATH))) {
    process.stdout.write(
      `skipped: sibling arkwarden-cloud not found at ${dirname(UI_MANIFEST_PATH)}\n`,
    );
  } else {
    writeFileSync(UI_MANIFEST_PATH, renderUiInputsModule());
    process.stdout.write(`wrote ${UI_MANIFEST_PATH}\n`);
  }
  if (!existsSync(UI_ACTION_PATH)) {
    process.stdout.write(`skipped: no Action pin at ${UI_ACTION_PATH}\n`);
  } else {
    const release = resolveReleasedAction();
    if ("skip" in release) {
      process.stdout.write(`skipped Action pin: ${release.skip}\n`);
    } else {
      writeFileSync(
        UI_ACTION_PATH,
        renderUiActionConfig(readFileSync(UI_ACTION_PATH, "utf8"), release),
      );
      process.stdout.write(`wrote ${UI_ACTION_PATH} (v${release.version} @ ${release.commit})\n`);
    }
  }
}
