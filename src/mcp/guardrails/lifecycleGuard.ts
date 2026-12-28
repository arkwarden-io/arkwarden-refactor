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
export function normaliseExpression(raw: string): string {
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

/** what a resource block's `lifecycle` sets `argument` to; null when it does not mention it */
function lifecycleArgument(body: string, argument: string): string | null {
  let found: string | null = null;
  // comments blanked first: the entry reader does not see a name that follows `/* … */` on its line
  for (const entry of topLevelEntries(maskNonCode(body))) {
    if (entry.kind !== "block" || entry.name !== "lifecycle" || entry.value === null) continue;
    for (const inner of topLevelEntries(entry.value)) {
      if (inner.kind === "attr" && inner.name === argument && inner.value !== null) {
        found = inner.value;
      }
    }
  }
  return found;
}

function guardOf(body: string): GuardInfo | null {
  const raw = lifecycleArgument(body, "prevent_destroy");
  return raw === null ? null : classifyGuard(raw);
}

/**
 * How a resource's `lifecycle { ignore_changes }` reads: `all`, a list of attributes, or an
 * expression that cannot be read (kept, normalised).
 */
export interface IgnoreInfo {
  all: boolean;
  attrs: string[];
  expr: string;
}

export const NO_IGNORE: IgnoreInfo = { all: false, attrs: [], expr: "" };

/** `[a, b]` cut at its own commas, not those inside a key */
function listItems(list: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let from = 1;
  for (let i = 1; i < list.length - 1; i++) {
    const c = list[i];
    if (c === '"') {
      while (++i < list.length && list[i] !== '"') if (list[i] === "\\") i++;
    } else if (c === "[" || c === "(" || c === "{") depth++;
    else if (c === "]" || c === ")" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      items.push(list.slice(from, i));
      from = i + 1;
    }
  }
  items.push(list.slice(from, -1));
  return items.filter((item) => item !== "");
}

/** `tags`, the legacy `"tags"` and the JSON `"${tags}"` are one attribute */
function ignoredAttribute(item: string): string {
  const quoted = /^"((?:\\.|[^"\\])*)"$/.exec(item)?.[1];
  const bare = quoted === undefined ? item : quoted.replace(/\\(.)/g, "$1");
  return /^\$\{(.*)\}$/.exec(bare)?.[1] ?? bare;
}

function classifyIgnore(raw: string): IgnoreInfo {
  const expr = normaliseExpression(raw);
  if (ignoredAttribute(expr) === "all") return { ...NO_IGNORE, all: true };
  if (!expr.startsWith("[") || !expr.endsWith("]")) return { ...NO_IGNORE, expr };
  return { ...NO_IGNORE, attrs: [...new Set(listItems(expr).map(ignoredAttribute))] };
}

function ignoreOf(body: string): IgnoreInfo | null {
  const raw = lifecycleArgument(body, "ignore_changes");
  return raw === null ? null : classifyIgnore(raw);
}

/** what changed in what Terraform ignores, in words; null when nothing did */
export function ignoreChange(was: IgnoreInfo, now: IgnoreInfo): string | null {
  if (was.expr !== now.expr) return "changed to a different expression";
  // `all` covers every attribute, so adding it leaves nothing listed to report as removed
  if (now.all) return was.all ? null : "added all";
  const removed = was.all ? ["all"] : was.attrs.filter((a) => !now.attrs.includes(a));
  const added = now.attrs.filter((a) => !was.attrs.includes(a));
  const said = [
    ...(removed.length > 0 ? [`removed ${removed.sort().join(", ")}`] : []),
    ...(added.length > 0 ? [`added ${added.sort().join(", ")}`] : []),
  ];
  return said.length > 0 ? said.join("; ") : null;
}

/** `override.tf`, `*_override.tf` and the OpenTofu and JSON spellings */
const OVERRIDE_FILE = /(?:^|[/_])override\.(?:tf|tofu)(?:\.json)?$/;

/** the base files, and the override files in the order they are merged: by name, byte by byte */
export function splitOverrides<F extends { path: string }>(files: readonly F[]): [F[], F[]] {
  const name = (f: F) => Buffer.from(posix.basename(f.path));
  return [
    files.filter((f) => !OVERRIDE_FILE.test(f.path)),
    files
      .filter((f) => OVERRIDE_FILE.test(f.path))
      .sort((a, b) => Buffer.compare(name(a), name(b))),
  ];
}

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
 * A registry or git module, or a path out of the repository, cannot be read and is left out. The
 * source an override file sets is the one that counts.
 */
export function localModuleCalls(
  files: readonly { path: string; hcl: string }[],
  dir: string,
): Map<string, string> {
  const calls = new Map<string, string>();
  const targetOf = (call: ReturnType<typeof parseModuleBlocks>[number]) => {
    if (call.kind !== "local") return null;
    const target = posix.normalize(posix.join(dir, call.source)).replace(/\/$/, "");
    return target === ".." || target.startsWith("../") ? null : target;
  };
  const [base, overrides] = splitOverrides(files);
  const declared = moduleNames(base);
  for (const f of [...base, ...overrides]) {
    for (const call of parseModuleBlocks(f.hcl)) {
      // an override that sets no source leaves the call where it was
      if (call.source === "" || !declared.has(call.name)) continue;
      const target = targetOf(call);
      if (target === null) calls.delete(call.name);
      else calls.set(call.name, target);
    }
  }
  return calls;
}

