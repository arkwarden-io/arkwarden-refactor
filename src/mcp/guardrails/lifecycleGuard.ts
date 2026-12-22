import { parseBlocks, topLevelEntries } from "#app/scan/index";

/**
 * How a resource's `lifecycle { prevent_destroy }` reads: not set, literally on or off, or an
 * expression (kept, normalised, so one expression can be told from another).
 */
export interface GuardInfo {
  state: "none" | "on" | "off" | "dynamic";
  expr: string;
}

const NONE: GuardInfo = { state: "none", expr: "" };

/** true when the parentheses at the two ends of `text` are a pair that wraps all of it */
function wrapped(text: string): boolean {
  if (!text.startsWith("(") || !text.endsWith(")")) return false;
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0 && i < text.length - 1) return false;
    }
  }
  return depth === 0;
}

/**
 * An expression with comments and whitespace outside string literals removed, and redundant
 * outer parentheses: two spellings of one expression compare equal, two expressions do not.
 */
function normaliseExpression(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const c = raw[i] as string;
    const next = raw[i + 1];
    if (c === '"') {
      let j = i + 1;
      while (j < raw.length && raw[j] !== '"') j += raw[j] === "\\" ? 2 : 1;
      out += raw.slice(i, j + 1);
      i = j + 1;
    } else if (c === "#" || (c === "/" && next === "/")) {
      while (i < raw.length && raw[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      const end = raw.indexOf("*/", i + 2);
      i = end === -1 ? raw.length : end + 2;
    } else if (/\s/.test(c)) {
      i++;
    } else {
      out += c;
      i++;
    }
  }
  while (wrapped(out)) out = out.slice(1, -1);
  return out;
}

function classifyGuard(raw: string): GuardInfo {
  const expr = normaliseExpression(raw);
  if (expr === "true" || expr === '"true"') return { state: "on", expr: "true" };
  if (expr === "false" || expr === '"false"') return { state: "off", expr: "false" };
  return { state: "dynamic", expr };
}

/** what a resource block says about `prevent_destroy`; null when it does not mention it */
function guardOf(body: string): GuardInfo | null {
  let found: GuardInfo | null = null;
  for (const entry of topLevelEntries(body)) {
    if (entry.kind !== "block" || entry.name !== "lifecycle" || entry.value === null) continue;
    for (const inner of topLevelEntries(entry.value)) {
      if (inner.kind === "attr" && inner.name === "prevent_destroy" && inner.value !== null) {
        found = classifyGuard(inner.value);
      }
    }
  }
  return found;
}

/** `override.tf`, `*_override.tf` and the OpenTofu and JSON spellings */
const OVERRIDE_FILE = /(?:^|[/_])override\.(?:tf|tofu)(?:\.json)?$/;

/**
 * The `prevent_destroy` of every resource a directory declares, as Terraform merges it: the base
 * files first, then each override file in name order. An override replaces the setting only when
 * it mentions it; one that does not leaves what the base says untouched.
 */
export function guardsOfDir(
  files: readonly { path: string; hcl: string }[],
): Map<string, GuardInfo> {
  const guards = new Map<string, GuardInfo>();
  const addressOf = (labels: string[]) =>
    labels[0] && labels[1] ? `${labels[0]}.${labels[1]}` : null;
  for (const f of files.filter((f) => !OVERRIDE_FILE.test(f.path))) {
    for (const block of parseBlocks(f.hcl, ["resource"])) {
      const address = addressOf(block.labels);
      if (address) guards.set(address, guardOf(block.body) ?? NONE);
    }
  }
  const overrides = files.filter((f) => OVERRIDE_FILE.test(f.path));
  overrides.sort((a, b) =>
    (a.path.split("/").pop() ?? "").localeCompare(b.path.split("/").pop() ?? ""),
  );
  for (const f of overrides) {
    for (const block of parseBlocks(f.hcl, ["resource"])) {
      const address = addressOf(block.labels);
      const info = guardOf(block.body);
      if (address && info && guards.has(address)) guards.set(address, info);
    }
  }
  return guards;
}

/**
 * Did the guard get weaker? Only a guard that was on (or conditional) can: it is weaker when it is
 * unset, off, conditional where it was on, or a different expression than before. Becoming
 * literally on is never weaker.
 */
export function guardWeakened(was: GuardInfo, now: GuardInfo): boolean {
  if (was.state === "none" || was.state === "off") return false;
  if (now.state === "none" || now.state === "off") return true;
  if (now.state === "on") return false;
  return was.state === "on" || now.expr !== was.expr;
}
