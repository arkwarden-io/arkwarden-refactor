/**
 * Regenerates THIRD_PARTY_NOTICES.md: the licence texts and copyright notices of
 * the third-party packages bundled into `dist/`.
 *
 * `esbuild.config.js` inlines every dependency, so the shipped set is exactly the
 * packages whose modules esbuild kept. esbuild writes a `// node_modules/...`
 * comment above each bundled module, which lets this script read the shipped set
 * off the built artefact instead of guessing it from package.json. Each package's
 * name, version, licence and licence/NOTICE files are then read from the installed
 * tree. First-party `@arkwarden/*` packages are our own code and are left out.
 *
 *   pnpm build && pnpm run notices           write THIRD_PARTY_NOTICES.md
 *   pnpm build && pnpm run notices -- --check  fail if the file is out of date
 *
 * Dependency-free: node built-ins only.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(root, "dist");
const outFile = join(root, "THIRD_PARTY_NOTICES.md");

/** SPDX ids that are permissive or AGPL-3.0-compatible. Anything else is flagged. */
const COMPATIBLE = new Set([
  "0BSD",
  "Apache-2.0",
  "BlueOak-1.0.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "CC0-1.0",
  "ISC",
  "MIT",
  "MIT-0",
  "MPL-2.0",
  "Python-2.0",
  "Unlicense",
  "Public domain",
  "WTFPL",
  "Zlib",
  "AGPL-3.0-only",
  "AGPL-3.0-or-later",
  "LGPL-3.0-only",
  "LGPL-3.0-or-later",
]);

const LICENCE_FILE = /^(licen[cs]e|copying|notice|unlicense)([-._].*)?$/i;
const FIRST_PARTY = /^@arkwarden\//;

/** Every package directory that has at least one module in the bundle. */
function bundledPackageDirs() {
  const dirs = new Set();
  const files = readdirSync(distDir).filter((f) => /\.(m?js)$/.test(f));
  if (files.length === 0) throw new Error("dist/ has no bundle; run `pnpm build` first.");
  for (const file of files) {
    for (const line of readFileSync(join(distDir, file), "utf8").split("\n")) {
      if (!line.startsWith("// node_modules/")) continue;
      const path = line.slice(3).trim();
      const marker = "node_modules/";
      const at = path.lastIndexOf(marker) + marker.length;
      const parts = path.slice(at).split("/");
      const name = parts[0].startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
      dirs.add(join(root, path.slice(0, at), name));
    }
  }
  return [...dirs];
}

/** Packages whose package.json `license` field is not an SPDX id. */
const LICENCE_OVERRIDES = {
  // README: "released as public-domain" (the tv4 licence URL the field points at).
  "uri-templates": "Public domain",
};

const MIT_TEXT = (holder) => `MIT License

Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

const ISC_TEXT = (holder) => `ISC License

Copyright (c) ${holder}

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.`;

/**
 * For a package that ships no licence file: the standard MIT or ISC text with the
 * holder taken from package.json, so the notice is still reproduced. Anything else
 * returns undefined and is reported for a manual look.
 */
function standardText(pkg, licence) {
  const holder =
    (typeof pkg.author === "string" ? pkg.author : pkg.author?.name)
      ?.replace(/\s*[<(].*$/, "")
      .trim() || `the ${pkg.name} authors`;
  if (licence === "MIT") return MIT_TEXT(holder);
  if (licence === "ISC") return ISC_TEXT(holder);
  return undefined;
}

function licenceOf(pkg) {
  if (LICENCE_OVERRIDES[pkg.name]) return LICENCE_OVERRIDES[pkg.name];
  const l = pkg.license ?? pkg.licenses;
  if (typeof l === "string") return l;
  if (l && typeof l === "object" && !Array.isArray(l)) return l.type ?? "UNKNOWN";
  if (Array.isArray(l)) return l.map((x) => x.type).join(" OR ");
  return "UNKNOWN";
}

/** Every SPDX id in an expression must be acceptable for an OR to count as free. */
function isCompatible(expr) {
  const alternatives = expr.replace(/[()]/g, " ").split(/\s+OR\s+/);
  return alternatives.some((alt) =>
    alt.split(/\s+AND\s+/).every((id) => COMPATIBLE.has(id.trim().replace(/\+$/, ""))),
  );
}

/** LF endings and no trailing blanks, so the file passes the repo's line-ending check. */
function tidy(text) {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .trim();
}

function collect() {
  const byKey = new Map();
  for (const dir of bundledPackageDirs()) {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    if (FIRST_PARTY.test(pkg.name)) continue;
    const texts = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && LICENCE_FILE.test(e.name.replace(/\.(md|txt|markdown)$/i, "")))
      .map((e) => e.name)
      .sort()
      .map((name) => ({ name, text: tidy(readFileSync(join(dir, name), "utf8")) }));
    const repo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
    const licence = licenceOf(pkg);
    const standard = texts.length === 0 ? standardText(pkg, licence) : undefined;
    byKey.set(`${pkg.name}@${pkg.version}`, {
      name: pkg.name,
      version: pkg.version,
      licence,
      standard,
      repo: repo?.replace(/^git\+/, "").replace(/\.git$/, ""),
      texts,
    });
  }
  return [...byKey.values()].sort((a, b) =>
    a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name),
  );
}

function render(packages) {
  const out = [
    "# Third-party notices",
    "",
    "Arkwarden Refactor is licensed under the AGPL-3.0-or-later (see `LICENSE`). Its",
    "published bundle (`dist/`) inlines the third-party packages below. Their licence",
    "texts and copyright notices are reproduced here, as those licences require.",
    "",
    "This file is generated by `scripts/third-party-notices.mjs` from the built bundle.",
    "Do not edit it by hand.",
    "",
    `${packages.length} packages.`,
    "",
    "| Package | Version | Licence |",
    "| --- | --- | --- |",
    ...packages.map((p) => `| ${p.name} | ${p.version} | ${p.licence} |`),
    "",
  ];
  for (const p of packages) {
    out.push("---", "", `## ${p.name} ${p.version}`, "", `Licence: ${p.licence}`);
    if (p.repo) out.push(`Source: ${p.repo}`);
    out.push("");
    if (p.texts.length === 0) {
      out.push(
        `This package ships no licence file (licence per its package metadata: ${p.licence}).`,
        "",
      );
      if (p.standard) {
        out.push(
          "Standard text, with the copyright holder taken from the package metadata:",
          "",
          "```text",
          p.standard,
          "```",
          "",
        );
      }
    }
    for (const t of p.texts) {
      out.push(`### ${t.name}`, "", "```text", t.text, "```", "");
    }
  }
  return `${out.join("\n").replace(/\n+$/, "")}\n`;
}

const packages = collect();
const flagged = packages.filter((p) => !isCompatible(p.licence));
const missing = packages.filter((p) => p.texts.length === 0 && !p.standard);
const content = render(packages);

if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(outFile, "utf8");
  } catch {}
  if (current !== content) {
    console.error("THIRD_PARTY_NOTICES.md is out of date; run `pnpm build && pnpm run notices`.");
    process.exit(1);
  }
} else {
  writeFileSync(outFile, content);
  console.log(`wrote THIRD_PARTY_NOTICES.md (${packages.length} packages)`);
}
for (const p of flagged)
  console.warn(`licence needs review: ${p.name}@${p.version} (${p.licence})`);
for (const p of missing) console.warn(`no licence file: ${p.name}@${p.version} (${p.licence})`);
