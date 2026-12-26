/**
 * Reads HCL as tokens and reports the string values it spells, so a secret split over templates,
 * `join()` / `format()` / `concat()` or a heredoc is seen as one value. Only literals are folded,
 * through a short list of pure functions; any other function is a hole. So is a reference, except
 * that `readHclDirectory` can follow `local.x` and `var.x` (its default) within one directory.
 *
 * Written here rather than on `@cdktf/hcl2json`: that parser is asynchronous, keeps expressions as
 * source text, gives no line numbers and rejects a file it cannot parse whole. This reader is
 * synchronous and lenient, and the line-by-line pattern scan runs beside it whatever it makes of
 * the text. It works in time linear in the input, with caps on nesting and on folded text.
 */

/** the secret shapes, matched on a diff line and on every folded value */
export const SECRET_VALUE_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["aws-access-key-id", /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b/],
  ["pem-private-key", /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/],
  ["gcp-api-key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["github-token", /\bgh[pousr]_[0-9A-Za-z]{36,}\b/],
  ["slack-token", /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/],
  ["private-key-pem-block", /-----BEGIN PRIVATE KEY-----/],
];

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
/** what each followed value costs beside its text, so that a list of many cannot fill memory */
const NODE_COST = 64;
/** how many ways one value may be spelled by names that are defined more than once */
const MAX_CANDIDATES = 64;

class TooComplex extends Error {
  readonly line: number;

  constructor(line: number) {
    super("HCL too complex to read");
    this.line = line;
  }
}

// --- tokens -----------------------------------------------------------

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

class Reader {
  private budget: number;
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

  constructor(values: HclValue[], length: number) {
    this.values = values;
    this.budget = 8 * MAX_VALUE + 4 * length;
  }

  private size(v: Val): number {
    let size = this.sizes.get(v);
    if (size !== undefined) return size;
    size = NODE_COST;
    if (v.k === "str") for (const run of v.runs) size += run.length + 1;
    else if (v.k !== "unknown") for (const item of v.items) size += this.size(item);
    this.sizes.set(v, size);
    return size;
  }

  /** the value of `local.x` or `var.x`, read once; each use of it is charged to the budget */
  resolve(name: string, span: Span): Val {
    const unknown: Val = { k: "unknown", line: span.line, endLine: span.endLine };
    const candidates = this.follow ? this.definitions.get(name) : undefined;
    if (!candidates) return unknown;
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
      if (this.resolving.size >= MAX_CHAIN) throw new TooComplex(span.line);
      this.resolving.add(name);
      const emitted = this.values.length;
      let value: Val;
      try {
        // every candidate, so that no other definition can mask the one Terraform takes
        value = this.any(
          candidates.map((tokens) => this.parse(tokens, null, 1) ?? unknown),
          span,
        );
      } finally {
        // what the definition spells is reported where it is written, not once more here
        this.values.length = emitted;
        this.resolving.delete(name);
      }
      known = { value, size: this.size(value) };
      this.resolved.set(name, known);
    }
    this.budget -= known.size;
    if (this.budget < 0) throw new TooComplex(span.line);
    const value = { ...known.value, line: span.line, endLine: span.endLine };
    this.sizes.set(value, known.size);
    return value;
  }

  define(name: string, tokens: Token[]): void {
    const known = this.definitions.get(name);
    if (known) known.push(tokens);
    else this.definitions.set(name, [tokens]);
  }

  /** one of `vals`, the same text counted once */
  private any(vals: Val[], span: Span): Val {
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
      const list =
        only.k === "list" || (only.k === "any" && only.items.some((v) => v.k === "list"));
      if (list) return only;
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
    const unknown = (): Val => {
      for (const a of args) this.emit(a, null, variable);
      return { k: "unknown", line: span.line, endLine: span.endLine };
    };
    const [first] = args;
    const same = Object.hasOwn(SAME, name) ? SAME[name] : undefined;
    if (same) {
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
  /** the top-level `locals` or `variable` block being read, whose attributes define names */
  private defining: { type: "locals" | "variable"; depth: number } | null = null;

  private readonly reader: Reader;
  private readonly tokens: Token[];

  constructor(reader: Reader, tokens: Token[]) {
    this.reader = reader;
    this.tokens = tokens;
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
  private sequence(close: string | null, depth: number): void {
    if (depth > MAX_DEPTH) throw new TooComplex(this.tokens[this.i]?.line ?? 0);
    while (this.i < this.tokens.length) {
      if (close && this.take(close)) return;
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
        const value = this.expression(depth + 1);
        this.define(key, depth, from);
        this.reader.emit(value, key, this.variable, token.line);
      } else if (token.t === "id" && this.block(token.v, depth)) {
        continue;
      } else {
        this.reader.emit(this.expression(depth + 1), null, this.variable);
      }
      if (this.i === start) this.i++;
    }
  }

  private define(key: string | null, depth: number, from: number): void {
    // all are collected before any is followed
    if (this.reader.follow || key === null || this.defining?.depth !== depth) return;
    let name: string | null = null;
    if (this.defining.type === "locals") name = `local.${key}`;
    else if (key === "default" && this.variable !== null) name = `var.${this.variable}`;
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
    if (depth === 0 && (type === "locals" || type === "variable")) {
      this.defining = { type, depth: depth + 1 };
    }
    this.sequence("}", depth + 1);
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
        const name = this.tokens[this.i + 1];
        if (
          (token.v !== "local" && token.v !== "var") ||
          this.punct() !== "." ||
          name?.t !== "id"
        ) {
          return unknown();
        }
        this.i += 2;
        return this.reader.resolve(`${token.v}.${name.v}`, { line, endLine: name.endLine });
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
    if (this.take("{")) this.sequence("}", depth + 1);
    return unknown();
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
    new Reader(values, text.length).parse(tokens, variable, 0);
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
      else if (block === "variable") {
        for (const [key, v] of value.members ?? []) {
          if (key === "default") define(`var.${name}`, v);
        }
      }
    }
  }
}

/**
 * The values each file of one directory spells, as `readHclValues` does, and with `follow` also
 * through `local.x` and `var.x` defaults defined in any of its files. A name defined more than
 * once (an override file, `.tofu` beside `.tf`) is read with each of its definitions.
 */
export function readHclDirectory(
  files: readonly { path: string; text: string }[],
  { follow }: { follow: boolean },
): (HclRead & { path: string })[] {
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
  const parsed = files.map(({ path, text }) => {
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
  const lineless = (key: string, v: unknown) => (key === "line" || key === "endLine" ? 0 : v);
  for (const [name, values] of reader.definitions) {
    if (values.length < 2) continue;
    const distinct = new Map(values.map((v) => [JSON.stringify(v, lineless), v]));
    reader.definitions.set(name, [...distinct.values()]);
  }
  reader.follow = follow;
  return parsed.map(({ path, tokens }) => {
    const from = reader.values.length;
    attempt(path, () => reader.parse(tokens, null, 0));
    return { path, values: reader.values.slice(from), gaveUpAt: gaveUp.get(path) ?? null };
  });
}
