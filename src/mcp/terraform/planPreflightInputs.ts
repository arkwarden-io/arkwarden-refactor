// SPDX-License-Identifier: AGPL-3.0-only

/**
 * What a plan reads or runs without a new block: file-reading functions (in
 * configuration and in the templates it loads) and provider settings that name a
 * program or a credentials file. Part of [[planPreflight]].
 *
 * A call or setting the base already holds passes, unless the change can alter
 * what it reads or runs: what feeds it (variables, locals, module arguments, the
 * blocks it names and the repetition of its own block, followed through) or the
 * files it runs. Pure: files come
 * through the given readers.
 */

import { posix } from "node:path";
import { objectFields, plainText } from "#app/mcp/terraform/hclPlainText";
import type { TfFile } from "#app/mcp/terraform/planPreflight";
import { maskNonCode, parseBlocks, topLevelEntries } from "#app/scan/index";

/** what a change touches, anywhere in the repository. */
export interface Changes {
  /** configuration and variable files */
  config: readonly string[];
  /** every other file: scripts, templates, data */
  other: readonly string[];
}

export interface TreeReader {
  /** where the planned directory sits in the repository ("" at the top). */
  prefix: string;
  /** a file's text by path relative to the planned directory, undefined when there is none. */
  readHead: (path: string) => string | undefined;
  readBase: (path: string) => string | undefined;
}

/** a heredoc's delimiter is an HCL identifier, which may hold any Unicode letter. */
const HEREDOC_OPEN = /<<-?([\p{ID_Start}_][\p{ID_Continue}-]*)\r?\n/uy;
/** what Go's `bytes.TrimSpace` takes off the line that closes a heredoc, the newline that ends it aside. */
const SPACES = "[\\t\\v-\\r \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]*";

interface Lexed {
  /** the source with its comments blanked */
  text: string;
  /** `text` with the plain text of strings and heredocs blanked too: what is left is expressions,
   *  those inside `${ }` and `%{ }` included */
  code: string;
  /** is the character at this offset plain text of a string or a heredoc? */
  literal: Uint8Array;
  /** does every heredoc end at the first line that looks like its end to a simpler reader? */
  plainHeredocs: boolean;
}

/** Views of HCL (or of a template) with every offset kept. */
function lex(source: string, template = false): Lexed {
  const text = source.split("");
  const code = source.split("");
  const isLiteral = new Uint8Array(source.length);
  let plainHeredocs = true;
  const blank = (view: string[], from: number, to: number) => {
    for (let i = from; i < to && i < view.length; i++) if (view[i] !== "\n") view[i] = " ";
  };
  const comment = (from: number, to: number) => {
    blank(text, from, to);
    blank(code, from, to);
  };
  /** literal text from `i` to `end` (the closing quote, or the line `close` matches); returns where it stopped. */
  const literal = (i: number, end: number, quoted: boolean, close?: RegExp): number => {
    while (i < end) {
      const c = source[i];
      if (quoted && c === '"') return i;
      if (close && source[i - 1] === "\n") {
        close.lastIndex = i;
        if (close.test(source)) return i;
      }
      let skip = 1;
      if (quoted && c === "\\") skip = 2;
      else if (source.startsWith("$${", i) || source.startsWith("%%{", i)) skip = 3;
      else if (source.startsWith("${", i) || source.startsWith("%{", i)) {
        i = expression(i + 2, true) + 1;
        continue;
      }
      blank(code, i, i + skip);
      isLiteral.fill(1, i, i + skip);
      i += skip;
    }
    return i;
  };
  const expression = (i: number, inBraces: boolean): number => {
    let depth = 0;
    while (i < source.length) {
      const c = source[i];
      if (c === "#" || source.startsWith("//", i)) {
        const nl = source.indexOf("\n", i);
        const to = nl === -1 ? source.length : nl;
        comment(i, to);
        i = to;
        continue;
      }
      if (source.startsWith("/*", i)) {
        const close = source.indexOf("*/", i + 2);
        const to = close === -1 ? source.length : close + 2;
        comment(i, to);
        i = to;
        continue;
      }
      if (c === '"') {
        i = literal(i + 1, source.length, true) + 1;
        continue;
      }
      HEREDOC_OPEN.lastIndex = i;
      const heredoc = c === "<" ? HEREDOC_OPEN.exec(source) : null;
      if (heredoc) {
        const start = i + heredoc[0].length;
        // the line is looked for in the text alone: one inside a `${ }` is part of the expression
        const close = new RegExp(`${SPACES}${heredoc[1]}${SPACES}(?:\\n|$)`, "y");
        const end = literal(start, source.length, false, close);
        const simple = new RegExp(`\\n[ \\t]*${heredoc[1]}[ \\t\\r]*(?:\\n|$)`, "g");
        simple.lastIndex = start - 1;
        if (simple.exec(source)?.index !== end - 1) plainHeredocs = false;
        const nl = source.indexOf("\n", end);
        i = nl === -1 ? source.length : nl;
        continue;
      }
      if (c === "{") depth++;
      else if (c === "}") {
        if (depth === 0 && inBraces) return i;
        depth--;
      }
      i++;
    }
    return i;
  };
  if (template) literal(0, source.length, false);
  else expression(0, false);
  return { text: text.join(""), code: code.join(""), literal: isLiteral, plainHeredocs };
}

