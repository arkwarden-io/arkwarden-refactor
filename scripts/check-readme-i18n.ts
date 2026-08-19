import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

/**
 * Staleness gate for the translated README summaries (docs/i18n/README.<lang>.md),
 * the engine-side counterpart of the Cloud `check:i18n` staleness check. The
 * translated files are curated subsets of the canonical English README, so the one
 * failure mode that matters is silent drift: the English README moving while the
 * summaries quietly go stale. We hash the whole English README and compare it to
 * the value recorded when the translations were last reviewed — coarse on purpose
 * (any English edit re-flags them), because under-flagging a stale translation is
 * worse than an occasional re-review. Untranslated is fine; silently outdated is not.
 *
 *   node scripts/check-readme-i18n.ts            — CI gate
 *   node scripts/check-readme-i18n.ts --stamp    — record the current English hash
 *                                                  after reviewing the summaries
 */

const LANGUAGES = ["de", "es", "pl", "ro"] as const;

const readmeUrl = new URL("../README.md", import.meta.url);
const hashFileUrl = new URL("../docs/i18n/.readme-hash.json", import.meta.url);

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Machine-written lines are exempt from the staleness hash: release-please
 * rewrites the `x-release-please`-annotated version badge in every release PR,
 * and a version number is not content a translator needs to re-review. Without
 * this, the release `verify` job fails this gate on every automated release.
 * Every HUMAN edit still re-flags the translations — the coarseness is only
 * relaxed for lines the release robot owns.
 */
function normalize(text: string): string {
  return text
    .split("\n")
    .filter((line) => !line.includes("x-release-please"))
    .join("\n");
}

const current = sha256(normalize(readFileSync(readmeUrl, "utf-8")));

if (process.argv.includes("--stamp")) {
  writeFileSync(hashFileUrl, `${JSON.stringify({ "README.md": current }, null, 2)}\n`);
  console.log("stamped README.md hash for the translated summaries");
  process.exit(0);
}

const errors: string[] = [];

for (const lang of LANGUAGES) {
  const url = new URL(`../docs/i18n/README.${lang}.md`, import.meta.url);
  if (!existsSync(url)) {
    errors.push(`missing translated summary docs/i18n/README.${lang}.md`);
  }
}

let recorded: Record<string, string> = {};
try {
  recorded = JSON.parse(readFileSync(hashFileUrl, "utf-8"));
} catch {
  errors.push(
    "docs/i18n/.readme-hash.json missing — run: node scripts/check-readme-i18n.ts --stamp",
  );
}

if (recorded["README.md"] && recorded["README.md"] !== current) {
  errors.push(
    "README.md changed since the translated summaries (docs/i18n/README.*.md) were last reviewed. " +
      "Re-review each against the English intro / Quickstart / How it works, then re-stamp: " +
      "node scripts/check-readme-i18n.ts --stamp",
  );
}

if (errors.length) {
  console.error(`check:readme-i18n failed (${errors.length}):\n`);
  for (const e of errors) console.error(`  ✗ ${e}`);
  process.exit(1);
}
console.log("check:readme-i18n ok");
