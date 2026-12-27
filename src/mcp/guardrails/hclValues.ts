/**
 * Reads HCL as tokens and reports the string values it spells, so a secret split over templates,
 * `join()` / `format()` / `concat()` or a heredoc is seen as one value. Only literals are folded,
 * through a short list of pure functions; any other function is a hole. So is a reference, except
 * that `readHclDirectory` can follow `local.x` and `var.x` (its default, or its value in a
 * `.tfvars` file) within one directory, with attributes, literal indexes and splats of either, and
 * `readHclModules` carries them through the arguments and outputs of local `module` calls.
 *
 * Written here rather than on `@cdktf/hcl2json`: that parser is asynchronous, keeps expressions as
 * source text, gives no line numbers and rejects a file it cannot parse whole. This reader is
 * synchronous and lenient, and the line-by-line pattern scan runs beside it whatever it makes of
 * the text. It works in time linear in the input, with caps on nesting and on folded text.
 */

import { posix } from "node:path";

/** the secret shapes, matched on a diff line and on every folded value */
export const SECRET_VALUE_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["aws-access-key-id", /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b/],
  ["pem-private-key", /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/],
  ["gcp-api-key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["github-token", /\bgh[pousr]_[0-9A-Za-z]{36,}\b/],
  ["slack-token", /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/],
  ["private-key-pem-block", /-----BEGIN PRIVATE KEY-----/],
];

/** the attributes that hold the value of a secret or a parameter, write-only form included */
export const VALUE_ATTRIBUTE = /^value(?:_wo)?$/;

interface HclValue {
  /** the literal text, split where an unknown (a variable, another function) sits */
  runs: string[];
  /** the whole value is known: no hole and no `%{...}` directive */
  whole: boolean;
  /** not a plain quoted literal: built by a template, a function or a heredoc */
  folded: boolean;
  /** the attribute or object key it is assigned to */
  key: string | null;
  /** the `variable` block it sits in */
  variable: string | null;
  /** part of that variable's `default`, however deep in a list or an object */
  inDefault?: boolean;
  /**
   * For what sits in a `value` or `value_wo` attribute, the names that say what it is, innermost
   * first: the `name` beside it, or `secret` for a Key Vault secret and an SSM `SecureString`.
   */
  labels?: string[];
  line: number;
  endLine: number;
}

interface HclRead {
  values: HclValue[];
  /** the line where nesting or folded text passed the cap and reading stopped, else null */
  gaveUpAt: number | null;
}

const MAX_DEPTH = 64;
const MAX_VALUE = 1 << 20;
/** how many locals or variables may be followed one inside another */
const MAX_CHAIN = 32;
/** the same, through a module and the modules it calls */
const MAX_TREE_CHAIN = 4 * MAX_CHAIN;
/** what each followed value costs beside its text, so that a list of many cannot fill memory */
const NODE_COST = 64;
/** how many ways one value may be spelled by names that are defined more than once */
const MAX_CANDIDATES = 64;
/** what reading one token of a module costs the budget, each time it is read again */
const TOKEN_COST = 8;

class TooComplex extends Error {
  readonly line: number;

  constructor(line: number) {
    super("HCL too complex to read");
    this.line = line;
  }
}

// --- tokens -----------------------------------------------------------

/**
 * One step of a path: a name or index, or a splat. `[*]` (`each: null`) takes every later step on
 * each item; `.*` takes on each item only the `.name` and `.0` steps written after it, and what
 * follows applies to the list they make.
 */
type Step = string | { each: string[] | null };

type Part = { lit: string } | { code: Token[]; directive: boolean };

type Pos = { line: number; endLine: number };
type StrToken = Pos & { t: "str"; parts: Part[]; heredoc: boolean };
type Token = StrToken | (Pos & { t: "id" | "num" | "p"; v: string });

const IDENT = /[\p{L}_][\p{L}\p{N}_-]*/uy;
const NUMBER = /\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const PUNCT = /\.\.\.|==|!=|<=|>=|&&|\|\||=>|::|[{}[\]()=:,.?+\-*/%!<>]/y;
const HEREDOC_OPEN = /<<(-?)[ \t]*"?([A-Za-z_][\w-]*)"?[ \t]*\r?\n/y;
const ESCAPE = /\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|(.))/y;
const SIMPLE_ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t" };

class Lexer {
  private pos = 0;
  private readonly src: string;
  private line: number;
  private readonly json: boolean;

  constructor(src: string, line: number, json: boolean) {
    this.src = src;
    this.line = line;
    this.json = json;
  }

  private match(re: RegExp): RegExpExecArray | null {
    re.lastIndex = this.pos;
    const m = re.exec(this.src);
    if (m) this.pos = re.lastIndex;
    return m;
  }

  private advance(to: number): void {
    // not `indexOf`, which would read to the next newline however far off, on every call
    for (let i = this.pos; i < to; i++) if (this.src[i] === "\n") this.line++;
    this.pos = to;
  }

  /** tokens to the end of the text, or (inside a template) to the `}` that closes it */
  tokens(depth: number, inTemplate: boolean): Token[] {
    if (depth > MAX_DEPTH) throw new TooComplex(this.line);
    const out: Token[] = [];
    let braces = 0;
    const src = this.src;
    while (this.pos < src.length) {
      const c = src[this.pos] as string;
      const line = this.line;
      if (c === " " || c === "\t" || c === "\r" || c === "\n") {
        this.advance(this.pos + 1);
      } else if (c === "#" || (c === "/" && src[this.pos + 1] === "/")) {
        const eol = src.indexOf("\n", this.pos);
        this.pos = eol === -1 ? src.length : eol;
      } else if (c === "/" && src[this.pos + 1] === "*") {
        const end = src.indexOf("*/", this.pos + 2);
        this.advance(end === -1 ? src.length : end + 2);
      } else if (c === '"') {
        const parts = this.json ? this.jsonString(depth) : this.quoted(depth);
        out.push({ t: "str", parts, heredoc: false, line, endLine: this.line });
      } else if (c === "<" && src[this.pos + 1] === "<") {
        const parts = this.heredoc(depth);
        if (parts) out.push({ t: "str", parts, heredoc: true, line, endLine: this.line });
        else this.pos += 2;
      } else if (inTemplate && c === "}" && braces === 0) {
        this.pos++;
        return out;
      } else if (inTemplate && c === "~") {
        this.pos++;
      } else {
        const id = this.match(IDENT);
        const num = id ? null : this.match(NUMBER);
        const punct = id || num ? null : this.match(PUNCT);
        if (punct?.[0] === "{") braces++;
        else if (punct?.[0] === "}") braces--;
        const v = (id ?? num ?? punct)?.[0];
        if (v === undefined) this.pos++;
        else out.push({ t: id ? "id" : num ? "num" : "p", v, line, endLine: line });
      }
    }
    return out;
  }

  /** a JSON string is decoded first, then read as a template, as Terraform reads `.tf.json` */
  private jsonString(depth: number): Part[] {
    let end = this.pos + 1;
    while (end < this.src.length && this.src[end] !== '"' && this.src[end] !== "\n") {
      end += this.src[end] === "\\" ? 2 : 1;
    }
    const raw = this.src.slice(this.pos, end + 1);
    this.pos = Math.min(end + 1, this.src.length);
    let text: string;
    try {
      text = String(JSON.parse(raw));
    } catch {
      text = raw.slice(1, -1);
    }
    return new Lexer(text, this.line, false).template(depth + 1, false, false);
  }

