/**
 * What a pull request may add before a credentialed job plans it.
 *
 * `terraform plan` runs the tree: `init` downloads and starts every provider the
 * tree names and every module it calls, and a plan evaluates `data "external"`, which
 * runs any program. With a cloud role in the environment that is the pull request's
 * author running code as the role. The plan job therefore sits behind an
 * `environment` with required reviewers AND this check, which refuses a diff that
 * adds one of the things a plan would execute that nobody has vetted:
 *
 *   1. a `data "external"` data source (added, or an existing one whose body changed),
 *      wherever Terraform allows one, including inside a `check` block,
 *   2. a provider SOURCE the base commit did not use (in configuration, or as a new
 *      address in `.terraform.lock.hcl`; a new version or hash of a provider the base
 *      lock already holds is not a new source),
 *   3. a module SOURCE the base commit did not use (a version bump of a source already
 *      in use is not a new source), and a local module path that leaves the tree or
 *      points into a directory the scanners skip,
 *   4. anything under `terraform.d/` (an implicit provider mirror) or `.terraform/`.
 *
 * It compares two sets of Terraform files and reads HCL as HCL: comments and heredoc
 * bodies are blanked before any header is looked for, block extents come from the
 * brace matcher, and JSON-syntax files are parsed as JSON.
 *
 * FAIL CLOSED. A head file it cannot read in full is a problem, not a pass: braces
 * that do not pair, text outside every block, a top-level block type it does not
 * recognise, JSON that does not parse or repeats a key (Terraform and this reader may
 * keep different copies), an unknown top-level JSON key, a provider or module source
 * that is not a string literal. A BASE file that cannot be read only makes the
 * baseline smaller, which can add problems and never remove one.
 *
 * Pure: text in, problems out. Reading the trees is the command's job.
 */

import { posix } from "node:path";
import { bracesBalance } from "#app/mcp/guardrails/terraformGates";
import {
  type HclBlock,
  isStringLiteral,
  maskNonCode,
  parseBlocks,
  skipNonCode,
  stripTrailingComment,
  topLevelEntries,
} from "#app/mcp/terraform/hcl";

export interface TfFile {
  /** path relative to the checkout, forward slashes. */
  path: string;
  text: string;
}

const LOCK_FILE = ".terraform.lock.hcl";

/** the files a plan reads configuration from, and the lock file that pins its providers. */
export const PREFLIGHT_SUFFIXES = [".tf", ".tofu", ".tf.json", ".tofu.json", LOCK_FILE] as const;

/** every top-level block type Terraform and OpenTofu configuration has; any other is refused. */
const KNOWN_BLOCKS = new Set([
  "terraform",
  "provider",
  "variable",
  "locals",
  "output",
  "module",
  "resource",
  "data",
  "moved",
  "import",
  "removed",
  "check",
  "ephemeral",
  "action",
  "list",
]);

/** the same set as a JSON document's top-level keys (`//` is the documented comment key). */
const KNOWN_JSON_KEYS = new Set([...KNOWN_BLOCKS, "//"]);

/** a regex alternative that matches every block keyword, so the parser lists ALL top-level blocks. */
const ANY_BLOCK = "[A-Za-z_][A-Za-z0-9_-]*";

/** directories a local module must not point into: tool output and vendored trees the scanners skip. */
const NOT_A_SOURCE_DIR = new Set([
  ".git",
  ".terraform",
  "terraform.d",
  ".terragrunt-cache",
  ".external_modules",
  "node_modules",
]);