/**
 * As Terraform and OpenTofu merge an override (`module_merge.go`): `all` is never unset, and only
 * an override that lists something replaces the list.
 */
function mergeIgnores(base: IgnoreInfo, over: IgnoreInfo): IgnoreInfo {
  const list = over.attrs.length > 0 || over.expr !== "" ? over : base;
  return { all: base.all || over.all, attrs: list.attrs, expr: list.expr };
}

export const MAX_MODULE_DEPTH = 5;

export type ReadDir = (dir: string) => readonly { path: string; hcl: string }[];

/** what `ofDir` finds in a module and the local modules it calls, addressed from inside it */
export function ofModule<T>(
  ofDir: (files: ReturnType<ReadDir>) => Map<string, T>,
  read: ReadDir,
  dir: string,
  depth = 0,
): Map<string, T> {
  const files = read(dir);
  const found = ofDir(files);
  if (depth >= MAX_MODULE_DEPTH) return found;
  for (const [name, target] of localModuleCalls(files, dir)) {
    for (const [address, info] of ofModule(ofDir, read, target, depth + 1)) {
      found.set(`module.${name}.${address}`, info);
    }
  }
  return found;
}

/**
 * The module calls, at or below `dir`, that cannot be followed: a registry or git source, a path
 * out of the repository or a directory with no configuration. Each is the address prefix of what
 * it would declare (`""` for `dir` itself).
 */
export function unreadModules(read: ReadDir, dir: string, depth = 0): string[] {
  const files = read(dir);
  if (files.length === 0) return [""];
  if (depth >= MAX_MODULE_DEPTH) return [];
  const calls = localModuleCalls(files, dir);
  return [...moduleNames(files)].flatMap((name) => {
    const target = calls.get(name);
    const below = target === undefined ? [""] : unreadModules(read, target, depth + 1);
    return below.map((prefix) => `module.${name}.${prefix}`);
  });
}

/** every `module` call a directory declares, readable or not */
export function moduleNames(files: readonly { hcl: string }[]): Set<string> {
  return new Set(
    files.flatMap((f) => parseBlocks(f.hcl, ["module"]).flatMap((b) => b.labels.slice(0, 1))),
  );
}

/** The guards of a module and of the local modules it calls, addressed from inside it. */
export function guardsOfModule(read: ReadDir, dir: string): Map<string, GuardInfo> {
  return ofModule(guardsOfDir, read, dir);
}

/** {@link guardsOfModule}, for `ignore_changes` */
export function ignoresOfModule(read: ReadDir, dir: string): Map<string, IgnoreInfo> {
  return ofModule(ignoresOfDir, read, dir);
}

/**
 * One `lifecycle` setting of every resource a directory declares, as Terraform merges it: the
 * base files first, then each override file in name order. An override changes the setting only
 * when it mentions it (`merge` says how); one that does not leaves what the base says untouched.
 */
export function settingsOfDir<T>(
  files: readonly { path: string; hcl: string }[],
  settingOf: (body: string) => T | null,
  unset: T,
  merge: (base: T, over: T) => T = (_base, over) => over,
): Map<string, T> {
  const settings = new Map<string, T>();
  const addressOf = (labels: string[]) =>
    labels[0] && labels[1] ? `${labels[0]}.${labels[1]}` : null;
  const [base, overrides] = splitOverrides(files);
  for (const f of base) {
    for (const block of parseBlocks(f.hcl, ["resource"])) {
      const address = addressOf(block.labels);
      if (address) settings.set(address, settingOf(block.body) ?? unset);
    }
  }
  for (const f of overrides) {
    for (const block of parseBlocks(f.hcl, ["resource"])) {
      const address = addressOf(block.labels);
      const info = settingOf(block.body);
      const was = address ? settings.get(address) : undefined;
      if (address && info !== null && was !== undefined) settings.set(address, merge(was, info));
    }
  }
  return settings;
}

/** the `prevent_destroy` of every resource a directory declares */
export function guardsOfDir(
  files: readonly { path: string; hcl: string }[],
): Map<string, GuardInfo> {
  return settingsOfDir(files, guardOf, NONE);
}

/** the `ignore_changes` of every resource a directory declares */
export function ignoresOfDir(
  files: readonly { path: string; hcl: string }[],
): Map<string, IgnoreInfo> {
  return settingsOfDir(files, ignoreOf, NO_IGNORE, mergeIgnores);
}

/**
 * Did the guard get weaker? Only a guard that was on (or conditional) can: it is weaker unless it
 * reads as before or is now literally on.
 */
export function guardWeakened(was: GuardInfo, now: GuardInfo): boolean {
  if (was.state === "none" || was.state === "off") return false;
  return now.state !== "on" && now.expr !== was.expr;
}