  private quoted(depth: number): Part[] {
    this.pos++;
    return this.template(depth + 1, true, true);
  }

  private heredoc(depth: number): Part[] | null {
    const open = this.match(HEREDOC_OPEN);
    if (!open) return null;
    this.line++;
    const [, flush, tag] = open;
    const start = this.pos;
    let bodyEnd = this.src.length;
    let next = this.src.length;
    for (let at = start; at < this.src.length; ) {
      let eol = this.src.indexOf("\n", at);
      if (eol === -1) eol = this.src.length;
      if (this.src.slice(at, eol).trim() === tag) {
        bodyEnd = at;
        next = eol;
        break;
      }
      at = eol + 1;
    }
    let body = this.src.slice(start, bodyEnd);
    if (flush) body = body.replace(/^[ \t]+/gm, "");
    const parts = new Lexer(body, this.line, false).template(depth + 1, false, false);
    this.advance(next);
    return parts;
  }

  /** literal text, `${...}` and `%{...}`, to the closing quote or the end of the text */
  private template(depth: number, quoted: boolean, escapes: boolean): Part[] {
    if (depth > MAX_DEPTH) throw new TooComplex(this.line);
    const parts: Part[] = [];
    const src = this.src;
    let lit = "";
    let strip = false;
    const add = (text: string) => {
      const kept = strip ? text.trimStart() : text;
      if (kept) strip = false;
      lit += kept;
    };
    while (this.pos < src.length) {
      const c = src[this.pos] as string;
      if (quoted && c === '"') {
        this.pos++;
        break;
      }
      // a quoted string ends with its line
      if (quoted && c === "\n") break;
      if (escapes && c === "\\") {
        const m = this.match(ESCAPE);
        if (!m) {
          this.pos++;
          continue;
        }
        const hex = m[1] ?? m[2];
        const code = hex ? Number.parseInt(hex, 16) : null;
        if (code === null) add(SIMPLE_ESCAPES[m[3] as string] ?? (m[3] as string));
        else if (code <= 0x10ffff) add(String.fromCodePoint(code));
      } else if ((c === "$" || c === "%") && src[this.pos + 1] === c && src[this.pos + 2] === "{") {
        add(`${c}{`);
        this.pos += 3;
      } else if ((c === "$" || c === "%") && src[this.pos + 1] === "{") {
        this.pos += 2;
        if (src[this.pos] === "~") lit = lit.trimEnd();
        if (lit) parts.push({ lit });
        lit = "";
        parts.push({ code: this.tokens(depth + 1, true), directive: c === "%" });
        strip = src[this.pos - 2] === "~";
      } else {
        add(c);
        this.advance(this.pos + 1);
      }
    }
    if (lit || parts.length === 0) parts.push({ lit });
    return parts;
  }
}

// --- expressions ------------------------------------------------------

type Span = { line: number; endLine: number };
type Str = Span & {
  k: "str";
  runs: string[];
  directive: boolean;
  folded: boolean;
  number: boolean;
};
type Val =
  | Str
  | (Span & { k: "list"; items: Val[] })
  | (Span & { k: "either"; items: Val[] })
  // the candidates of a name with several definitions; unlike `either`, each is put together
  | (Span & { k: "any"; items: Val[] })
  // an object: its members are reported where they are written, and only selecting reads it
  | (Span & { k: "map"; entries: ReadonlyMap<string, Val> })
  | (Span & { k: "unknown" });

const BINARY = new Set(["==", "!=", "<", ">", "<=", ">=", "&&", "||", "+", "-", "*", "/", "%"]);
/** functions that answer with their argument, or a trim of it */
const SAME: Record<string, (s: string) => string> = {
  sensitive: (s) => s,
  nonsensitive: (s) => s,
  tostring: (s) => s,
  chomp: (s) => s.replace(/[\r\n]+$/, ""),
  trimspace: (s) => s.trim(),
  lower: (s) => s.toLowerCase(),
  upper: (s) => s.toUpperCase(),
  base64decode: (s) => Buffer.from(s, "base64").toString("utf8"),
};

const folds = (name: string) =>
  Object.hasOwn(SAME, name) || ["concat", "flatten", "join", "format"].includes(name);

/** names whose value comes from another module: a passed `var.x`, a `module.x.y` output */
interface Outside {
  has(name: string): boolean;
  get(name: string, span: Span): Val;
}

class Reader {
  /** shared between the readers of one module tree, with how many names are being followed */
  pool: { left: number; chain: number };
  outside: Outside | null = null;
  /** reading a `.tf.json` file */
  json = false;
  readonly limit: number;
  readonly values: HclValue[];
  /** every definition of each `local.x` and `var.x`, filled as blocks and JSON are read */
  readonly definitions = new Map<string, Token[][]>();
  /** follow references to `definitions`, else they are holes */
  follow = false;
  private readonly resolved = new Map<string, { value: Val; size: number }>();
  private readonly resolving = new Set<string>();
  private readonly sizes = new WeakMap<Val, number>();
  /** arguments written `x...` whose value is known only once a candidate is chosen */
  private readonly spread = new WeakSet<Val>();
  /** what a path selects from each set of candidates, so that one name keeps one choice */
  private readonly picked = new WeakMap<Val[], Map<string, Val>>();
  private readonly pathIds = new WeakMap<Step[], string[]>();
  /** every name a reference asked for */
  readonly asked = new Set<string>();

  constructor(values: HclValue[], length: number) {
    this.values = values;
    this.limit = 8 * MAX_VALUE + 4 * length;
    this.pool = { left: this.limit, chain: 0 };
  }

  get budget(): number {
    return this.pool.left;
  }

  set budget(left: number) {
    this.pool.left = left;
  }

  private size(v: Val): number {
    let size = this.sizes.get(v);
    if (size !== undefined) return size;
    size = NODE_COST;
    if (v.k === "str") for (const run of v.runs) size += run.length + 1;
    // an object is never walked, so it costs no more than a value that is not known
    else if (v.k !== "unknown" && v.k !== "map") {
      for (const item of v.items) size += this.size(item);
    }
    this.sizes.set(v, size);
    return size;
  }

  /**
   * The value of `local.x` or `var.x`, read once, or what `path` selects in it; each use is
   * charged to the budget for what it takes.
   */
  resolve(name: string, span: Span, path: Step[] = []): Val {
    const unknown: Val = { k: "unknown", line: span.line, endLine: span.endLine };
    this.asked.add(name);
    const outside = this.follow && this.outside?.has(name) ? this.outside : null;
    const candidates = this.follow ? this.definitions.get(name) : undefined;
    if (!candidates && !outside) return unknown;
    if (this.resolving.has(name)) {
      // Terraform rejects a cycle, unless another definition of one of its names breaks it: a value
      // read with the cycle cut would then be kept without what it really spells
      if ([...this.resolving].some((n) => (this.definitions.get(n)?.length ?? 0) > 1)) {
        throw new TooComplex(span.line);
      }
      return unknown;
    }
    let known = this.resolved.get(name);
    if (!known) {
      if (this.resolving.size >= MAX_CHAIN || this.pool.chain >= MAX_TREE_CHAIN) {
        throw new TooComplex(span.line);
      }
      this.pool.chain++;
      this.resolving.add(name);
      const emitted = this.values.length;
      let value: Val;
      try {
        // every candidate, so that no other definition can mask the one Terraform takes
        value = outside
          ? outside.get(name, span)
          : this.any(
              (candidates ?? []).map((tokens) => this.parse(tokens, null, 1) ?? unknown),
              span,
            );
      } finally {
        // what the definition spells is reported where it is written, not once more here
        this.values.length = emitted;
        this.resolving.delete(name);
        this.pool.chain--;
      }
      known = { value, size: this.size(value) };
      this.resolved.set(name, known);
    }
    const selected = path.length ? this.pick(known.value, path, span) : known.value;
    const size = path.length ? this.size(selected) : known.size;
    this.budget -= size;
    if (this.budget < 0) throw new TooComplex(span.line);
    const value = { ...selected, line: span.line, endLine: span.endLine };
    this.sizes.set(value, size);
    return value;
  }