/**
 * Do this module and the block reader of `@arkwarden/scan` agree on where each heredoc of `source`
 * ends? That reader takes the first line that holds only the delimiter, and Terraform does not
 * when the line is inside a `${ }` or is padded with a space other than a blank or a tab. What
 * follows would then be read as text by one and as configuration by the other.
 */
export const heredocsArePlain = (source: string): boolean => lex(source).plainHeredocs;

/** where the expression starting at `from` ends: the first `,`, newline or unmatched closer at depth 0. */
function expressionEnd(code: string, from: number, stopAtNewline: boolean): number {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    const c = code[i] as string;
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) {
      if (depth === 0) return i;
      depth--;
    } else if (depth === 0 && (c === "," || (stopAtNewline && c === "\n"))) return i;
  }
  return code.length;
}

/** `s` without comments and with each run of white space as one blank, except inside a string or a heredoc. */
function squash(s: string): string {
  const { text, literal } = lex(s.replace(/\r\n/g, "\n"));
  let out = "";
  let gap = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (!literal[i] && /\s/.test(c)) gap = true;
    else {
      out += gap && out !== "" ? ` ${c}` : c;
      gap = false;
    }
  }
  return out;
}

/** a name the enclosing block binds: `each`, `count`, `self` or a `dynamic` iterator. */
const BOUND = /(?<![\w.-])(?:(?:each|count|self)\.|[A-Za-z_][\w-]*\.(?:key|value)(?![\w-]))/;

/**
 * An expression together with what its block binds into it, so that the same text
 * repeated over other values is another expression, in the base and in the head.
 */
function withBindings(expr: string, block: string): string {
  const own = lex(expr).code;
  if (!BOUND.test(own)) return expr;
  const { text, code } = lex(block);
  // `self` can be any attribute of the block
  if (/(?<![\w.-])self\./.test(own)) return `${expr}\n${text}`;
  const repeats = [...code.matchAll(/(?<![\w.-])(?:for_each|count)\s*=(?!=)/g)].map((m) => {
    const from = m.index + m[0].length;
    return `${m[0]}${text.slice(from, expressionEnd(code, from, true))}`;
  });
  return [expr, ...repeats].join("\n");
}

interface Call {
  name: string;
  args: string[];
  sig: string;
  /** where the call starts in the text it was found in. */
  at: number;
}

/** where a call sits: the expression holding it, with what its block binds. */
interface Site {
  path: string;
  stmt: string;
}

