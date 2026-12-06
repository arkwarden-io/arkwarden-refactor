/**
 * `identifier-style` — Terraform block labels that depart from the style every
 * published guide agrees on: lower-case words joined by underscores, and no
 * repeat of the resource type in the label (HashiCorp's style guide, Google
 * Cloud's Terraform best practices, AWS Prescriptive Guidance).
 *
 * OFF UNLESS THE REPOSITORY OPTS IN (`identifier_style: snake_case`). A first
 * scan of an inherited estate would otherwise report most of its resources, and
 * a team with a house style of its own has not done anything wrong.
 *
 * WHICH LABELS, AND WHY NOT THE OTHERS. Only `resource`, `data` and `module`
 * labels: a rename of one of those is invisible outside its directory once a
 * `moved {}` block carries the state across, so the fix is one the plan can
 * prove is a no-op. A `variable` or `output` name is a module's INTERFACE —
 * callers, `.tfvars` files and `terraform_remote_state` readers use it — so a
 * rename there breaks code this scan cannot see, and it is not reported.
 *
 * NOTHING HERE REWRITES HCL. The finding names the new label and the `moved {}`
 * block; the agent edits, and the plan gate proves the resource set did not
 * change. A suggestion is withheld when it would collide with a label already
 * in the directory (or with another suggestion), because two blocks with one
 * address do not parse.
 */

import { groupFilesByDir } from "#app/mcp/roots";
import { parseBlocks } from "#app/mcp/terraform/hcl";
import { BAND_SEVERITY, IDENTIFIER_STYLE, NATIVE_SOURCE } from "#app/mcp/terraform/nativeRules";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";
import { codeSpan, inertSpanText } from "#app/mcp/untrustedContent";

/** The `identifier_style` setting. `off` is the default. */
export type IdentifierStyle = "off" | "snake_case";

const SNAKE_CASE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

type Kind = "resource" | "data" | "module";

interface Site {
  kind: Kind;
  /** the resource or data source type; empty for a module. */
  type: string;
  name: string;
  file: string;
  line: number;
}

/** The address Terraform knows the block by. */
function address(kind: Kind, type: string, name: string): string {
  if (kind === "module") return `module.${name}`;
  return kind === "data" ? `data.${type}.${name}` : `${type}.${name}`;
}

/** Lower-case words joined by underscores: `WebServer-1` → `web_server_1`. */
export function toSnakeCase(label: string): string {
  return label
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/**
 * What is wrong with a label, or null when nothing is. `type` is empty for a
 * module, which has no type to repeat.
 */
export function identifierProblem(type: string, name: string): string | null {
  const repeats = type !== "" && name.toLowerCase().includes(type.toLowerCase());
  if (repeats) return `repeats its type \`${type}\``;
  if (!SNAKE_CASE.test(name)) return "is not snake_case (lower-case words joined by underscores)";
  return null;
}

/** The label to suggest, before the collision check. Null when none is safe to offer. */
export function suggestLabel(type: string, name: string): string | null {
  let base = name;
  if (type !== "") {
    const at = base.toLowerCase().indexOf(type.toLowerCase());
    if (at >= 0) base = base.slice(0, at) + base.slice(at + type.length);
  }
  // Google's guidance names the single resource of its type `main`, which is
  // also what is left when the label was nothing but the type.
  const snake = toSnakeCase(base) || "main";
  return /^[a-z]/.test(snake) ? snake : null;
}

function sitesOf(file: SourceFile): Site[] {
  const out: Site[] = [];
  for (const block of parseBlocks(file.hcl, ["resource", "data", "module"])) {
    const kind = block.keyword as Kind;
    const [first = "", second = ""] = block.labels;
    const type = kind === "module" ? "" : first;
    const name = kind === "module" ? first : second;
    if (name === "") continue;
    out.push({ kind, type, name, file: file.path, line: block.line });
  }
  return out;
}

function hint(site: Site, to: string | null): string {
  // the label comes from the pull request and is written into code spans below
  const from = inertSpanText(address(site.kind, site.type, site.name));
  if (to === null) {
    return (
      `Rename \`${from}\` to a snake_case label that does not repeat its type and is not already ` +
      "used in this directory, and update every reference to it in the directory" +
      (site.kind === "data"
        ? ". A data source holds no state to move, so no `moved {}` block is needed."
        : ", with a `moved {}` block from the old address to the new one so the plan shows no change.")
    );
  }
  const target = address(site.kind, site.type, to);
  if (site.kind === "data") {
    return (
      `Rename the label to \`${to}\` and update every reference from \`${from}\` to \`${target}\` in ` +
      "this directory. A data source holds no state to move, so no `moved {}` block is needed."
    );
  }
  return (
    `Rename the label to \`${to}\`, update every reference from \`${from}\` to \`${target}\` in this ` +
    `directory, and add \`moved { from = ${from} to = ${target} }\` beside it (Terraform 1.1+, ` +
    "OpenTofu 1.6+). The plan must show no change; a plan that shows a replacement means a reference " +
    "or the `moved {}` block is wrong."
  );
}

/**
 * Scan an already-read tree. Pure. Returns nothing when the style is `off`, so
 * the rule costs nothing on the repositories that have not opted in.
 */
export function scanIdentifierStyle(
  files: readonly SourceFile[],
  style: IdentifierStyle,
): Concern[] {
  if (style === "off") return [];
  const concerns: Concern[] = [];
  for (const [, dirFiles] of groupFilesByDir(files)) {
    const sites = dirFiles.flatMap(sitesOf);
    // Every address the directory already uses, plus every one a suggestion
    // below has claimed, so no two blocks are ever pointed at the same address.
    const taken = new Set(sites.map((s) => address(s.kind, s.type, s.name)));
    for (const site of sites) {
      const problem = identifierProblem(site.type, site.name);
      if (problem === null) continue;
      let to = suggestLabel(site.type, site.name);
      if (to !== null && taken.has(address(site.kind, site.type, to))) to = null;
      if (to !== null) taken.add(address(site.kind, site.type, to));
      const from = address(site.kind, site.type, site.name);
      concerns.push(
        buildConcern({
          source: NATIVE_SOURCE,
          rule: IDENTIFIER_STYLE,
          file: site.file,
          line: site.line,
          severity: BAND_SEVERITY.advisory,
          category: "style",
          evidence: `The label of ${codeSpan(from)} ${problem}.`,
          remediation_hint: hint(site, to),
        }),
      );
    }
  }
  return concerns;
}