  /** what `path` selects in a value that is not a plain reference, charged like a use of a name */
  select(from: Val, path: Step[], span: Span): Val {
    const selected = this.pick(from, path, span);
    const size = this.size(selected);
    this.budget -= size;
    if (this.budget < 0) throw new TooComplex(span.line);
    const value = { ...selected, ...span };
    this.sizes.set(value, size);
    return value;
  }

  /** the member or item `path` leads to, in each candidate where a name has several */
  private pick(from: Val, path: Step[], span: Span, at = 0): Val {
    let v = from;
    for (let i = at; i < path.length; i++) {
      const key = path[i] as Step;
      if (v.k === "any") return this.pickEach(v.items, path, i, span);
      if (typeof key !== "string") {
        const { line, endLine } = span;
        if (v.k === "unknown") return { k: "unknown", line, endLine };
        // a value that is no list counts as a list of one
        const items = v.k === "list" ? v.items : [v];
        const rest = key.each ?? path.slice(i + 1);
        this.budget -= items.length * (1 + rest.length) * NODE_COST;
        if (this.budget < 0) throw new TooComplex(line);
        const taken = items.map((item) => this.pick(item, rest, span));
        v = { k: "list", items: taken, line, endLine };
        if (key.each === null) return v;
        continue;
      }
      let next: Val | undefined;
      if (v.k === "map") next = v.entries.get(key);
      else if (v.k === "list" && /^\d+$/.test(key)) next = v.items[Number(key)];
      if (!next) return { k: "unknown", line: span.line, endLine: span.endLine };
      v = next;
    }
    return v;
  }

  /** `path` from `at` on, written once however many items it is taken on */
  private pathId(path: Step[], at: number): string {
    let ids = this.pathIds.get(path);
    if (!ids) {
      ids = [];
      this.pathIds.set(path, ids);
    }
    ids[at] ??= JSON.stringify(path.slice(at));
    return ids[at] as string;
  }

  private pickEach(items: Val[], path: Step[], at: number, span: Span): Val {
    let known = this.picked.get(items);
    if (!known) {
      known = new Map();
      this.picked.set(items, known);
    }
    const id = this.pathId(path, at);
    let value = known.get(id);
    if (!value) {
      this.budget -= items.length * (path.length - at) * NODE_COST;
      if (this.budget < 0) throw new TooComplex(span.line);
      const all = items.map((item) => this.pick(item, path, span, at));
      const found = all.filter((v) => v.k !== "unknown");
      // one candidate without the member is enough to leave a hole beside the others
      const hole = all.find((v) => v.k === "unknown");
      value = this.any(hole ? [...found, hole] : found, span);
      known.set(id, value);
    }
    return value;
  }

  /** how many instances a splat of `module.<call>` lists; null when that is not a literal */
  instances(call: string, span: Span): number | null {
    if (this.definitions.has(`argument.${call}.for_each`)) return null;
    if (!this.definitions.has(`argument.${call}.count`)) return 1;
    const count = this.resolve(`argument.${call}.count`, span);
    const n = count.k === "str" ? Number(count.runs.join("?")) : Number.NaN;
    return Number.isInteger(n) && n >= 0 && n <= MAX_CANDIDATES ? n : null;
  }

  define(name: string, tokens: Token[]): void {
    const known = this.definitions.get(name);
    if (known) known.push(tokens);
    else this.definitions.set(name, [tokens]);
  }

  /** one of `vals`, the same text counted once */
  any(vals: Val[], span: Span): Val {
    const texts = new Set<string>();
    const items = vals
      .flatMap((v) => (v.k === "any" ? v.items : [v]))
      .filter((v) => {
        if (v.k !== "str") return true;
        const text = JSON.stringify([v.directive, v.runs]);
        if (texts.has(text)) return false;
        texts.add(text);
        return true;
      });
    // no candidate at all is a hole, not nothing: an empty set would take the text around it away
    if (items.length === 0) return { k: "unknown", line: span.line, endLine: span.endLine };
    if (items.length === 1) return items[0] as Val;
    if (items.length > MAX_CANDIDATES) throw new TooComplex(span.line);
    return { k: "any", items, line: span.line, endLine: span.endLine };
  }

  /**
   * Each way of taking one candidate for every name in `vals` that has several; a name used twice
   * takes the same one in both places.
   */
  private choices(vals: Val[], span: Span): Val[][] {
    let picks = [new Map<Val[], Val>()];
    for (const v of vals) {
      if (v.k !== "any" || picks[0]?.has(v.items)) continue;
      if (picks.length * v.items.length > MAX_CANDIDATES) throw new TooComplex(span.line);
      picks = picks.flatMap((pick) => v.items.map((item) => new Map(pick).set(v.items, item)));
      this.budget -= picks.length * vals.length * NODE_COST;
      if (this.budget < 0) throw new TooComplex(span.line);
    }
    return picks.map((pick) => vals.map((v) => (v.k === "any" ? (pick.get(v.items) ?? v) : v)));
  }

  /** report what a value being put together holds that is not text, and so is left a hole */
  private emitHoles(vals: Val[], variable: string | null): void {
    for (const v of vals) {
      if (v.k === "any") this.emitHoles(v.items, variable);
      else if (v.k !== "str") this.emit(v, null, variable);
    }
  }

  private str(runs: string[], span: Span, directive: boolean, folded: boolean): Str {
    let size = 0;
    for (const run of runs) size += run.length + 1;
    this.budget -= folded ? size : 0;
    if ((folded && size > MAX_VALUE) || this.budget < 0) throw new TooComplex(span.line);
    const { line, endLine } = span;
    return { k: "str", runs, line, endLine, directive, folded, number: false };
  }

  /** report a value that nothing folds any further */
  emit(v: Val, key: string | null, variable: string | null, from = v.line, depth = 0): void {
    if (depth > MAX_DEPTH) throw new TooComplex(v.line);
    if (v.k === "str") {
      const { runs, directive, folded, number, endLine } = v;
      if (number) return;
      const whole = runs.length === 1 && !directive;
      this.values.push({ runs, whole, folded, key, variable, line: from, endLine });
    } else if (v.k === "either" || v.k === "any") {
      for (const item of v.items) this.emit(item, key, variable, from, depth + 1);
    } else if (v.k === "list") {
      for (const item of v.items) this.emit(item, null, variable, item.line, depth + 1);
    }
  }

  parse(tokens: Token[], variable: string | null, depth: number): Val | null {
    return new Parser(this, tokens).all(variable, depth);
  }

  /** `v...` as a function's arguments */
  spreadArgs(v: Val): Val[] {
    if (v.k === "list") return v.items;
    if (v.k !== "any") return [v];
    const marked = { ...v };
    this.spread.add(marked);
    return [marked];
  }