const FILE_CALL =
  /(?<![\w.-])(file|filebase64|filebase64sha256|filebase64sha512|fileexists|filemd5|filesha1|filesha256|filesha512|fileset|templatefile|templatestring)\s*\(/g;

function callsIn(source: string, template = false): Call[] {
  const { text, code } = lex(source, template);
  return [...code.matchAll(FILE_CALL)].map((m) => {
    const name = m[1] as string;
    const args: string[] = [];
    let i = m.index + m[0].length;
    while (i < code.length) {
      const end = expressionEnd(code, i, false);
      args.push(text.slice(i, end).trim());
      if (code[end] !== ",") break;
      i = end + 1;
    }
    // the variables a template is given are not part of what is read
    const read = args.slice(0, name === "fileset" ? 2 : 1);
    return { name, args, sig: `${name}(${squash(read.join(", "))})`, at: m.index };
  });
}

/** every string in a JSON document, keys included: Terraform reads each as a template. */
export function jsonStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const item of v) jsonStrings(item, out);
  else if (typeof v === "object" && v !== null) {
    for (const [k, item] of Object.entries(v)) {
      out.push(k);
      jsonStrings(item, out);
    }
  }
  return out;
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined; // refused as unreadable by the caller
  }
};

/** does an expression take its value from somewhere else in the configuration? */
const REFERENCE =
  /(?<![\w.-])(?:var|local|module|data|each|count|self)\.|(?<![\w.-])[a-z][a-z0-9]*_\w+\.[A-Za-z_]/;

function hasReference(body: string, json: boolean): boolean {
  if (!json) return REFERENCE.test(lex(body).code);
  return jsonStrings(parseJson(body)).some((s) => REFERENCE.test(lex(s, true).code));
}

