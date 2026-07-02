import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderActionInputDocs } from "./generate-input-docs.ts";
import { renderModelDocs } from "./generate-model-docs.ts";
import { renderSecurityModelDoc } from "./generate-security-docs.ts";

// Fast, dedicated CI gate that the committed generated docs are in sync with
// their source — the same discipline as check-entrypoint-imports.ts, so a
// stale doc fails in seconds with an actionable message instead of only
// surfacing deep in the instrumented `test:coverage` run. Each entry pairs a
// committed markdown file with the render function that produces it and the
// script that rewrites it. The colocated vitest drift tests (test/*Docs.test.ts)
// stay as the semantic guards; this is the aggregate "is it committed" check.
interface GeneratedDoc {
  /** repo-relative path of the committed doc. */
  path: string;
  /** the pure render function that is the source of truth. */
  render: () => string;
  /** the pnpm script that rewrites it (named in the failure message). */
  regenerate: string;
}

const GENERATED_DOCS: GeneratedDoc[] = [
  {
    path: "docs/action-inputs.md",
    render: renderActionInputDocs,
    regenerate: "pnpm docs:inputs",
  },
  { path: "docs/models.md", render: renderModelDocs, regenerate: "pnpm docs:models" },
  {
    path: "docs/security-model.md",
    render: renderSecurityModelDoc,
    regenerate: "pnpm docs:security",
  },
];

/** the docs whose committed bytes no longer match a fresh render. */
export function collectDocDrift(docs: GeneratedDoc[] = GENERATED_DOCS): GeneratedDoc[] {
  return docs.filter((doc) => {
    const committed = readFileSync(new URL(`../${doc.path}`, import.meta.url), "utf-8")
      // normalize CRLF so a Windows checkout (or core.autocrlf) can't false-fail.
      .replaceAll("\r\n", "\n");
    return committed !== doc.render();
  });
}

function checkGeneratedDocs(): void {
  const drifted = collectDocDrift();
  if (drifted.length === 0) {
    console.log("generated-docs guard passed");
    return;
  }
  console.error("generated-docs guard failed. these committed docs are stale:");
  for (const doc of drifted) {
    console.error(`- ${doc.path} — regenerate with \`${doc.regenerate}\` and commit it.`);
  }
  process.exit(1);
}

// Only run the gate when executed directly (`node scripts/check-generated-docs.ts`),
// not when imported by the colocated test. Node sets argv[1] to the resolved
// absolute path of the entry script, which equals fileURLToPath(import.meta.url)
// on every platform (incl. Windows backslash paths).
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  checkGeneratedDocs();
}