  /** the value of a quoted string or heredoc */
  template(token: StrToken, variable: string | null, depth: number): Val {
    const pieces: Val[] = [];
    const span = { line: token.line, endLine: token.endLine };
    let directive = false;
    let folded = token.heredoc;
    for (const part of token.parts) {
      if ("lit" in part) {
        const lit = [part.lit];
        pieces.push({
          k: "str",
          runs: lit,
          directive: false,
          folded: false,
          number: false,
          ...span,
        });
        continue;
      }
      folded = true;
      if (part.directive) {
        // the directive is dropped and the text around it joined: any branch may be the value
        directive = true;
        this.parse(part.code, variable, depth + 1);
        continue;
      }
      const v = this.parse(part.code, variable, depth + 1);
      pieces.push(v ?? { k: "unknown", ...span });
    }
    // `"${x}"` alone is `x` itself, not text: in JSON it is the only way to write a reference
    const [only] = pieces;
    if (only && token.parts.length === 1 && !token.heredoc) {
      const whole = (v: Val) => v.k === "list" || v.k === "map";
      if (whole(only) || only.k === "either" || (only.k === "any" && only.items.some(whole))) {
        return only;
      }
    }
    this.emitHoles(pieces, variable);
    const spelled = this.choices(pieces, span).map((chosen) => {
      const runs = [""];
      let marked = directive;
      for (const v of chosen) {
        if (v.k !== "str") {
          runs.push("");
          continue;
        }
        marked ||= v.directive;
        runs[runs.length - 1] += v.runs[0] ?? "";
        for (let i = 1; i < v.runs.length; i++) runs.push(v.runs[i] as string);
      }
      return this.str(runs, token, marked, folded);
    });
    return this.any(spelled, span);
  }

  /** `name(args)`: folded when the function is one of the few above, else unknown */
  call(name: string, args: Val[], span: Span, variable: string | null): Val {
    if (args.some((a) => a.k === "any") && folds(name)) {
      const calls = this.choices(args, span);
      return this.any(
        calls.map((chosen) => {
          const passed = chosen.flatMap((v, i) =>
            v.k === "list" && this.spread.has(args[i] as Val) ? v.items : [v],
          );
          return this.call(name, passed, span, variable);
        }),
        span,
      );
    }
    // these answer with one of their arguments, so a literal fallback is a value of the attribute
    if (name === "coalesce" || name === "try") return { k: "either", items: args, ...span };
    const unknown = (): Val => {
      for (const a of args) this.emit(a, null, variable);
      return { k: "unknown", line: span.line, endLine: span.endLine };
    };
    const [first] = args;
    const same = Object.hasOwn(SAME, name) ? SAME[name] : undefined;
    if (same) {
      // a conditional or a fallback inside stays one of its values, each under the same key
      if (args.length === 1 && first?.k === "either") {
        const items = first.items.map((item) => this.call(name, [item], span, variable));
        return { k: "either", items, ...span };
      }
      if (args.length !== 1 || first?.k !== "str") return unknown();
      return this.str(first.runs.map(same), span, first.directive, true);
    }
    if (name === "concat" || name === "flatten") {
      const items: Val[] = [];
      // `concat` takes the items of its lists, `flatten` those of the lists within them too
      const add = (v: Val, depth: number) => {
        if (v.k !== "list" || depth === 0) items.push(v);
        else for (const item of v.items) add(item, depth - 1);
      };
      for (const a of args) add(a, name === "concat" ? 1 : Number.POSITIVE_INFINITY);
      this.budget -= items.length;
      if (this.budget < 0) throw new TooComplex(span.line);
      const list = (of: Val[]): Val => ({ k: "list", items: of, ...span });
      if (name === "concat") return list(items);
      // an item with several definitions may be a list in some, to be flattened as well
      return this.any(
        this.choices(items, span).map((chosen) =>
          chosen.some((v) => v.k === "list")
            ? this.call(name, [list(chosen)], span, variable)
            : list(chosen),
        ),
        span,
      );
    }
    if (name === "join") {
      const [sep, ...lists] = args;
      if (sep?.k !== "str" || sep.runs.length !== 1 || lists.some((l) => l.k !== "list")) {
        return unknown();
      }
      const items = lists.flatMap((l) => (l.k === "list" ? l.items : []));
      return this.concatenate(items, sep.runs[0] as string, span, variable);
    }
    if (name === "format") {
      if (first?.k !== "str" || first.runs.length !== 1) return unknown();
      const pieces = (first.runs[0] as string).split(/(%%|%[svdq]|%)/);
      if (pieces.includes("%")) return unknown();
      let next = 1;
      const items = pieces.map((piece, i): Val => {
        if (i % 2 === 0) return this.str([piece], span, false, false);
        if (piece === "%%") return this.str(["%"], span, false, false);
        const arg = args[next++];
        return arg ?? { k: "unknown", line: span.line, endLine: span.endLine };
      });
      return this.concatenate(items, "", span, variable);
    }
    return unknown();
  }

  private concatenate(items: Val[], sep: string, span: Span, variable: string | null): Val {
    this.emitHoles(items, variable);
    const spelled = this.choices(items, span).map((chosen) => {
      const runs: string[] = [];
      let current: string[] = [];
      let size = 0;
      let directive = false;
      const push = (text: string) => {
        size += text.length;
        if (size > MAX_VALUE) throw new TooComplex(span.line);
        current.push(text);
      };
      const hole = () => {
        runs.push(current.join(""));
        current = [];
      };
      for (const [i, item] of chosen.entries()) {
        if (i > 0 && sep) push(sep);
        if (item.k === "str") {
          directive ||= item.directive;
          for (const [j, run] of item.runs.entries()) {
            if (j > 0) hole();
            push(run);
          }
        } else hole();
      }
      hole();
      return this.str(runs, span, directive, true);
    });
    return this.any(spelled, span);
  }
}

class Parser {
  private i = 0;
  private variable: string | null = null;
  /** the top-level block being read, whose attributes define names */
  private defining: { type: string; label: string; depth: number } | null = null;

  private readonly reader: Reader;
  private readonly tokens: Token[];

  constructor(reader: Reader, tokens: Token[]) {
    this.reader = reader;
    this.tokens = tokens;
  }

  /** the top-level assignments of a `.tfvars` file, each a value for a variable */
  variables(): void {
    this.defining = { type: "tfvars", label: "", depth: 0 };
    this.all(null, 0);
  }

  /** every statement; answers the value of the first one when it is a bare expression */
  all(variable: string | null, depth: number): Val | null {
    this.variable = variable;
    let first: Val | null = null;
    if (depth > 0) {
      first = this.expression(depth);
    }
    while (this.i < this.tokens.length) this.sequence(null, depth);
    return first;
  }

  private punct(offset = 0): string | null {
    const t = this.tokens[this.i + offset];
    return t?.t === "p" ? t.v : null;
  }

  private take(v: string): boolean {
    if (this.punct() !== v) return false;
    this.i++;
    return true;
  }

  private endLine(from: number): number {
    return this.tokens[this.i - 1]?.endLine ?? from;
  }

  /** attributes, blocks, object members and loose expressions, up to `close` */
  /** the object keys leading here, kept for `.tf.json`, where they stand for HCL's blocks */
  private readonly keys: string[] = [];

  /** the resource type whose body the keys of a `.tf.json` file has reached */
  private jsonResource(): string | undefined {
    return this.keys.length === 3 && this.keys[0] === "resource" ? this.keys[1] : undefined;
  }

