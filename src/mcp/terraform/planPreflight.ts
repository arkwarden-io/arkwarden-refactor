/**
 * What a pull request may add before a credentialed job plans it.
 *
 * `terraform plan` runs the tree: `init` downloads and starts every provider the
 * tree names and every module it calls, and a plan evaluates `data "external"`, which
 * runs any program. With a cloud role in the environment that is the pull request's
 * author running code as the role. The plan job therefore sits behind an
 * `environment` with required reviewers AND this check, which refuses a diff that
 * adds one of the three things a plan would execute that nobody has vetted:
 *
 *   1. a `data "external"` data source (added, or an existing one whose body changed),
 *   2. a provider SOURCE the base commit did not use,
 *   3. a module SOURCE the base commit did not use (a version bump of a source
 *      already in use is not a new source; a local path is code of this very tree and
 *      is read like the rest of it).
 *
 * It compares two sets of Terraform files and reads HCL as HCL: comments and heredoc
 * bodies are blanked before any header is looked for (so a `data "external"` quoted
 * in a comment is not a declaration, and `data /* x *\/ "external" "y" {` is one),
 * and block extents come from the brace matcher, not from a line regex. JSON-syntax
 * files are parsed as JSON.
 *
 * FAIL CLOSED. A head file whose braces do not pair, JSON that does not parse, or a
 * provider/module source that is not a string literal cannot be vouched for, so each
 * is a problem. A BASE file that cannot be read only makes the baseline smaller,
 * which can add problems and never remove one.
 *
 * Pure: text in, problems out. Reading the trees is the command's job.
 */

import { posix } from "node:path";
import { bracesBalance } from "#app/mcp/guardrails/terraformGates";
import {
  isStringLiteral,
  maskNonCode,
  parseBlocks,
  stripTrailingComment,
  topLevelEntries,
} from "#app/mcp/terraform/hcl";

export interface TfFile {
  /** path relative to the checkout, forward slashes. */
  path: string;
  text: string;
}

/** the files a plan reads configuration from. */
export const PREFLIGHT_SUFFIXES = [".tf", ".tofu", ".tf.json", ".tofu.json"] as const;

interface Declared {
  /** `${dir}\0${address}` of each data "external" → the places and bodies it was declared with. */
  externals: Map<string, { path: string; address: string; body: string }[]>;
  /** provider sources, normalised, with a file that named each */
  providers: Map<string, string>;
  /** module sources (local paths excluded), with a file that named each */
  modules: Map<string, string>;
  /** files that could not be read, with why */
  unreadable: { path: string; why: string }[];
}

const isJsonPath = (p: string) => p.endsWith(".json");

/** `registry.terraform.io/` is the default host: `hashicorp/aws` and the full spelling are one source. */
function normaliseProviderSource(source: string): string {
  const s = source.trim().toLowerCase();
  return s.startsWith("registry.terraform.io/") ? s.slice("registry.terraform.io/".length) : s;
}

const isLocalModuleSource = (s: string) => s.startsWith("./") || s.startsWith("../");

function literalOf(value: string): string | undefined {
  if (!isStringLiteral(value)) return undefined;
  const v = stripTrailingComment(value).trim();
  return v.slice(1, -1);
}

const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
const asObj = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/** the local provider name a resource or data type implies (`aws_s3_bucket` → `aws`). */
const providerPrefix = (type: string): string => type.split("_")[0] ?? type;

/** what one directory declares and uses, to work out the providers it uses without declaring. */
interface DirUse {
  declared: Set<string>;
  used: Map<string, string>;
}

function emptyDeclared(): Declared {
  return { externals: new Map(), providers: new Map(), modules: new Map(), unreadable: [] };
}

function noteExternal(d: Declared, path: string, name: string, body: string): void {
  const dir = posix.dirname(path);
  const address = `data.external.${name}`;
  const key = `${dir}\0${address}`;
  const list = d.externals.get(key) ?? [];
  list.push({ path, address: `data "external" "${name}"`, body });
  d.externals.set(key, list);
}

