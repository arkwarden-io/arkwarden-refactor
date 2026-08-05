/**
 * Generates the infraweaver-ui website's action-inputs data module from
 * `action.yml`, so the public `/docs/action-inputs` page can't silently drift
 * from what the action actually accepts. `action.yml` is the single source of
 * truth; the website table is a render of it — the same guarantee
 * `generate-input-docs.ts` gives the in-repo `docs/action-inputs.md`.
 *
 * The website is a SEPARATE, independently-deployed repo (a sibling checkout,
 * `../infraweaver-ui`), so it can't read `action.yml` at its own build time. This
 * engine script (the repo that OWNS `action.yml`) writes a committed TS data
 * module into that sibling instead:
 *   ../infraweaver-ui/src/app/(marketing)/docs/action-inputs/generated-manifest.ts
 *
 * - regenerate: `pnpm docs:ui-inputs` (writes only when the sibling exists)
 * - drift guard: `test/uiInputDocs.test.ts` re-renders and compares against the
 *   committed sibling file, and SKIPS when the sibling isn't checked out (e.g.
 *   the engine's own isolated CI). Run the engine test suite locally, where both
 *   repos live side by side, to catch an `action.yml` change that wasn't
 *   regenerated into the website.
 *
 * The renderer is exported so the drift test exercises the exact code path that
 * writes the file.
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

/** Render the website's generated TS data module from `action.yml`. Values are
 * serialized with JSON.stringify, so any quote/newline/backtick/`${` in a
 * description becomes a correctly-escaped double-quoted string literal. */
export function renderUiInputsModule(): string {
  const manifest = parse(readFileSync(actionYmlPath, "utf8")) as ActionManifest;
  const inputs = Object.entries(manifest.inputs ?? {});
  const outputs = Object.entries(manifest.outputs ?? {});

  const inputRow = ([name, input]: [string, ActionInput]) =>
    `  { name: ${JSON.stringify(name)}, required: ${input.required === true}, ` +
    `default: ${input.default === undefined ? "null" : JSON.stringify(String(input.default))}, ` +
    `description: ${JSON.stringify(flatten(input.description))} },`;

  const outputRow = ([name, output]: [string, { description?: string }]) =>
    `  { name: ${JSON.stringify(name)}, description: ${JSON.stringify(flatten(output.description))} },`;

  return `${[
    "// GENERATED FILE — do not edit by hand.",
    "// Source of truth: infraweaver/action.yml. Regenerate from the infraweaver engine",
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
const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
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