  private sequence(
    close: string | null,
    depth: number,
    members?: Map<string, Val>,
    resource?: string,
  ): void {
    if (depth > MAX_DEPTH) throw new TooComplex(this.tokens[this.i]?.line ?? 0);
    // what the sibling attributes say a `value` is
    const said = new Map<string, string>();
    const valueRanges: [number, number][] = [];
    while (this.i < this.tokens.length) {
      if (close && this.take(close)) break;
      const start = this.i;
      const token = this.tokens[this.i] as Token;
      const next = this.punct(1);
      if ((token.t === "id" || token.t === "str") && (next === "=" || next === ":")) {
        let key: string | null = null;
        if (token.t !== "str") key = token.v;
        else {
          const name = this.reader.template(token, this.variable, depth);
          if (name.k === "str" && name.runs.length === 1) key = name.runs[0] ?? null;
        }
        this.i += 2;
        const from = this.i;
        // an object's members are reported while it is read, so count from before that
        const mark = this.reader.values.length;
        const outer = this.variable;
        if (this.reader.json && key !== null) {
          this.keys.push(key);
          if (this.keys.length === 2 && this.keys[0] === "variable") this.variable = key;
        }
        const value = this.expression(depth + 1);
        this.define(key, depth, from);
        if (key !== null) members?.set(key, value);
        this.reader.emit(value, key, this.variable, token.line);
        if (key === "default" && this.variable !== null) {
          for (let i = mark; i < this.reader.values.length; i++) {
            (this.reader.values[i] as HclValue).inDefault = true;
          }
        }
        if (key !== null && VALUE_ATTRIBUTE.test(key))
          valueRanges.push([mark, this.reader.values.length]);
        if ((key === "name" || key === "type") && value.k === "str" && value.runs.length === 1) {
          said.set(key, value.runs[0] as string);
        }
        if (this.reader.json && key !== null) {
          this.keys.pop();
          this.variable = outer;
        }
      } else if (token.t === "id" && this.block(token.v, depth)) {
        continue;
      } else {
        this.reader.emit(this.expression(depth + 1), null, this.variable);
      }
      if (this.i === start) this.i++;
    }
    resource ??= this.reader.json ? this.jsonResource() : undefined;
    const secret =
      resource === "azurerm_key_vault_secret" ||
      (resource === "aws_ssm_parameter" && said.get("type") === "SecureString");
    const label = secret ? "secret" : said.get("name");
    if (label === undefined) return;
    for (const [from, to] of valueRanges) {
      for (let i = from; i < to; i++) {
        const inner = this.reader.values[i] as HclValue;
        inner.labels = [...(inner.labels ?? []), label];
      }
    }
  }

  private define(key: string | null, depth: number, from: number): void {
    // all are collected before any is followed
    if (this.reader.follow || key === null || this.defining?.depth !== depth) return;
    let name: string | null = null;
    if (this.defining.type === "locals") name = `local.${key}`;
    else if (this.defining.type === "tfvars") name = `var.${key}`;
    else if (this.defining.type === "module") name = `argument.${this.defining.label}.${key}`;
    else if (this.defining.type === "output") {
      if (key === "value") name = `output.${this.defining.label}`;
    } else if (key === "default" && this.variable !== null) name = `var.${this.variable}`;
    if (name) this.reader.define(name, this.tokens.slice(from, this.i));
  }

  private block(type: string, depth: number): boolean {
    let j = 1;
    // a block has two labels at most; looking further on every identifier would be quadratic
    while (
      j <= 3 &&
      (this.tokens[this.i + j]?.t === "str" || this.tokens[this.i + j]?.t === "id")
    ) {
      j++;
    }
    if (this.punct(j) !== "{") return false;
    const label = this.tokens[this.i + 1];
    const outer = this.variable;
    // Terraform takes the label quoted or not
    if (type === "variable" && label?.t === "id") this.variable = label.v;
    else if (type === "variable" && label?.t === "str") {
      const name = this.reader.template(label, outer, depth);
      if (name.k === "str") this.variable = name.runs.join("");
    }
    this.i += j + 1;
    const enclosing = this.defining;
    if (depth === 0 && ["locals", "variable", "module", "output"].includes(type)) {
      let name = label?.t === "id" ? label.v : "";
      if (label?.t === "str") name = label.parts.map((p) => ("lit" in p ? p.lit : "")).join("");
      this.defining = { type, label: name, depth: depth + 1 };
    }
    let resource: string | undefined;
    if (type === "resource" && label?.t === "id") resource = label.v;
    else if (type === "resource" && label?.t === "str") {
      resource = label.parts.map((p) => ("lit" in p ? p.lit : "")).join("");
    }
    this.sequence("}", depth + 1, undefined, resource);
    this.defining = enclosing;
    this.variable = outer;
    return true;
  }

  private expression(depth: number): Val {
    if (depth > MAX_DEPTH) throw new TooComplex(this.tokens[this.i]?.line ?? 0);
    const value = this.binary(depth);
    if (!this.take("?")) return value;
    this.reader.emit(value, null, this.variable);
    const yes = this.expression(depth + 1);
    this.take(":");
    const no = this.expression(depth + 1);
    return { k: "either", items: [yes, no], line: value.line, endLine: no.endLine };
  }

  private binary(depth: number): Val {
    let value = this.unary(depth);
    while (BINARY.has(this.punct() ?? "")) {
      this.i++;
      this.reader.emit(value, null, this.variable);
      const right = this.unary(depth);
      this.reader.emit(right, null, this.variable);
      value = { k: "unknown", line: value.line, endLine: right.endLine };
    }
    return value;
  }

  private unary(depth: number): Val {
    if (depth > MAX_DEPTH) throw new TooComplex(this.tokens[this.i]?.line ?? 0);
    const line = this.tokens[this.i]?.line ?? 0;
    if (this.take("!") || this.take("-")) {
      this.reader.emit(this.unary(depth + 1), null, this.variable);
      return { k: "unknown", line, endLine: this.endLine(line) };
    }
    let value = this.primary(depth);
    for (;;) {
      const known = this.reader.follow && value.k !== "unknown";
      const path = known ? this.path() : [];
      if (path.length > 0) {
        this.reader.emit(value, null, this.variable);
        value = this.reader.select(value, path, {
          line: value.line,
          endLine: this.endLine(value.line),
        });
        continue;
      }
      if (this.take(".")) this.i++;
      else if (this.take("[")) this.sequence("]", depth + 1);
      else return value;
      this.reader.emit(value, null, this.variable);
      value = { k: "unknown", line: value.line, endLine: this.endLine(value.line) };
    }
  }

  /** expressions separated by commas, up to `close` */
  private items(close: string, depth: number): Val[] {
    const out: Val[] = [];
    while (this.i < this.tokens.length && !this.take(close)) {
      const start = this.i;
      const value = this.expression(depth + 1);
      // `list...` passes the list's items as arguments
      const passed = this.take("...") ? this.reader.spreadArgs(value) : [value];
      for (const v of passed) out.push(v);
      this.take(",");
      if (this.i === start) this.i++;
    }
    return out;
  }

  /**
   * `for x in <list> : x]`, after the `[`: the list itself. Any other `for` is read through to
   * its `]` and has no value.
   */
  private forList(depth: number): Val | null {
    const word = (offset: number) => {
      const t = this.tokens[this.i + offset];
      return t?.t === "id" ? t.v : null;
    };
    const name = word(1);
    if (name !== null && word(2) === "in") {
      this.i += 3;
      const source = this.expression(depth + 1);
      if (this.punct() === ":" && word(1) === name && this.punct(2) === "]") {
        this.i += 3;
        return source;
      }
      this.reader.emit(source, null, this.variable);
    }
    this.sequence("]", depth + 1);
    return null;
  }

