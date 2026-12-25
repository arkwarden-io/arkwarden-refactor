/**
 * Reads HCL as tokens and reports the string values it spells, so a secret split over templates,
 * `join()` / `format()` / `concat()` or a heredoc is seen as one value. Only literals are folded,
 * through a short list of pure functions; a variable or any other function is a hole.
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

class Reader {
  private budget: number;
  readonly values: HclValue[];

  constructor(values: HclValue[], length: number) {
    this.values = values;
    this.budget = 8 * MAX_VALUE + 4 * length;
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
    } else if (v.k === "either") {
      for (const item of v.items) this.emit(item, key, variable, from, depth + 1);
    } else if (v.k === "list") {
      for (const item of v.items) this.emit(item, null, variable, item.line, depth + 1);
    }
  }

  parse(tokens: Token[], variable: string | null, depth: number): Val | null {
    return new Parser(this, tokens).all(variable, depth);
  }

  /** the value of a quoted string or heredoc */
  template(token: StrToken, variable: string | null, depth: number): Str {
    const runs = [""];
    let directive = false;
    let folded = token.heredoc;
    const append = (more: string[]) => {
      runs[runs.length - 1] += more[0] ?? "";
      for (let i = 1; i < more.length; i++) runs.push(more[i] as string);
    };
    for (const part of token.parts) {
      if ("lit" in part) {
        append([part.lit]);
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
      if (v?.k === "str") {
        append(v.runs);
        directive ||= v.directive;
      } else {
        if (v) this.emit(v, null, variable);
        runs.push("");
      }
    }
    return this.str(runs, token, directive, folded);
  }

  /** `name(args)`: folded when the function is one of the few above, else unknown */
  call(name: string, args: Val[], span: Span, variable: string | null): Val {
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
      const add = (v: Val, depth: number) => {
        if (v.k === "list" && depth < 2) for (const item of v.items) add(item, depth + 1);
        else items.push(v);
      };
      for (const a of args) add(a, name === "concat" ? 1 : 0);
      this.budget -= items.length;
      if (this.budget < 0) throw new TooComplex(span.line);
      return { k: "list", items, line: span.line, endLine: span.endLine };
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

  private concatenate(items: Val[], sep: string, span: Span, variable: string | null): Str {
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
    for (const [i, item] of items.entries()) {
      if (i > 0 && sep) push(sep);
      if (item.k === "str") {
        directive ||= item.directive;
        for (const [j, run] of item.runs.entries()) {
          if (j > 0) hole();
          push(run);
        }
      } else {
        this.emit(item, null, variable);
        hole();
      }
    }
    hole();
    return this.str(runs, span, directive, true);
  }
}

class Parser {
  private i = 0;
  private variable: string | null = null;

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
          if (name.runs.length === 1) key = name.runs[0] ?? null;
        }
        this.i += 2;
        const value = this.expression(depth + 1);
        this.reader.emit(value, key, this.variable, token.line);
      } else if (token.t === "id" && this.block(token.v, depth)) {
        continue;
      } else {
        this.reader.emit(this.expression(depth + 1), null, this.variable);
      }
      if (this.i === start) this.i++;
    }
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
    if (type === "variable" && label?.t === "str") {
      this.variable = this.reader.template(label, outer, depth).runs.join("");
    }
    this.i += j + 1;
    this.sequence("}", depth + 1);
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
      if (this.take("...") && value.k === "list") {
        for (const item of value.items) out.push(item);
      } else out.push(value);
      this.take(",");
      if (this.i === start) this.i++;
    }
    return out;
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
      if (!this.take("(")) return unknown();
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
      this.sequence("]", depth + 1);
      return unknown();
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