/** `"x"`, `"${path.module}/x"` or `"${path.root}/x"`: the base and the rest; undefined when not a literal. */
function literalPath(arg: string): { module: boolean; rest: string } | undefined {
  const bare = /^path\.(module|root)$/.exec(arg);
  if (bare) return { module: bare[1] === "module", rest: "." };
  const m = /^"(?:\$\{\s*path\.(module|root)\s*\}(?:\/|(?=")))?([^"\\]*)"$/.exec(arg);
  if (!m || /\$\{|%\{/.test(m[2] as string)) return undefined;
  return { module: m[1] === "module", rest: (m[2] as string) || "." };
}

/**
 * A literal that stays inside the repository. Only `path.module` is a known directory,
 * so any other base may not climb at all. `configured` is every directory that holds
 * configuration, by path from the top of the repository.
 */
function staysInside(
  call: Call,
  dir: string,
  { prefix, configured }: { prefix: string; configured: readonly string[] },
): boolean {
  const path = literalPath(call.args[0] ?? "");
  if (!path) return false;
  const rests = [path.rest];
  if (call.name === "fileset") {
    const pattern = literalPath(call.args[1] ?? "");
    if (!pattern) return false;
    rests.push(pattern.rest);
  }
  if (rests.some((r) => /^[/~]/.test(r) || /(?:^|\/)\.(?:git|terraform)(?:\/|$)/.test(r)))
    return false;
  if (call.name === "data archive_file") {
    // a directory is read whole: one that holds configuration, or the top of the repository, can
    // also hold what `init` and the checkout keep in `.terraform` and `.git`
    const holds = candidates(path, dir).some((p) => {
      const whole = moduleDir(prefix || ".", p);
      return whole === "." || configured.some((c) => `${c}/`.startsWith(`${whole}/`));
    });
    if (holds) return false;
  }
  if (!path.module) return rests.every((r) => !r.split("/").includes(".."));
  const joined = posix.join(prefix, dir, ...rests);
  return joined !== ".." && !joined.startsWith("../");
}

/** the files a literal path can name: beside the module, or for the other bases in any directory above it. */
function candidates(path: { module: boolean; rest: string }, dir: string): string[] {
  if (path.module) return [posix.join(dir, path.rest)];
  const out: string[] = [];
  for (let d = dir; ; d = posix.dirname(d)) {
    out.push(posix.join(d, path.rest));
    if (d === "." || d === "") return out;
  }
}

/** provider settings that can name a program, or a file that names one. */
const PROGRAM_SETTINGS =
  "profile|shared_config_files|shared_credentials_files|shared_credentials_file|assume_role_with_web_identity|exec|config_paths|config_path|postrender";
const SETTING = new RegExp(
  `(?<![\\w.-])(?:dynamic\\s+"(${PROGRAM_SETTINGS})"\\s*(?=\\{)|"?(${PROGRAM_SETTINGS})(?![\\w-])"?\\s*(?:(?=\\{)|=(?!=)|:))`,
  "g",
);

/**
 * A provider argument that takes the `exec` and `config_path` settings as an object instead of a
 * block. {@link SETTING} finds them by name inside a literal object. Any other value (a local, a
 * variable, a function call) can hold them unseen, so the argument itself is then the setting.
 */
const OBJECT_SETTING = "kubernetes";

interface Setting {
  /** the body of the block holding it */
  block: string;
  /** `provider "aws"` or `resource "helm_release"` */
  owner: string;
  name: string;
  value: string;
}

function hclSettings(source: string): Setting[] {
  const out: Setting[] = [];
  for (const block of parseBlocks(maskNonCode(source), ["provider", "resource", "data", "check"])) {
    const [first] = block.labels;
    const body = source.slice(block.bodyStart + 1, block.end);
    if (block.keyword === "check") {
      out.push(...hclSettings(body));
      continue;
    }
    const provider = block.keyword === "provider";
    if (!provider && !first?.startsWith("helm_")) continue;
    const { text, code } = lex(body);
    if (provider) {
      const object = topLevelEntries(text).find((e) => e.name === OBJECT_SETTING);
      if (object?.kind === "attr" && !objectFields(object.value ?? "")) {
        out.push({
          block: body,
          owner: `provider "${first ?? "?"}"`,
          name: OBJECT_SETTING,
          value: object.value ?? "",
        });
      }
    }
    for (const m of text.matchAll(SETTING)) {
      const name = (m[1] ?? m[2]) as string;
      if (!provider && name !== "postrender") continue;
      let from = m.index + m[0].length;
      while (code[from] === " " || code[from] === "\t") from++;
      const end =
        code[from] === "{" ? expressionEnd(code, from + 1, false) : expressionEnd(code, from, true);
      let close = end;
      // a block's own body may hold newlines and commas: run to its closing brace
      while (code[from] === "{" && code[close] === ",") {
        close = expressionEnd(code, close + 1, false);
      }
      out.push({
        block: body,
        owner: `${block.keyword} "${first ?? "?"}"`,
        name,
        value: text.slice(from, code[from] === "{" ? close + 1 : end).trim(),
      });
    }
  }
  return out;
}

function jsonSettings(doc: unknown): Setting[] {
  const out: Setting[] = [];
  const names = new Set(PROGRAM_SETTINGS.split("|"));
  const walk = (v: unknown, owner: string, only?: string): void => {
    if (typeof v !== "object" || v === null) return;
    for (const [k, item] of Object.entries(v)) {
      const unreadObject =
        only === undefined &&
        k === OBJECT_SETTING &&
        groups(item).some(
          (o) => typeof o !== "object" || o === null || !Object.keys(o).every(plainText),
        );
      if (unreadObject || (names.has(k) && (only === undefined || k === only))) {
        out.push({ block: JSON.stringify(item), owner, name: k, value: JSON.stringify(item) });
      } else walk(item, owner, only);
    }
  };
  const root = (doc ?? {}) as Record<string, unknown>;
  for (const group of groups(root.provider)) {
    for (const [name, configs] of Object.entries(group ?? {})) walk(configs, `provider "${name}"`);
  }
  for (const [key, value] of [["resource", root.resource], ...jsonData(root)] as const) {
    for (const group of groups(value)) {
      for (const [type, body] of Object.entries(group ?? {})) {
        if (type.startsWith("helm_")) walk(body, `${key} "${type}"`, "postrender");
      }
    }
  }
  return out;
}

const groups = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);

/** every `data` value of a JSON document: the top-level one, and those of its check blocks. */
function jsonData(root: Record<string, unknown>): ["data", unknown][] {
  const checks = groups(root.check)
    .flatMap((named) => Object.values(named ?? {}))
    .flatMap(groups) as ({ data?: unknown } | null | undefined)[];
  return [["data", root.data], ...checks.map((c) => ["data", c?.data] as ["data", unknown])];
}

const BLOCKS = [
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
];

function blocksOf(source: string) {
  return parseBlocks(maskNonCode(source), BLOCKS).map((b) => ({
    keyword: b.keyword,
    labels: b.labels,
    start: b.bodyStart + 1,
    end: b.end,
    body: source.slice(b.bodyStart + 1, b.end),
  }));
}

/** the attribute or nested block holding offset `at`, else the whole top-level block. */
function siteAt(source: string, blocks: ReturnType<typeof blocksOf>, at: number) {
  const block = blocks.find((b) => at >= b.start && at < b.end);
  if (!block) return { stmt: source, block: source };
  let cursor = 0;
  for (const entry of topLevelEntries(block.body)) {
    const value = entry.value ?? "";
    const from = value === "" ? -1 : block.body.indexOf(value, cursor);
    if (from === -1) continue;
    cursor = from + value.length;
    if (at >= block.start + from && at < block.start + cursor) {
      return { stmt: value, block: block.body };
    }
  }
  return { stmt: block.body, block: block.body };
}

const attribute = (body: string, name: string) =>
  topLevelEntries(body).find((e) => e.name === name)?.value ?? undefined;

/** data sources that read the files these arguments name, as `file()` does. */
const FILE_DATA: Readonly<Record<string, readonly string[]>> = {
  local_file: ["filename"],
  local_sensitive_file: ["filename"],
  // the archive it writes can then be read from inside the repository
  archive_file: ["source_file", "source_dir"],
};

interface Found {
  calls: (Call & Site)[];
  settings: (Setting & { path: string })[];
}

function found(files: readonly TfFile[]): Found {
  const out: Found = { calls: [], settings: [] };
  const dataRead = (path: string, name: string, value: string, block: string) => {
    const sig = `data ${name}(${squash(value)})`;
    out.calls.push({
      name: `data ${name}`,
      args: [value],
      sig,
      at: 0,
      path,
      stmt: withBindings(value, block),
    });
  };
  for (const { path, text } of files) {
    if (/\.(tf|tofu)$/.test(path)) {
      const blocks = blocksOf(text);
      for (const c of callsIn(text)) {
        const site = siteAt(text, blocks, c.at);
        out.calls.push({ ...c, path, stmt: withBindings(site.stmt, site.block) });
      }
      const nested = blocks.flatMap((b) => (b.keyword === "check" ? blocksOf(b.body) : [b]));
      for (const { keyword, labels, body } of nested) {
        const type = labels[0] ?? "";
        if (keyword !== "data" || !Object.hasOwn(FILE_DATA, type)) continue;
        for (const name of FILE_DATA[type] ?? []) {
          const value = attribute(body, name);
          if (value !== undefined) dataRead(path, type, value, body);
        }
      }
      for (const s of hclSettings(text)) {
        out.settings.push({ ...s, path, value: withBindings(s.value, s.block) });
      }
    } else if (/\.(tf|tofu)\.json$/.test(path)) {
      const doc = parseJson(text);
      for (const value of jsonStrings(doc)) {
        for (const c of callsIn(value, true)) {
          out.calls.push({ ...c, path, stmt: value });
        }
      }
      const list = (v: unknown) => groups(v) as (Record<string, unknown> | undefined)[];
      for (const group of jsonData((doc ?? {}) as Record<string, unknown>).flatMap(([, v]) =>
        list(v),
      )) {
        for (const [type, names] of Object.entries(FILE_DATA)) {
          for (const body of list(group?.[type]).flatMap((n) =>
            Object.values(n ?? {}).flatMap(list),
          )) {
            for (const name of names) {
              if (body?.[name] === undefined) continue;
              dataRead(path, type, JSON.stringify(body[name]), JSON.stringify(body));
            }
          }
        }
      }
      for (const s of jsonSettings(doc)) out.settings.push({ ...s, path });
    }
  }
  return out;
}

interface Definition {
  dir: string;
  text: string;
}

interface Definitions {
  /** by `<dir>\0<address>` */
  byName: Map<string, Definition[]>;
  /** module arguments that set a variable of a local child module, by `<child dir>\0var.<name>` */
  passed: Map<string, Definition[]>;
}

const dirOf = (path: string) => posix.dirname(path);

const localSource = (body: string): string | undefined =>
  /^"(\.\.?(?:\/[^"$]*)?)"$/.exec(attribute(body, "source") ?? "")?.[1];