  private primary(depth: number): Val {
    const token = this.tokens[this.i];
    const line = token?.line ?? 0;
    const unknown = (): Val => ({ k: "unknown", line, endLine: this.endLine(line) });
    if (!token) return unknown();
    if (token.t === "str") {
      this.i++;
      return this.reader.template(token, this.variable, depth);
    }
    if (token.t === "num") {
      this.i++;
      const runs = [token.v];
      return { k: "str", runs, line, endLine: line, directive: false, folded: false, number: true };
    }
    if (token.t === "id") {
      this.i++;
      if (!this.take("(")) {
        const output = this.moduleOutput(token.v);
        if (output) return output;
        const name = this.tokens[this.i + 1];
        if (
          (token.v !== "local" && token.v !== "var") ||
          this.punct() !== "." ||
          name?.t !== "id"
        ) {
          return unknown();
        }
        this.i += 2;
        // left to the caller when nothing is followed, so that a quoted key is still reported
        const path = this.reader.follow ? this.path() : [];
        const span = { line, endLine: this.endLine(line) };
        return this.reader.resolve(`${token.v}.${name.v}`, span, path);
      }
      const args = this.items(")", depth);
      return this.reader.call(token.v, args, { line, endLine: this.endLine(line) }, this.variable);
    }
    if (this.take("(")) {
      const value = this.expression(depth + 1);
      this.take(")");
      return { ...value, endLine: this.endLine(line) };
    }
    const isFor = this.tokens[this.i + 1]?.t === "id" && this.punct() === "[";
    if (isFor && (this.tokens[this.i + 1] as Token & { v: string }).v === "for") {
      this.i++;
      return this.forList(depth) ?? unknown();
    }
    if (this.take("[")) {
      const items = this.items("]", depth);
      return { k: "list", items, line, endLine: this.endLine(line) };
    }
    if (this.take("{")) {
      // a `for` expression is no object literal
      const next = this.tokens[this.i];
      const loop = next?.t === "id" && next.v === "for" && this.tokens[this.i + 1]?.t === "id";
      const entries = new Map<string, Val>();
      this.sequence("}", depth + 1, loop ? undefined : entries);
      if (!loop) return { k: "map", entries, line, endLine: this.endLine(line) };
    }
    return unknown();
  }

  /** `module.x.y`, after `module`, where the reader can follow it */
  private moduleOutput(word: string): Val | null {
    const call = this.tokens[this.i + 1];
    if (word !== "module" || !this.reader.outside) return null;
    if (this.punct() !== "." || call?.t !== "id") return null;
    const from = this.i;
    const line = this.tokens[this.i - 1]?.line ?? 0;
    this.i += 2;
    // `["k"]` or `[0]` picks an instance, and every instance runs the same module
    const key = this.tokens[this.i + 1];
    if (this.punct() === "[" && (key?.t === "str" || key?.t === "num") && this.punct(2) === "]") {
      this.i += 3;
    }
    let [step, ...rest] = this.path();
    // the legacy `module.x.0.y`
    if (typeof step === "string" && /^\d+$/.test(step)) [step, ...rest] = rest;
    // `[*]` takes every later step on each instance; `.*` only the names written right after it
    const splat = typeof step === "object" ? step : null;
    const [output, ...each] = splat ? (splat.each ?? rest) : ([step, ...rest] as Step[]);
    if (typeof output !== "string") {
      this.i = from;
      return null;
    }
    const span = { line, endLine: this.endLine(line) };
    const value = this.reader.resolve(`module.${call.v}.${output}`, span, each);
    if (!splat) return value;
    const count = this.reader.instances(call.v, span);
    if (count === null) return { k: "unknown", ...span };
    const list: Val = { k: "list", items: Array<Val>(count).fill(value), ...span };
    return this.reader.select(list, splat.each ? rest : [], span);
  }

  /** the `.name` or `.0` here, taken; null when there is none */
  private dotted(): string | null {
    const next = this.tokens[this.i + 1];
    if (this.punct() !== "." || (next?.t !== "id" && next?.t !== "num")) return null;
    this.i += 2;
    return next.v;
  }

  /** the `.name`, `.0`, `[0]` and `["name"]` after a reference, up to one that is not literal */
  private path(): Step[] {
    const path: Step[] = [];
    let steps = 0;
    // past the cap the rest must not be read as anything else, so the file is refused
    const count = () => {
      if (++steps > MAX_DEPTH) throw new TooComplex(this.tokens[this.i - 1]?.line ?? 0);
    };
    for (;;) {
      const next = this.tokens[this.i + 1];
      if (this.punct() === "[" && this.punct(1) === "*" && this.punct(2) === "]") {
        count();
        path.push({ each: null });
        this.i += 3;
        continue;
      }
      if (this.punct() === "." && this.punct(1) === "*") {
        count();
        this.i += 2;
        const each: string[] = [];
        for (let step = this.dotted(); step !== null; step = this.dotted()) {
          count();
          each.push(step);
        }
        path.push({ each });
        continue;
      }
      const step = this.dotted();
      if (step !== null) {
        count();
        path.push(step);
        continue;
      }
      if (this.punct() !== "[" || this.punct(2) !== "]") break;
      const [part, ...more] = next?.t === "str" ? next.parts : [];
      const index = next?.t === "num" ? next.v : null;
      const name = part && "lit" in part && more.length === 0 ? part.lit : index;
      if (name === null) break;
      count();
      path.push(name);
      this.i += 3;
    }
    return path;
  }
}

/**
 * The string values `text` spells. `startLine` numbers its first line, `variable` names the block
 * it starts inside, and `json` reads `.tf.json`.
 */
export function readHclValues(
  text: string,
  {
    startLine = 1,
    variable = null,
    json = false,
  }: { startLine?: number; variable?: string | null; json?: boolean } = {},
): HclRead {
  const values: HclValue[] = [];
  try {
    const tokens = new Lexer(text, startLine, json).tokens(0, false);
    const reader = new Reader(values, text.length);
    reader.json = json;
    reader.parse(tokens, variable, 0);
    return { values, gaveUpAt: null };
  } catch (error) {
    if (!(error instanceof TooComplex)) throw error;
    return { values, gaveUpAt: error.line };
  }
}

/** a JSON value among its file's tokens: where it is, and what it holds */
interface JsonNode {
  from: number;
  to: number;
  members?: [string, JsonNode][];
}

/** reads the value at `from`; an array of objects counts as their members, repeated keys all kept */
function jsonNode(tokens: Token[], from: number, depth: number): JsonNode {
  if (depth > MAX_DEPTH) throw new TooComplex(tokens[from]?.line ?? 0);
  const punct = (at: number) => {
    const t = tokens[at];
    return t?.t === "p" ? t.v : null;
  };
  const open = punct(from);
  // a single token, or a minus sign and its number
  if (open !== "{" && open !== "[") return { from, to: from + (open === "-" ? 2 : 1) };
  const close = open === "{" ? "}" : "]";
  const members: [string, JsonNode][] = [];
  let at = from + 1;
  while (at < tokens.length && punct(at) !== close) {
    if (punct(at) === ",") {
      at++;
      continue;
    }
    const key = tokens[at];
    const named = open === "{" && key?.t === "str" && punct(at + 1) === ":";
    const value = jsonNode(tokens, named ? at + 2 : at, depth + 1);
    if (named) {
      const name = key.parts.map((part) => ("lit" in part ? part.lit : "")).join("");
      members.push([name, value]);
    } else for (const member of value.members ?? []) members.push(member);
    at = value.to;
  }
  return { from, to: at + 1, members };
}