function noteProvider(d: Declared, path: string, source: string): void {
  const norm = normaliseProviderSource(source);
  if (!d.providers.has(norm)) d.providers.set(norm, path);
}

function noteModule(d: Declared, path: string, source: string): void {
  if (isLocalModuleSource(source)) return;
  if (!d.modules.has(source)) d.modules.set(source, path);
}

function readHcl(d: Declared, dirs: Map<string, DirUse>, file: TfFile): void {
  const { path, text } = file;
  if (!bracesBalance(text)) {
    d.unreadable.push({ path, why: "its braces do not pair, so it cannot be read" });
    return;
  }
  const dir = posix.dirname(path);
  const use = dirs.get(dir) ?? { declared: new Set<string>(), used: new Map<string, string>() };
  dirs.set(dir, use);
  // comments and heredoc bodies blanked, offsets kept: headers are found in `code`, bodies read from `text`
  const code = maskNonCode(text);
  for (const block of parseBlocks(code, ["data", "module", "terraform", "provider", "resource"])) {
    const [first, second] = block.labels;
    if (block.keyword === "data" || block.keyword === "resource") {
      if (first === undefined) continue;
      // `data "external"` is its own check below; the provider it implies is not reported twice
      const isExternal = block.keyword === "data" && first === "external";
      if (first !== "terraform_data" && !isExternal) use.used.set(providerPrefix(first), path);
      if (isExternal && second !== undefined) {
        // the RAW text: a program held in a heredoc is the very thing that must not change unseen
        const body = text.slice(block.bodyStart + 1, block.end).replace(/\r\n/g, "\n");
        noteExternal(d, path, second, body);
      }
    } else if (block.keyword === "provider") {
      if (first !== undefined) use.used.set(first, path);
    } else if (block.keyword === "module") {
      const entry = topLevelEntries(block.body).find(
        (e) => e.name === "source" && e.kind === "attr",
      );
      const source = entry?.value ? literalOf(entry.value) : undefined;
      if (source === undefined) {
        d.unreadable.push({
          path,
          why: `module "${first ?? "?"}" has a source that is not a string literal`,
        });
      } else {
        noteModule(d, path, source);
      }
    } else if (block.keyword === "terraform") {
      for (const rp of parseBlocks(block.body, ["required_providers"])) {
        for (const entry of topLevelEntries(rp.body)) {
          use.declared.add(entry.name);
          if (entry.kind === "dynamic" || entry.value === null) continue;
          // legacy `aws = "~> 5.0"`: a version constraint, hashicorp's provider of that name
          if (entry.kind === "attr" && isStringLiteral(entry.value)) {
            noteProvider(d, path, `hashicorp/${entry.name}`);
            continue;
          }
          const src = /\bsource\s*=\s*([^\n,}]+)/.exec(entry.value);
          if (!src) {
            noteProvider(d, path, `hashicorp/${entry.name}`);
            continue;
          }
          const literal = literalOf((src[1] ?? "").trim());
          if (literal === undefined) {
            d.unreadable.push({
              path,
              why: `provider "${entry.name}" has a source that is not a string literal`,
            });
          } else {
            noteProvider(d, path, literal);
          }
        }
      }
    }
  }
}