/** the directory a local module `source` names, from the planned one: `./app/` and `./app` are one. */
export const moduleDir = (dir: string, source: string): string =>
  posix.join(dir, source).replace(/\/+$/, "") || ".";

function definitions(files: readonly TfFile[]): Definitions {
  const out: Definitions = { byName: new Map(), passed: new Map() };
  const add = (map: Map<string, Definition[]>, key: string, d: Definition) =>
    map.set(key, [...(map.get(key) ?? []), d]);
  for (const { path, text } of files) {
    if (!/\.(tf|tofu)$/.test(path)) continue;
    const dir = dirOf(path);
    for (const { keyword, labels, body } of blocksOf(text)) {
      const [a, b] = labels;
      const name = (address: string, value = body) =>
        add(out.byName, `${dir}\0${address}`, { dir, text: value });
      if (keyword === "locals") {
        for (const e of topLevelEntries(body)) name(`local.${e.name}`, e.value ?? "");
      } else if (keyword === "variable") name(`var.${a}`);
      else if (keyword === "data") name(`data.${a}.${b}`);
      else if (keyword === "resource" || keyword === "ephemeral") name(`${a}.${b}`);
      else if (keyword === "module") {
        name(`module.${a}`);
        const source = localSource(body);
        if (source === undefined) continue;
        const child = moduleDir(dir, source);
        for (const e of topLevelEntries(body)) {
          // with the block's repetition: `each.value` over other values is another value
          add(out.passed, `${child}\0var.${e.name}`, {
            dir,
            text: withBindings(e.value ?? "", body),
          });
        }
      }
    }
  }
  return out;
}