/** the `locals` and variable defaults of a `.tf.json` file, as slices of its tokens */
function jsonDefinitions(tokens: Token[], reader: Reader): void {
  const define = (name: string, v: JsonNode) => reader.define(name, tokens.slice(v.from, v.to));
  for (const [block, body] of jsonNode(tokens, 0, 0).members ?? []) {
    for (const [name, value] of body.members ?? []) {
      if (block === "locals") define(`local.${name}`, value);
      else if (block === "module" || block === "output") {
        for (const [key, v] of value.members ?? []) {
          if (block === "module") define(`argument.${name}.${key}`, v);
          else if (key === "value") define(`output.${name}`, v);
        }
      } else if (block === "variable") {
        for (const [key, v] of value.members ?? []) {
          if (key === "default") define(`var.${name}`, v);
        }
      }
    }
  }
}

const START: Span = { line: 1, endLine: 1 };
const TFVARS = /\.tfvars(?:\.json)?$/;
const AUTO_TFVARS = /(?:^|\/)(?:terraform\.tfvars(?:\.json)?|[^/]*\.auto\.tfvars(?:\.json)?)$/;

type Definitions = Map<string, Token[][]>;

const lineless = (key: string, v: unknown) => (key === "line" || key === "endLine" ? 0 : v);

/** what one `.tfvars` or `.tfvars.json` file sets each variable to */
function tfvarsDefinitions(tokens: Token[], json: boolean, reader: Reader): void {
  if (!json) {
    new Parser(reader, tokens).variables();
    return;
  }
  for (const [name, v] of jsonNode(tokens, 0, 0).members ?? []) {
    reader.define(`var.${name}`, tokens.slice(v.from, v.to));
  }
}

/**
 * The definitions under each way of loading the variables files: those Terraform loads by itself,
 * then each other file on top of them, as `-var-file` does. Files are not mixed beyond that, so
 * that two environments are never put together, and their number never multiplies the candidates.
 * `excess` names the first file that could not be taken: too many differ, or comparing them is too
 * much work.
 */
function scenarios(
  base: Definitions,
  files: { path: string; values: Definitions }[],
  asked: ReadonlySet<string>,
): { ways: { path: string; definitions: Definitions }[]; excess: string | null } {
  const rank = (path: string) => (/(?:^|\/)terraform\.tfvars(?:\.json)?$/.test(path) ? 0 : 1);
  const relevant = files.map(({ path, values }) => ({
    path,
    set: [...values].filter(([name]) => asked.has(name)),
  }));
  const auto = relevant
    .filter((f) => AUTO_TFVARS.test(f.path))
    .sort((a, b) => rank(a.path) - rank(b.path) || (a.path < b.path ? -1 : 1));
  const loaded = new Map(auto.flatMap((f) => f.set));
  // the auto-loaded files together, then each of them on top (a value that a later one replaces is
  // still in the repository), then each other file that sets something referred to
  const named = relevant.filter((f) => !AUTO_TFVARS.test(f.path) && f.set.length > 0);
  const first = auto.at(-1);
  const all = first
    ? [{ path: first.path, set: [] }, ...auto.filter((f) => f.set.length > 0), ...named]
    : named;
  // each value is spelled out once, however many ways hold it
  const ids = new WeakMap<Token[][], number>();
  const spellings = new Map<string, number>();
  const id = (values: Token[][]) => {
    let known = ids.get(values);
    if (known === undefined) {
      const spelled = JSON.stringify(values, lineless);
      known = spellings.get(spelled) ?? spellings.size;
      spellings.set(spelled, known);
      ids.set(values, known);
    }
    return known;
  };
  const seen = new Set<string>();
  const ways: { path: string; definitions: Definitions }[] = [];
  let work = 0;
  for (const file of all) {
    work += loaded.size + file.set.length;
    if (work > MAX_VALUE) return { ways, excess: file.path };
    const set = new Map([...loaded, ...file.set]);
    if (set.size === 0) continue;
    const key = [...set]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, values]) => `${name}=${id(values)}`)
      .join();
    if (seen.has(key)) continue;
    if (ways.length === MAX_CANDIDATES) return { ways, excess: file.path };
    seen.add(key);
    ways.push({ path: file.path, definitions: new Map([...base, ...set]) });
  }
  return { ways, excess: null };
}

type HclFile = { path: string; text: string };

const isSecretShaped = (v: HclValue) =>
  v.runs.some((run) => SECRET_VALUE_PATTERNS.some(([, re]) => re.test(run)));

function loadDirectory(files: readonly HclFile[]) {
  const length = files.reduce((sum, f) => sum + f.text.length, 0);
  const reader = new Reader([], length);
  const gaveUp = new Map<string, number>();
  const attempt = (path: string, read: () => void) => {
    try {
      read();
    } catch (error) {
      if (!(error instanceof TooComplex)) throw error;
      if (!gaveUp.has(path)) gaveUp.set(path, error.line);
    }
  };
  const variables: { path: string; values: Definitions }[] = [];
  const own: (HclRead & { path: string })[] = [];
  for (const { path, text } of files.filter((f) => TFVARS.test(f.path))) {
    const json = path.endsWith(".json");
    const file = new Reader([], length);
    attempt(path, () => {
      const tokens = new Lexer(text, 1, json).tokens(0, false);
      tfvarsDefinitions(tokens, json, file);
      new Reader(file.values, length).parse(tokens, null, 0);
    });
    variables.push({ path, values: file.definitions });
    own.push({ path, values: file.values, gaveUpAt: gaveUp.get(path) ?? null });
  }
  const configuration = files.filter((f) => !TFVARS.test(f.path));
  const parsed = configuration.map(({ path, text }) => {
    const json = path.endsWith(".json");
    let tokens: Token[] = [];
    attempt(path, () => {
      tokens = new Lexer(text, 1, json).tokens(0, false);
      // the definitions every file needs before any is followed
      if (json) jsonDefinitions(tokens, reader);
      else {
        const first = new Reader([], length);
        first.parse(tokens, null, 0);
        for (const [name, values] of first.definitions) {
          for (const value of values) reader.define(name, value);
        }
      }
    });
    return { path, tokens };
  });
  // the same definition written twice is one candidate, wherever it is written
  for (const [name, values] of reader.definitions) {
    if (values.length < 2) continue;
    const distinct = new Map(values.map((v) => [JSON.stringify(v, lineless), v]));
    reader.definitions.set(name, [...distinct.values()]);
  }
  return { length, reader, parsed, variables, own, gaveUp, attempt };
}

/**
 * The values each file of one directory spells, as `readHclValues` does, and with `follow` also
 * through `local.x` and `var.x` defaults defined in any of its files. A name defined more than
 * once (an override file, `.tofu` beside `.tf`) is read with each of its definitions.
 *
 * `.tfvars` files are read for their values. With `follow`, the directory is read again under
 * each of them, and what that adds is only what holds a secret shape.
 */