interface Declared {
  /** `${dir}\0${address}` of each data "external" → the places and bodies it was declared with. */
  externals: Map<string, { path: string; address: string; body: string }[]>;
  /** provider sources, normalised, with a file that named each */
  providers: Map<string, string>;
  /** module sources (local paths excluded), with a file that named each */
  modules: Map<string, string>;
  /** local module paths that leave the tree or point into a skipped directory, tree-relative */
  oddLocalModules: Map<string, string>;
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

/**
 * A source written as a plain string. One with a backslash (an escape: `\n`, `\"`, `\u0041`) or a
 * template sequence (`${`, `%{`, and their escapes `${`, `%%{`) is not read as plain text: Terraform
 * decodes those before it uses the source, and this reader would classify the undecoded text. Refused,
 * not decoded: a source with any of them has no honest reason to.
 */
const plainText = (s: string): boolean => !/[\\]|\$\{|%\{/.test(s);

function literalOf(value: string): string | undefined {
  if (!isStringLiteral(value)) return undefined;
  const v = stripTrailingComment(value).trim();
  const text = v.slice(1, -1);
  return plainText(text) ? text : undefined;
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
  return {
    externals: new Map(),
    providers: new Map(),
    modules: new Map(),
    oddLocalModules: new Map(),
    unreadable: [],
  };
}

function noteExternal(d: Declared, path: string, name: string, body: string): void {
  const dir = posix.dirname(path);
  const key = `${dir}\0data.external.${name}`;
  const list = d.externals.get(key) ?? [];
  list.push({ path, address: `data "external" "${name}"`, body });
  d.externals.set(key, list);
}

function noteProvider(d: Declared, path: string, source: string): void {
  const norm = normaliseProviderSource(source);
  if (!d.providers.has(norm)) d.providers.set(norm, path);
}

function noteModule(d: Declared, path: string, source: string): void {
  if (!isLocalModuleSource(source)) {
    if (!d.modules.has(source)) d.modules.set(source, path);
    return;
  }
  const resolved = posix.normalize(posix.join(posix.dirname(path), source));
  const leaves = resolved === ".." || resolved.startsWith("../") || posix.isAbsolute(resolved);
  const skipped = resolved.split("/").some((seg) => NOT_A_SOURCE_DIR.has(seg));
  if ((leaves || skipped) && !d.oddLocalModules.has(resolved))
    d.oddLocalModules.set(resolved, path);
}

/**
 * The `key = value` fields of an object constructor written as `{ a = "x", b = "y" }`
 * (commas or newlines between them), keys bare or quoted. undefined when it is not an
 * object, an entry does not parse, or a key repeats: the caller treats that as unreadable.
 */
function objectFields(value: string): Map<string, string> | undefined {
  const v = value.trim();
  if (!v.startsWith("{") || !v.endsWith("}")) return undefined;
  const inner = v.slice(1, -1);
  const parts: string[] = [];
  let depth = 0;
  let last = 0;
  for (let i = 0; i < inner.length; i++) {
    const span = skipNonCode(inner, i);
    if (span) {
      i = span.end;
      continue;
    }
    const c = inner[i] as string;
    if (c === "{" || c === "[" || c === "(") depth++;
    else if (c === "}" || c === "]" || c === ")") depth--;
    else if ((c === "," || c === "\n") && depth === 0) {
      parts.push(inner.slice(last, i));
      last = i + 1;
    }
  }
  parts.push(inner.slice(last));
  const out = new Map<string, string>();
  for (const part of parts) {
    const t = part.trim();
    if (t === "") continue;
    const m = /^("(?:[^"\\]|\\.)*"|[A-Za-z_][\w-]*)\s*[=:]\s*([\s\S]+)$/.exec(t);
    if (!m) return undefined;
    const key = (m[1] as string).startsWith('"') ? (m[1] as string).slice(1, -1) : (m[1] as string);
    if (out.has(key)) return undefined;
    out.set(key, (m[2] as string).trim());
  }
  return out;
}

/** the raw text of a block's body: `block` was found in the masked text, whose offsets are the file's. */
const rawBody = (text: string, base: number, block: HclBlock): string =>
  text.slice(base + block.bodyStart + 1, base + block.end).replace(/\r\n/g, "\n");

/**
 * Every top-level block of `code` (comments already blanked), or the reason they cannot
 * all be read: text outside every block means a header this reader did not recognise,
 * and a block type Terraform does not have is not one it can vouch for.
 */
function listBlocks(
  code: string,
  allowed: ReadonlySet<string>,
  where: string,
): { blocks: HclBlock[]; problem?: undefined } | { blocks?: undefined; problem: string } {
  const blocks = parseBlocks(code, [ANY_BLOCK]);
  let cursor = 0;
  for (const block of blocks) {
    if (code.slice(cursor, block.start).trim() !== "") {
      return { problem: `there is text outside every block${where}, so it cannot be read` };
    }
    if (!allowed.has(block.keyword)) {
      return {
        problem: `the block type "${block.keyword}"${where} is not one the preflight recognises`,
      };
    }
    cursor = block.end + 1;
  }
  if (code.slice(cursor).trim() !== "") {
    return { problem: `there is text outside every block${where}, so it cannot be read` };
  }
  return { blocks };
}

/** the `source` of a block body: exactly one attribute, a string literal; undefined otherwise. */
function singleSource(body: string): string | undefined {
  const sources = topLevelEntries(body).filter((e) => e.name === "source");
  const only = sources[0];
  if (sources.length !== 1 || !only || only.kind !== "attr" || !only.value) return undefined;
  return literalOf(only.value);
}

function readHcl(d: Declared, dirs: Map<string, DirUse>, file: TfFile): void {
  const { path, text } = file;
  const unreadable = (why: string): void => {
    d.unreadable.push({ path, why });
  };
  if (!bracesBalance(text)) {
    unreadable("its braces do not pair, so it cannot be read");
    return;
  }
  const dir = posix.dirname(path);
  const use = dirs.get(dir) ?? { declared: new Set<string>(), used: new Map<string, string>() };
  dirs.set(dir, use);
  // comments and heredoc bodies blanked, offsets kept: headers are found in `code`, bodies read from `text`
  const code = maskNonCode(text);

  if (path.endsWith(LOCK_FILE)) {
    const listed = listBlocks(code, new Set(["provider"]), "");
    if (listed.problem !== undefined) {
      unreadable(listed.problem);
      return;
    }
    for (const block of listed.blocks) {
      const address = block.labels[0];
      if (address === undefined) {
        unreadable("a provider entry names no address");
        return;
      }
      noteProvider(d, path, address);
    }
    return;
  }

  const top = listBlocks(code, KNOWN_BLOCKS, "");
  if (top.problem !== undefined) {
    unreadable(top.problem);
    return;
  }

  const dataBlock = (block: HclBlock, base: number) => {
    const [type, name] = block.labels;
    if (type === undefined) return;
    if (type === "external") {
      // the RAW text: a program held in a heredoc is the very thing that must not change unseen.
      // \`data "external"\` is its own check; the provider it implies is not reported twice.
      if (name !== undefined) noteExternal(d, path, name, rawBody(text, base, block));
      return;
    }
    use.used.set(providerPrefix(type), path);
  };

  for (const block of top.blocks) {
    const [first] = block.labels;
    switch (block.keyword) {
      case "data":
        dataBlock(block, 0);
        break;
      case "resource":
      case "ephemeral":
      case "action":
      case "list":
        if (first !== undefined && first !== "terraform_data")
          use.used.set(providerPrefix(first), path);
        break;
      case "provider":
        if (first !== undefined) use.used.set(first, path);
        break;
      case "check": {
        // a check block may hold data sources of its own, `external` included
        const inner = listBlocks(
          block.body,
          new Set(["data", "assert"]),
          ` in check "${first ?? "?"}"`,
        );
        if (inner.problem !== undefined) {
          unreadable(inner.problem);
          return;
        }
        for (const nested of inner.blocks) {
          if (nested.keyword === "data") dataBlock(nested, block.bodyStart + 1);
        }
        break;
      }
      case "module": {
        const source = singleSource(block.body);
        if (source === undefined) {
          unreadable(`module "${first ?? "?"}" has no single source written as a string literal`);
          return;
        }
        noteModule(d, path, source);
        break;
      }
      case "terraform":
        for (const rp of parseBlocks(block.body, ["required_providers"])) {
          for (const entry of topLevelEntries(rp.body)) {
            if (entry.kind === "dynamic" || entry.value === null || !entry.complete) {
              unreadable("a required_providers entry cannot be read");
              return;
            }
            use.declared.add(entry.name);
            // legacy `aws = "~> 5.0"`: a version constraint, hashicorp's provider of that name
            if (entry.kind === "attr" && isStringLiteral(entry.value)) {
              noteProvider(d, path, `hashicorp/${entry.name}`);
              continue;
            }
            const fields = objectFields(entry.kind === "block" ? `{${entry.value}}` : entry.value);
            if (!fields) {
              unreadable(`provider "${entry.name}" is not declared in a form that can be read`);
              return;
            }
            const src = fields.get("source");
            if (src === undefined) {
              noteProvider(d, path, `hashicorp/${entry.name}`);
              continue;
            }
            const literal = literalOf(src);
            if (literal === undefined) {
              unreadable(`provider "${entry.name}" has a source that is not a string literal`);
              return;
            }
            noteProvider(d, path, literal);
          }
        }
        break;
      default:
        break;
    }
  }
}

/** does this JSON text repeat a key inside any one object? A reader that keeps the last copy and one that keeps the first would disagree. */
function hasDuplicateKeys(text: string): boolean {
  let i = 0;
  const ws = () => {
    while (i < text.length && /\s/.test(text[i] as string)) i++;
  };
  const str = (): string => {
    const start = i;
    i++;
    while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const value = (): boolean => {
    ws();
    const c = text[i];
    if (c === "{") {
      i++;
      const seen = new Set<string>();
      ws();
      if (text[i] === "}") {
        i++;
        return false;
      }
      for (;;) {
        ws();
        const key = str();
        if (seen.has(key)) return true;
        seen.add(key);
        ws();
        i++; // :
        if (value()) return true;
        ws();
        if (text[i] === ",") {
          i++;
          continue;
        }
        i++; // }
        return false;
      }
    }
    if (c === "[") {
      i++;
      ws();
      if (text[i] === "]") {
        i++;
        return false;
      }
      for (;;) {
        if (value()) return true;
        ws();
        if (text[i] === ",") {
          i++;
          continue;
        }
        i++; // ]
        return false;
      }
    }
    if (c === '"') {
      str();
      return false;
    }
    while (i < text.length && !/[\s,\]}]/.test(text[i] as string)) i++;
    return false;
  };
  return value();
}

function readJson(d: Declared, dirs: Map<string, DirUse>, file: TfFile): void {
  const { path, text } = file;
  const unreadable = (why: string): void => {
    d.unreadable.push({ path, why });
  };
  let doc: Record<string, unknown> | undefined;
  try {
    doc = asObj(JSON.parse(text));
  } catch {
    unreadable("it is not valid JSON, so it cannot be read");
    return;
  }
  if (!doc) {
    unreadable("it is not a JSON object, so it cannot be read");
    return;
  }
  if (hasDuplicateKeys(text)) {
    unreadable("it repeats a key, so which value Terraform reads is not certain");
    return;
  }
  const unknown = Object.keys(doc).find((k) => !KNOWN_JSON_KEYS.has(k));
  if (unknown !== undefined) {
    unreadable(`the top-level key "${unknown}" is not one the preflight recognises`);
    return;
  }
  const dir = posix.dirname(path);
  const use = dirs.get(dir) ?? { declared: new Set<string>(), used: new Map<string, string>() };
  dirs.set(dir, use);

  const dataGroups = (group: unknown) => {
    for (const types of asList(group)) {
      for (const [type, named] of Object.entries(asObj(types) ?? {})) {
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
  };
  dataGroups(doc.data);
  // a check block may hold data sources: { check: { name: { data: { external: { x: {…} } } } } }
  for (const group of asList(doc.check)) {
    for (const bodies of Object.values(asObj(group) ?? {})) {
      for (const body of asList(bodies)) dataGroups(asObj(body)?.data);
    }
  }
  for (const key of ["resource", "ephemeral", "action", "list"] as const) {
    for (const group of asList(doc[key])) {
      for (const type of Object.keys(asObj(group) ?? {})) {
        if (type !== "terraform_data") use.used.set(providerPrefix(type), path);
      }
    }
  }
  for (const group of asList(doc.provider)) {
    for (const name of Object.keys(asObj(group) ?? {})) use.used.set(name, path);
  }
  for (const group of asList(doc.module)) {
    for (const [name, calls] of Object.entries(asObj(group) ?? {})) {
      for (const call of asList(calls)) {
        const source = asObj(call)?.source;
        if (typeof source === "string" && plainText(source)) noteModule(d, path, source);
        else unreadable(`module "${name}" has a source that is not a plain string`);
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
        const fields = asObj(entry);
        if (!fields) {
          unreadable(`provider "${name}" is not declared in a form that can be read`);
          continue;
        }
        const source = fields.source;
        if (source === undefined) noteProvider(d, path, `hashicorp/${name}`);
        else if (typeof source === "string" && plainText(source)) noteProvider(d, path, source);
        else unreadable(`provider "${name}" has a source that is not a plain string`);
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
  for (const [resolved, path] of after.oddLocalModules) {
    if (!before.oddLocalModules.has(resolved)) {
      problems.push(
        `${path}: a local module path (${resolved}) that leaves the tree or points into a directory the scanners skip; what it holds is not read`,
      );
    }
  }
  return problems;
}

/** directories `terraform init` (or terragrunt) owns: tool output when untracked, refused when committed or changed. */
export const TOOL_OWNED_DIRS: ReadonlySet<string> = new Set([".terraform", ".terragrunt-cache"]);

/**
 * Paths a diff may not touch, whatever they hold: `terraform.d/` is an implicit provider
 * mirror (a provider found there is installed without the registry), and `.terraform/` is
 * the working directory `init` trusts. `changed` is every path the change adds, modifies or
 * deletes; `tracked` is every path committed at the head, so a `.terraform/` that was
 * already committed is refused too. Paths are relative to the checkout, forward slashes.
 * (A change to `.terraform.lock.hcl` is judged by what it names, in {@link preflightProblems}.)
 */
export function pathProblems(changed: readonly string[], tracked: readonly string[]): string[] {
  const problems: string[] = [];
  const dirsOf = (p: string) => p.split("/").slice(0, -1);
  const inDir = (p: string, dir: string) => dirsOf(p).includes(dir);
  const inToolDir = (p: string) => dirsOf(p).some((d) => TOOL_OWNED_DIRS.has(d));
  for (const p of changed) {
    if (inDir(p, "terraform.d") || inToolDir(p)) {
      problems.push(
        `${p}: the change touches a directory Terraform trusts (terraform.d, .terraform or .terragrunt-cache)`,
      );
    }
  }
  for (const p of tracked) {
    if (inToolDir(p) && !changed.includes(p)) {
      problems.push(
        `${p}: a tool-owned directory (.terraform or .terragrunt-cache) is committed; init would trust what it holds`,
      );
    }
  }
  return problems;
}