const REFERENCES =
  /(?<![\w.-])(?:(var|local|module)\.([A-Za-z_][\w-]*)|data\.([\w-]+)\.([\w-]+)|([a-z][a-z0-9]*_\w+)\.([A-Za-z_][\w-]*))/g;

const NOT_ASCII = /[^\0-\x7f]/;

interface Closure {
  /** every definition the expression is fed by, as comparable text */
  items: string[];
  /** the expression and those definitions, for the files they name */
  texts: Definition[];
  variables: Set<string>;
  /** local module directories outside the planned one: a file there that is not configuration is not compared here */
  outside: string[];
}

function closureOf(defs: Definitions, files: readonly TfFile[], start: Definition): Closure {
  const out: Closure = { items: [], texts: [], variables: new Set(), outside: [] };
  const seen = new Set<string>();
  const queue = [start];
  for (let next = queue.pop(); next; next = queue.pop()) {
    const { dir, text } = next;
    out.texts.push(next);
    const code = lex(text).code;
    for (const m of code.matchAll(REFERENCES)) {
      const address = m[1] ? `${m[1]}.${m[2]}` : m[3] ? `data.${m[3]}.${m[4]}` : `${m[5]}.${m[6]}`;
      const key = `${dir}\0${address}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (m[1] === "var") out.variables.add(m[2] as string);
      for (const d of [...(defs.byName.get(key) ?? []), ...(defs.passed.get(key) ?? [])]) {
        out.items.push(`${key}=${squash(d.text)}`);
        queue.push(d);
        if (m[1] !== "module") continue;
        const source = localSource(d.text);
        if (source === undefined) continue;
        const child = moduleDir(d.dir, source);
        if (child === ".." || child.startsWith("../")) out.outside.push(child);
        for (const f of files) {
          if (child === "." || f.path.startsWith(`${child}/`)) {
            out.items.push(`${f.path}=${squash(f.text)}`);
          }
        }
      }
    }
  }
  out.items.sort();
  return out;
}

/** settings whose value is a path to a file */
const PATH_SETTINGS = /^(?:shared_|config_path)/;

/** functions whose value is what a file holds; the others give a name, a hash or an answer. */
const READS_CONTENT = /^(?:file|filebase64|templatefile|templatestring)$/;

export interface Feeds {
  /** can the change alter the value of this expression without editing it? `self` is the file
   *  call being judged, whose own content is not part of its path. */
  altered: (path: string, stmt: string, self?: string) => boolean;
  /** does it name a file in the tree, or build a path that cannot be resolved? */
  namesFile: (path: string, stmt: string, pathSetting?: boolean) => boolean;
}

export function feedsOf(
  base: readonly TfFile[],
  head: readonly TfFile[],
  changes: Changes,
  tree: TreeReader,
): Feeds {
  const before = definitions(base);
  const after = definitions(head);
  /** repository paths, as paths from the planned directory */
  const local = (p: string) => posix.relative(tree.prefix || ".", p);
  const assigned = (text: string | undefined, path: string, name: string): string => {
    if (text === undefined) return "";
    if (path.endsWith(".json")) {
      return JSON.stringify((parseJson(text) as Record<string, unknown> | undefined)?.[name]) ?? "";
    }
    return squash(attribute(text, name) ?? "");
  };
  const json = (path: string) => path.endsWith(".json");
  /** is `target` changed? git lists a submodule that moved as one path, not the files in it. */
  const touches = (changed: string, target: string) =>
    changed === target || changed.startsWith(`${target}/`) || target.startsWith(`${changed}/`);
  /** can a changed file be one whose content `d` reads? */
  const readsChanged = (d: Definition, self: string | undefined, others: string[]): boolean =>
    others.length > 0 &&
    callsIn(d.text).some((call) => {
      if (call.sig === self || !READS_CONTENT.test(call.name)) return false;
      const literal = literalPath(call.args[0] ?? "");
      if (!literal) return true;
      return candidates(literal, d.dir).some((p) => others.some((o) => touches(o, p)));
    });

  return {
    altered(path, stmt, self) {
      // a JSON document is not followed
      if (json(path)) {
        const bound = jsonStrings(parseJson(stmt)).some((s) => BOUND.test(lex(s, true).code));
        return changes.config.length > 0 && (bound || hasReference(stmt, true));
      }
      const start = { dir: dirOf(path), text: stmt };
      const was = closureOf(before, base, start);
      const now = closureOf(after, head, start);
      if (was.items.join("\0") !== now.items.join("\0")) return true;
      // a name with a letter outside ASCII is valid in HCL and is not followed here
      if (changes.config.length > 0 && now.texts.some((t) => NOT_ASCII.test(lex(t.text).code))) {
        return true;
      }
      if (now.items.length === 0 && !hasReference(stmt, false)) return false;
      const others = changes.other.map(local);
      const changed = [...changes.config.map(local), ...others];
      if (changed.some((p) => /\.(tf|tofu)\.json$/.test(p))) return true;
      if (now.outside.some((dir) => changed.some((p) => touches(p, dir)))) return true;
      if (now.texts.some((d) => readsChanged(d, self, others))) return true;
      return changed
        .filter((p) => /\.tfvars(\.json)?$/.test(p))
        .some((p) =>
          [...now.variables].some(
            (v) => assigned(tree.readBase(p), p, v) !== assigned(tree.readHead(p), p, v),
          ),
        );
    },
    namesFile(path, stmt, pathSetting = false) {
      const start = { dir: dirOf(path), text: stmt };
      const texts = json(path)
        ? jsonStrings(parseJson(stmt)).map((s) => ({ dir: start.dir, text: JSON.stringify(s) }))
        : closureOf(after, head, start).texts;
      return texts.some(({ dir, text }) => {
        const strings = [...text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1] as string);
        const words = strings.flatMap((v) =>
          v.replace(/\$\{\s*path\.(?:module|root)\s*\}\//g, "").split(/\s+/),
        );
        if (pathSetting && words.some((w) => w.includes("${") && w.includes("/"))) return true;
        // `path.module` used any other way builds a path this does not resolve
        if (/path\.(?:module|root|cwd)/.test(text.replace(/"\$\{\s*path\.\w+\s*\}\//g, '"'))) {
          return true;
        }
        return words.some(
          (w) =>
            w !== "" &&
            candidates({ module: false, rest: w }, dir).some((p) => tree.readHead(p) !== undefined),
        );
      });
    },
  };
}

/** a JSON value is compared as it is: `#` and white space are text there. */
const comparable = (path: string, text: string) => (path.endsWith(".json") ? text : squash(text));
const callKey = (c: Call & Site) => `${dirOf(c.path)}\0${c.sig}\0${comparable(c.path, c.stmt)}`;
const settingKey = (s: Setting & { path: string }) =>
  `${dirOf(s.path)}\0${s.owner}\0${s.name}\0${comparable(s.path, s.value)}`;

export function inputProblems(
  base: readonly TfFile[],
  head: readonly TfFile[],
  changes: Changes,
  tree: TreeReader,
  feeds: Feeds,
): string[] {
  const before = found(base);
  const after = found(head);
  const problems: string[] = [];
  const anyChange = changes.config.length + changes.other.length > 0;
  const { prefix } = tree;
  const within = {
    prefix,
    configured: [...new Set([".", ...head.map((f) => dirOf(f.path))])].map((d) =>
      moduleDir(prefix || ".", d),
    ),
  };

  const knownCalls = new Set(before.calls.map(callKey));
  const knownSignatures = new Set(before.calls.map((c) => `${dirOf(c.path)}\0${c.sig}`));
  for (const call of after.calls) {
    const dir = dirOf(call.path);
    if (call.name === "templatestring") {
      if (!knownSignatures.has(`${dir}\0${call.sig}`) || anyChange) {
        problems.push(
          `${call.path}: templatestring can read any file from a value, and the change adds it or can change that value`,
        );
      }
      continue;
    }
    /** the base's own expression, fed what the base fed it */
    const unchanged = () =>
      knownCalls.has(callKey(call)) && !feeds.altered(call.path, call.stmt, call.sig);
    if (!staysInside(call, dir, within) && !unchanged()) {
      problems.push(
        `${call.path}: a new or changed ${call.name} call, or a change to what feeds it, and its path is not a literal inside the repository; a plan can read the job's credentials with it`,
      );
      continue;
    }
    if (call.name !== "templatefile") continue;

    /** every template the call loads, those loaded from inside a template included */
    const seen = new Set<string>();
    const load = (loader: Call, from: string): void => {
      const path = literalPath(loader.args[0] ?? "");
      const templates = path
        ? candidates(path, dir).flatMap((p) => {
            const text = tree.readHead(p);
            return text === undefined ? [] : [{ p, text }];
          })
        : [];
      if (templates.length === 0 && changes.other.length > 0) {
        problems.push(
          `${from}: the template a templatefile call loads cannot be resolved, and the change edits files it could be`,
        );
      }
      for (const { p, text } of templates) {
        if (seen.has(p)) continue;
        seen.add(p);
        for (const inner of callsIn(text, true)) {
          if (inner.name === "templatefile") load(inner, p);
          if (inner.name !== "templatestring" && staysInside(inner, dir, within)) continue;
          // only as the base had it: the same template, loaded by the same expression
          if (tree.readBase(p) === text && unchanged()) continue;
          problems.push(
            `${p}: a template ${call.path} loads calls ${inner.name} with a path that is not a literal inside the repository`,
          );
        }
      }
    };
    load(call, call.path);
  }

  const knownSettings = new Set(before.settings.map(settingKey));
  const filesInTree = after.settings.some((s) => s.name.startsWith("shared_"));
  for (const s of after.settings) {
    const what = `${s.path}: ${s.owner}`;
    if (!knownSettings.has(settingKey(s))) {
      problems.push(
        `${what} adds or changes ${s.name}; it can name a program or a credentials file that a plan runs or reads`,
      );
      continue;
    }
    // a profile alone names nothing in the tree
    if (s.name === "profile" && !filesInTree) continue;
    if (
      feeds.altered(s.path, s.value) ||
      (changes.other.length > 0 && feeds.namesFile(s.path, s.value, PATH_SETTINGS.test(s.name)))
    ) {
      problems.push(
        `${what} has ${s.name}, and the change edits what it can run or read without editing the setting`,
      );
    }
  }
  return problems;
}
