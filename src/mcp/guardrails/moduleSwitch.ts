/**
 * Does a module call leave a resource inside the module with an instance to move into?
 *
 * Published modules put their main resource behind a switch
 * (`count = local.create_bucket && !var.is_directory_bucket ? 1 : 0`), so "the module declares it"
 * is not yet "this call creates it". The switch is read from the module's own source and from
 * what the call passes. Only booleans, comparisons and conditionals over literals are followed;
 * anything else has no value here, and the caller must not take that for a yes.
 *
 * Pure: HCL text in, a value or `undefined` out.
 */
import { maskNonCode, parseBlocks, topLevelEntries } from "#app/scan/index";

type Value = string | number | boolean | null;

/** the HCL of one module's directory, and what its caller passed */
export interface ModuleScope {
  files: readonly string[];
  /** the call's arguments, as written in `caller`; null for a root module, whose inputs are not in the source */
  args: ReadonlyMap<string, string> | null;
  caller: ModuleScope | null;
}

const TOKEN =
  /\s+|&&|\|\||[=!<>]=|[()!?:<>]|\d+(?:\.\d+)?(?![\w.])|"(?:[^"\\$%\n]|\\["\\])*"|[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*/y;
/** a definition that leads back to itself ends here */
const MAX_DEPTH = 20;

function tokenize(text: string): string[] | null {
  const out: string[] = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const token = TOKEN.exec(text)?.[0];
    if (token === undefined) return null;
    if (token.trim()) out.push(token);
  }
  return out;
}

/** Terraform converts "true" and "false" where it needs a boolean */
function asBoolean(value: Value | undefined): boolean | undefined {
  if (typeof value === "boolean") return value;
  return value === "true" ? true : value === "false" ? false : undefined;
}

function negate(value: boolean | undefined): boolean | undefined {
  return value === undefined ? undefined : !value;
}

function sameValue(a: Value | undefined, b: Value | undefined): boolean | undefined {
  if (a === undefined || b === undefined) return undefined;
  if (a === null || b === null) return a === b;
  // Terraform converts by declared type, which is not read here
  return typeof a === typeof b ? a === b : undefined;
}

class Reader {
  private at = 0;
  private readonly tokens: readonly string[];
  private readonly scope: ModuleScope;
  private readonly depth: number;

  constructor(tokens: readonly string[], scope: ModuleScope, depth: number) {
    this.tokens = tokens;
    this.scope = scope;
    this.depth = depth;
  }

  read(): Value | undefined {
    const value = this.conditional();
    // left over text means the expression is of a shape not followed here
    if (this.at !== this.tokens.length) throw new SyntaxError("unread expression");
    return value;
  }

  private take(token: string): boolean {
    if (this.tokens[this.at] !== token) return false;
    this.at++;
    return true;
  }

  private expect(token: string): void {
    if (!this.take(token)) throw new SyntaxError(`expected ${token}`);
  }

  private conditional(): Value | undefined {
    const condition = this.or();
    if (!this.take("?")) return condition;
    const whenTrue = this.conditional();
    this.expect(":");
    const whenFalse = this.conditional();
    const chosen = asBoolean(condition);
    return chosen === undefined ? undefined : chosen ? whenTrue : whenFalse;
  }

  private or(): Value | undefined {
    let left = this.and();
    while (this.take("||")) {
      const [a, b] = [asBoolean(left), asBoolean(this.and())];
      left = a === true || b === true ? true : a === false && b === false ? false : undefined;
    }
    return left;
  }

  private and(): Value | undefined {
    let left = this.equality();
    while (this.take("&&")) {
      const [a, b] = [asBoolean(left), asBoolean(this.equality())];
      left = a === false || b === false ? false : a === true && b === true ? true : undefined;
    }
    return left;
  }

  private equality(): Value | undefined {
    let left = this.comparison();
    for (;;) {
      if (this.take("==")) left = sameValue(left, this.comparison());
      else if (this.take("!=")) left = negate(sameValue(left, this.comparison()));
      else return left;
    }
  }

  private comparison(): Value | undefined {
    const left = this.unary();
    const operator = this.tokens[this.at];
    if (operator === undefined || !["<", ">", "<=", ">="].includes(operator)) return left;
    this.at++;
    const right = this.unary();
    if (typeof left !== "number" || typeof right !== "number") return undefined;
    if (operator === "<") return left < right;
    if (operator === ">") return left > right;
    return operator === "<=" ? left <= right : left >= right;
  }

  private unary(): Value | undefined {
    if (this.take("!")) return negate(asBoolean(this.unary()));
    if (this.take("(")) {
      const value = this.conditional();
      this.expect(")");
      return value;
    }
    const token = this.tokens[this.at++];
    if (token === undefined) throw new SyntaxError("the expression ends early");
    if (token === "true" || token === "false") return token === "true";
    if (token === "null") return null;
    if (/^\d/.test(token)) return Number(token);
    if (token.startsWith('"')) return token.slice(1, -1).replace(/\\(["\\])/g, "$1");
    const reference = /^(var|local)\.([\w-]+)$/.exec(token);
    if (reference)
      return lookup(reference[1] === "var", reference[2] ?? "", this.scope, this.depth);
    if (/^[A-Za-z_]/.test(token)) return undefined;
    throw new SyntaxError(`unexpected ${token}`);
  }
}

/** The value of `text` as the module in `scope` would see it, or `undefined` when it cannot be told. */
export function evaluate(text: string, scope: ModuleScope, depth = 0): Value | undefined {
  if (depth > MAX_DEPTH) return undefined;
  const tokens = tokenize(text);
  if (!tokens) return undefined;
  try {
    return new Reader(tokens, scope, depth).read();
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** what the body of one block sets: its attributes as written, and the names of its nested blocks */
export interface BlockContents {
  attributes: ReadonlyMap<string, string>;
  blocks: readonly string[];
}

/**
 * The contents of a block body, or null when any of its text is not accounted for. The entry
 * reader skips what it does not recognise, which is right for a report and wrong here: an input
 * that was skipped would be taken for its default. So every entry is matched against the text
 * again, with comments and heredocs blanked, and nothing may be left between them.
 */
export function readBlock(body: string): BlockContents | null {
  const text = maskNonCode(body);
  const attributes = new Map<string, string>();
  const blocks: string[] = [];
  let at = 0;
  const take = (part: string): boolean => {
    at += /^\s*/.exec(text.slice(at))?.[0].length ?? 0;
    if (!text.startsWith(part, at)) return false;
    at += part.length;
    return true;
  };
  for (const { name, kind, value, complete } of topLevelEntries(text)) {
    if (!complete || value === null || !take(name)) return null;
    if (kind === "block") {
      if (!take("{") || !text.startsWith(value, at)) return null;
      at += value.length;
      if (!take("}")) return null;
      blocks.push(name);
    } else {
      if (attributes.has(name) || !take("=")) return null;
      // a heredoc is blanked to nothing: the input is set, and what to is not known
      if (value !== "" && !take(value)) return null;
      attributes.set(name, value);
    }
    if (!/^[ \t\r]*(?:\n|$)/.test(text.slice(at))) return null;
  }
  return text.slice(at).trim() === "" ? { attributes, blocks } : null;
}

/** the one definition of a local or of an input's default; null when there is not exactly one, or it cannot be read */
function definitionOf(
  files: readonly string[],
  keyword: "locals" | "variable",
  name: string,
): string | null {
  const wanted = keyword === "locals" ? name : "default";
  const values: string[] = [];
  for (const block of files.flatMap((hcl) => parseBlocks(hcl, [keyword]))) {
    if (keyword === "variable" && block.labels[0] !== name) continue;
    const contents = readBlock(block.body);
    if (!contents) return null;
    const value = contents.attributes.get(wanted);
    if (value !== undefined) values.push(value);
  }
  return values.length === 1 ? (values[0] ?? null) : null;
}

function lookup(isInput: boolean, name: string, scope: ModuleScope, depth: number) {
  if (isInput) {
    if (scope.args === null) return undefined;
    const passed = scope.args.get(name);
    if (passed !== undefined) {
      const value = scope.caller ? evaluate(passed, scope.caller, depth + 1) : undefined;
      // null means the default for some inputs and null for others
      return value === null ? undefined : value;
    }
  }
  const value = definitionOf(scope.files, isInput ? "variable" : "locals", name);
  return value === null ? undefined : evaluate(value, scope, depth + 1);
}