function readJson(d: Declared, dirs: Map<string, DirUse>, file: TfFile): void {
  const { path, text } = file;
  let doc: Record<string, unknown> | undefined;
  try {
    doc = asObj(JSON.parse(text));
  } catch {
    d.unreadable.push({ path, why: "it is not valid JSON, so it cannot be read" });
    return;
  }
  if (!doc) {
    d.unreadable.push({ path, why: "it is not a JSON object, so it cannot be read" });
    return;
  }
  const dir = posix.dirname(path);
  const use = dirs.get(dir) ?? { declared: new Set<string>(), used: new Map<string, string>() };
  dirs.set(dir, use);
  // `data`, `resource`, `module` and `provider` are each a map, or a list of maps
  for (const group of asList(doc.data)) {
    for (const [type, named] of Object.entries(asObj(group) ?? {})) {
      if (type !== "external") {
        use.used.set(providerPrefix(type), path);
        continue;
      }
      for (const instances of asList(named)) {
        for (const [name, body] of Object.entries(asObj(instances) ?? {})) {
          noteExternal(d, path, name, JSON.stringify(body));
        }
      }
    }
  }
  for (const group of asList(doc.resource)) {
    for (const type of Object.keys(asObj(group) ?? {})) {
      if (type !== "terraform_data") use.used.set(providerPrefix(type), path);
    }
  }
  for (const group of asList(doc.provider)) {
    for (const name of Object.keys(asObj(group) ?? {})) use.used.set(name, path);
  }
  for (const group of asList(doc.module)) {
    for (const [name, calls] of Object.entries(asObj(group) ?? {})) {
      for (const call of asList(calls)) {
        const source = asObj(call)?.source;
        if (typeof source === "string") noteModule(d, path, source);
        else d.unreadable.push({ path, why: `module "${name}" has a source that is not a string` });
      }
    }
  }
  for (const terraform of asList(doc.terraform)) {
    for (const required of asList(asObj(terraform)?.required_providers)) {
      for (const [name, entry] of Object.entries(asObj(required) ?? {})) {
        use.declared.add(name);
        if (typeof entry === "string") {
          noteProvider(d, path, `hashicorp/${name}`);
          continue;
        }
        const source = asObj(entry)?.source;
        if (source === undefined) noteProvider(d, path, `hashicorp/${name}`);
        else if (typeof source === "string") noteProvider(d, path, source);
        else
          d.unreadable.push({ path, why: `provider "${name}" has a source that is not a string` });
      }
    }
  }
}

function declarationsOf(files: readonly TfFile[]): Declared {
  const d = emptyDeclared();
  const dirs = new Map<string, DirUse>();
  for (const file of files) {
    if (isJsonPath(file.path)) readJson(d, dirs, file);
    else readHcl(d, dirs, file);
  }
  // a provider a directory uses and does not declare is hashicorp's, by Terraform's own rule: a
  // tree cannot pull in a new one by leaving the declaration out
  for (const [dir, use] of dirs) {
    for (const [name, path] of use.used) {
      if (use.declared.has(name) || name === "terraform") continue;
      noteProvider(d, path || dir, `hashicorp/${name}`);
    }
  }
  return d;
}

/**
 * The reasons the head tree may not be planned with a credential, empty when it
 * may. `base` is the tree the pull request branched from, `head` the tree to plan.
 */
export function preflightProblems(base: readonly TfFile[], head: readonly TfFile[]): string[] {
  const before = declarationsOf(base);
  const after = declarationsOf(head);
  const problems: string[] = [];

  for (const u of after.unreadable) {
    problems.push(`${u.path}: ${u.why}; the preflight cannot vouch for it`);
  }
  for (const [key, entries] of after.externals) {
    const known = new Set((before.externals.get(key) ?? []).map((e) => e.body));
    for (const e of entries) {
      if (known.has(e.body)) continue;
      const existed = before.externals.has(key);
      problems.push(
        `${e.path}: ${e.address} was ${existed ? "changed" : "added"}; it runs a program at plan time`,
      );
    }
  }
  for (const [source, path] of after.providers) {
    if (!before.providers.has(source)) {
      problems.push(`${path}: new provider source ${source}; a plan downloads and starts it`);
    }
  }
  for (const [source, path] of after.modules) {
    if (!before.modules.has(source)) {
      problems.push(
        `${path}: new module source ${source}; an init downloads it and a plan runs it`,
      );
    }
  }
  return problems;
}