export function readHclDirectory(
  files: readonly HclFile[],
  { follow }: { follow: boolean },
): (HclRead & { path: string })[] {
  const { length, reader, parsed, variables, own, gaveUp, attempt } = loadDirectory(files);
  reader.follow = follow;
  const reads = parsed.map(({ path, tokens }) => {
    const from = reader.values.length;
    attempt(path, () => reader.parse(tokens, null, 0));
    return { path, values: reader.values.slice(from), gaveUpAt: gaveUp.get(path) ?? null };
  });
  if (!follow || gaveUp.size > 0) return [...reads, ...own];

  const { ways, excess } = scenarios(reader.definitions, variables, reader.asked);
  if (excess !== null) own.push({ path: excess, values: [], gaveUpAt: 1 });
  // one budget for every way together, so that their number does not multiply the work
  let budget = 4 * reader.limit;
  for (const way of ways) {
    const again = new Reader([], length);
    again.follow = true;
    for (const [name, values] of way.definitions) again.definitions.set(name, values);
    again.budget = Math.min(again.limit, budget);
    const given = again.budget;
    for (const { path, tokens } of parsed) {
      const from = again.values.length;
      attempt(path, () => again.parse(tokens, null, 0));
      const values = again.values.splice(from).filter(isSecretShaped);
      own.push({ path, values, gaveUpAt: null });
    }
    budget -= given - again.budget;
    const stopped = [...gaveUp][0];
    if (stopped) {
      own.push({ path: stopped[0], values: [], gaveUpAt: stopped[1] });
      break;
    }
  }
  return [...reads, ...own];
}

/** `v` written out, to tell one set of arguments from another; charged, as values share members */
function spell(v: Val, reader: Reader, line: number): string {
  reader.budget -= NODE_COST;
  if (reader.budget < 0) throw new TooComplex(line);
  if (v.k === "unknown") return "?";
  if (v.k === "str") {
    const text = JSON.stringify([v.directive, v.runs]);
    reader.budget -= text.length;
    return text;
  }
  if (v.k === "map") {
    const members = [...v.entries].map(
      ([k, m]) => `${JSON.stringify(k)}:${spell(m, reader, line)}`,
    );
    return `{${members.join()}}`;
  }
  return `${v.k}[${v.items.map((item) => spell(item, reader, line)).join()}]`;
}

/** one call of a module: what it reads with its caller's arguments, and the calls it makes */
interface Instance {
  dir: string;
  reader: Reader;
  /** the directories from the root caller down to this one */
  above: readonly string[];
  children: Map<string, Instance>;
}

/**
 * The secret shapes spelled once values are carried through local `module` calls: arguments, read
 * in the caller's scope, into the called module's `var.x`, and its outputs back as `module.x.y`.
 * `calls` says which directories each directory's calls can lead to, `maxDepth` how many calls
 * deep to go. Each call is read by itself, under each way of loading the root caller's variables
 * files, so pieces of two calls or two environments are never put together. One budget covers it.
 */
export function readHclModules(
  dirs: ReadonlyMap<string, readonly HclFile[]>,
  calls: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>,
  maxDepth: number,
): (HclRead & { path: string; dir: string })[] {
  const loaded = new Map([...dirs].map(([dir, files]) => [dir, loadDirectory(files)]));
  // a directory too complex to read by itself is refused as that already
  if ([...loaded.values()].some((d) => d.gaveUp.size > 0)) return [];
  const length = [...loaded.values()].reduce((sum, d) => sum + d.length, 0);
  const pool = { left: 4 * new Reader([], length).limit, chain: 0 };
  const found: (HclRead & { path: string; dir: string })[] = [];
  const visited = new Set<string>();
  let at = "";

  const instance = (
    dir: string,
    definitions: Definitions,
    above: readonly string[],
    passed: { from: Reader; names: ReadonlyMap<string, string> } | null,
  ): Instance => {
    const reader = new Reader([], length);
    reader.follow = true;
    reader.pool = pool;
    for (const [name, values] of definitions) reader.definitions.set(name, values);
    const made: Instance = { dir, reader, above, children: new Map() };
    reader.outside = {
      has: (name) => {
        if (passed?.names.has(name)) return true;
        const [type, call] = name.split(".");
        return type === "module" && (calls.get(dir)?.has(call as string) ?? false);
      },
      get: (name, span) => {
        const argument = passed?.names.get(name);
        if (passed && argument) return passed.from.resolve(argument, span);
        const [, call, output] = name.split(".") as [string, string, string];
        const children = childrenOf(made, call);
        const outputs = children.map((c) => c.reader.resolve(`output.${output}`, span));
        // a source that could not be read may answer anything
        if (children.length < (calls.get(dir)?.get(call)?.size ?? 0)) {
          outputs.push({ k: "unknown", line: span.line, endLine: span.endLine });
        }
        return reader.any(outputs, span);
      },
    };
    return made;
  };

  const childrenOf = (parent: Instance, call: string): Instance[] =>
    [...(calls.get(parent.dir)?.get(call) ?? [])].flatMap((target) => {
      const module = loaded.get(target);
      const above = [...parent.above, parent.dir];
      if (!module || above.length > maxDepth || above.includes(target)) return [];
      const key = `${call}\0${target}`;
      let child = parent.children.get(key);
      if (!child) {
        const names = new Map<string, string>();
        const prefix = `argument.${call}.`;
        for (const [name, values] of parent.reader.definitions) {
          // `x = null` passes nothing, so the default stands
          const none = values.every((v) => v.length === 1 && v[0]?.t === "id" && v[0].v === "null");
          if (name.startsWith(prefix) && !none) names.set(`var.${name.slice(prefix.length)}`, name);
        }
        const passed = { from: parent.reader, names };
        child = instance(target, module.reader.definitions, above, passed);
        parent.children.set(key, child);
      }
      return [child];
    });

  const visit = (here: Instance): void => {
    for (const { path, tokens } of loaded.get(here.dir)?.parsed ?? []) {
      at = path;
      pool.left -= tokens.length * TOKEN_COST;
      if (pool.left < 0) throw new TooComplex(tokens[0]?.line ?? 1);
      here.reader.parse(tokens, null, 0);
      const values = here.reader.values.splice(0).filter(isSecretShaped);
      if (values.length > 0) found.push({ dir: here.dir, path, values, gaveUpAt: null });
    }
    for (const call of calls.get(here.dir)?.keys() ?? []) {
      for (const child of childrenOf(here, call)) {
        // the same module given the same arguments spells the same, whoever calls it
        const given = [...child.reader.definitions.keys(), ...passedNames(here, call)]
          .filter((name) => name.startsWith("var.") && child.reader.outside?.has(name))
          .sort()
          .map((name) => `${name}=${spell(child.reader.resolve(name, START), child.reader, 1)}`);
        const key = JSON.stringify([child.dir, child.above.length, [...new Set(given)]]);
        if (visited.has(key)) continue;
        visited.add(key);
        visit(child);
      }
    }
  };

  const passedNames = (parent: Instance, call: string) =>
    [...parent.reader.definitions.keys()]
      .filter((name) => name.startsWith(`argument.${call}.`))
      .map((name) => `var.${name.slice(`argument.${call}.`.length)}`);

  try {
    for (const [dir, { reader, variables }] of loaded) {
      if (!calls.has(dir)) continue;
      const first = instance(dir, reader.definitions, [], null);
      visit(first);
      const asked = first.reader.asked;
      for (const way of scenarios(reader.definitions, variables, asked).ways) {
        visit(instance(dir, way.definitions, [], null));
      }
    }
  } catch (error) {
    // a RangeError is the stack running out on a chain of deeply nested expressions
    if (!(error instanceof TooComplex || error instanceof RangeError)) throw error;
    const line = error instanceof TooComplex ? error.line : 1;
    found.push({ dir: posix.dirname(at), path: at, values: [], gaveUpAt: line });
  }
  return found;
}
