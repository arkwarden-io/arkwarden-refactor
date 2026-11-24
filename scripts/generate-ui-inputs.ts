/**
 * Generates the infraweaver-ui website's action-inputs data module from
 * `action.yml`, so the public `/docs/action-inputs` page can't silently drift
 * from what the action actually accepts. `action.yml` is the single source of
 * truth; the website table is a render of it — the same guarantee
 * `generate-input-docs.ts` gives the in-repo `docs/action-inputs.md`.
 *
 * The website is a SEPARATE, independently-deployed repo (a sibling checkout,
 * `../infraweaver-ui`), so it can't read `action.yml` at its own build time. This
 * Action script (the repo that OWNS `action.yml`) writes a committed TS data
 * module into that sibling instead:
 *   ../infraweaver-ui/src/app/[locale]/(marketing)/docs/action-inputs/generated-manifest.ts
 *
 * - regenerate: `pnpm docs:ui-inputs` (writes only when the sibling exists)
 * - drift guard: `test/uiInputDocs.test.ts` imports the committed sibling module
 *   and deep-equals its rows against `actionRows()`, and SKIPS when the sibling
 *   isn't checked out (e.g. the Action's own isolated CI). Run the Action test
 *   suite locally, where both repos live side by side, to catch an `action.yml`
 *   change that wasn't regenerated into the website.
 *
 * The guard compares DATA, not bytes. It used to string-compare the committed
 * file against a fresh render, which made it fail on formatting alone: the
 * website repo reflows the generated file (its Prettier breaks long description
 * lines) and every reflow looked like drift. Formatting is not a correctness
 * property of a table of inputs, and a guard that cries wolf about indentation
 * gets ignored — so `actionRows()` is the seam both sides agree on.
 */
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

/** the committed data module inside the sibling infraweaver-ui checkout. The
 * marketing docs moved under a `[locale]` segment in the next-intl restructure —
 * keep this path in step with the app tree or the manifest silently stops
 * regenerating (it did: `iac_languages`/`opentofu_mcp` were missing until this
 * fix). */
export const UI_MANIFEST_PATH = join(
  scriptDir,
  "..",
  "..",
  "infraweaver-ui",
  "src",
  "app",
  "[locale]",
  "(marketing)",
  "docs",
  "action-inputs",
  "generated-manifest.ts",
);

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
    "// Source of truth: infraweaver-action/action.yml. Regenerate from the infraweaver-action",
    "// repo with `pnpm docs:ui-inputs`; drift-guarded by infraweaver's",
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
      `skipped: sibling infraweaver-ui not found at ${dirname(UI_MANIFEST_PATH)}\n`,
    );
  } else {
    writeFileSync(UI_MANIFEST_PATH, renderUiInputsModule());
    process.stdout.write(`wrote ${UI_MANIFEST_PATH}\n`);
  }
}
