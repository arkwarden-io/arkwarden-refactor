import { posix } from "node:path";
import { maskNonCode, parseBlocks, parseModuleBlocks, topLevelEntries } from "#app/scan/index";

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
 * An expression with whitespace outside string literals removed, and redundant outer
 * parentheses: two spellings of one expression compare equal, two expressions do not. Comments
 * are already blanked by the caller.
 */
function normaliseExpression(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const c = raw[i] as string;
    if (c === '"') {
      let j = i + 1;
      while (j < raw.length && raw[j] !== '"') j += raw[j] === "\\" ? 2 : 1;
      out += raw.slice(i, j + 1);
      i = j + 1;
    } else {
      if (!/\s/.test(c)) out += c;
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
  // comments blanked first: the entry reader does not see a name that follows `/* … */` on its line
  for (const entry of topLevelEntries(maskNonCode(body))) {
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

/** OpenTofu reads `.tofu` files as well, and one stands in for the `.tf` file of the same name */
export const BINARIES = ["terraform", "opentofu"] as const;
export type Binary = (typeof BINARIES)[number];

/** the files of one directory that `binary` loads */
export function filesLoadedBy<F extends { path: string }>(
  files: readonly F[],
  binary: Binary,
): F[] {
  if (binary === "terraform") return files.filter((f) => !/\.tofu(?:\.json)?$/.test(f.path));
  const paths = new Set(files.map((f) => f.path));
  return files.filter(
    (f) =>
      !paths.has(f.path.replace(/\.tf(\.json)?$/, ".tofu$1")) || /\.tofu(?:\.json)?$/.test(f.path),
  );
}

/**
 * The local `module` calls of a directory: name to the directory called, from the repository root.
 * A registry or git module, or a path out of the repository, cannot be read and is left out.
 */
export function localModuleCalls(
  files: readonly { path: string; hcl: string }[],
  dir: string,
): Map<string, string> {
  const calls = new Map<string, string>();
  for (const f of files) {
    for (const call of parseModuleBlocks(f.hcl)) {
      if (call.kind !== "local") continue;
      const target = posix.normalize(posix.join(dir, call.source)).replace(/\/$/, "");
      if (target !== ".." && !target.startsWith("../")) calls.set(call.name, target);
    }
  }
  return calls;
}

const MAX_MODULE_DEPTH = 5;

/** The guards of a module and of the local modules it calls, addressed from inside it. */
export function guardsOfModule(
  read: (dir: string) => readonly { path: string; hcl: string }[],
  dir: string,
  depth = 0,
): Map<string, GuardInfo> {
  const files = read(dir);
  const guards = guardsOfDir(files);
  if (depth >= MAX_MODULE_DEPTH) return guards;
  for (const [name, target] of localModuleCalls(files, dir)) {
    for (const [address, info] of guardsOfModule(read, target, depth + 1)) {
      guards.set(`module.${name}.${address}`, info);
    }
  }
  return guards;
}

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
 * Did the guard get weaker? Only a guard that was on (or conditional) can: it is weaker unless it
 * reads as before or is now literally on.
 */
export function guardWeakened(was: GuardInfo, now: GuardInfo): boolean {
  if (was.state === "none" || was.state === "off") return false;
  return now.state !== "on" && now.expr !== was.expr;
}
