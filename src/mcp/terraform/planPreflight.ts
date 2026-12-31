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
 *      wherever Terraform allows one, including inside a `check` block; the same program run
 *      through `local_command` (a data source or an ephemeral resource); and likewise a
 *      `data "terraform_remote_state"`, which points the credentialed plan at another state
 *      location (one identical to the base's passes),
 *   2. a provider SOURCE the base commit did not use (in configuration, or as a new
 *      address in `.terraform.lock.hcl`; a new version or hash of a provider the base
 *      lock already holds is not a new source),
 *   3. a module SOURCE the base commit did not use (a version bump of a source already
 *      in use is not a new source), and a local module path that leaves the repository or
 *      points into a directory the scanners skip,
 *   4. anything under `terraform.d/` (an implicit provider mirror) or `.terraform/`,
 *   5. where state lives and how it is protected: a `terraform { backend }`, `cloud` or
 *      (OpenTofu) `encryption` block that was added, removed or changed against the base
 *      (one identical to the base's passes), and a backend-config file (`*.tfbackend`,
 *      `backend.hcl`, `*.backend.hcl`, `backend-config.hcl`) that was added, removed or changed.
 *      A pull request that repoints state would make the credentialed job read and
 *      write it, and send the role's credentials, somewhere the author chose.
 *
 * It judges the files the engine LOADS, not every file with a configuration name: Terraform and
 * OpenTofu skip a file named `.x`, `x~` or `#x#`, so a block kept in one is not kept; and OpenTofu
 * loads `x.tofu` (`x.tofu.json`) INSTEAD of a `x.tf` (`x.tf.json`) of the same stem in the same
 * directory, while Terraform loads only the `.tf` files. Which engine runs is not known here, so
 * each is judged on its own view of both trees and a problem in either is a problem.
 *
 * Also refused (see [[planPreflightInputs]]): a new or changed file-reading call whose path is not a
 * literal inside the repository, in configuration or in a template it loads (the path a
 * `local_file` or `archive_file` data source reads counts as one); an added or changed
 * provider setting that can name a program or a credentials file; and a change to what an unchanged
 * `data "external"`, `data "terraform_remote_state"` or such a setting runs or reads.
 *
 * Two more are FLAGGED, not refused ([[preflightFlags]]): a `data "http"` that was added or
 * changed, and a `provider` block that adds or changes an endpoint, proxy or TLS setting.
 *
 * It compares two sets of Terraform files and reads HCL as HCL: comments and heredoc
 * bodies are blanked before any header is looked for, block extents come from the
 * brace matcher, and JSON-syntax files are parsed as JSON.
 *
 * FAIL CLOSED. A head file it cannot read in full is a problem, not a pass: braces
 * that do not pair, text outside every block, a top-level block type it does not
 * recognise, a block label or a `required_providers` key written with an escape or a template
 * sequence (Terraform decodes it, this reader does not), a comment that joins two lines, a heredoc
 * whose end two readers could place differently, JSON that does not parse or repeats a
 * key (Terraform and this reader may keep different copies), an unknown top-level JSON key, a
 * provider or module source that is not a string literal. A BASE file that cannot be read only makes the
 * baseline smaller, which can add problems and never remove one.
 *
 * Pure: text in, problems out. Reading the trees is the command's job.
 */

import { posix } from "node:path";
import { bracesBalance } from "#app/mcp/guardrails/terraformGates";
import {
  hasEncodedLabel,
  hasJoiningComment,
  hasNonAsciiName,
  objectFields,
  plainText,
  withoutByteOrderMark,
} from "#app/mcp/terraform/hclPlainText";
import {
  type Changes,
  type Feeds,
  feedsOf,
  heredocsArePlain,
  inputProblems,
  moduleDir,
  type TreeReader,
} from "#app/mcp/terraform/planPreflightInputs";
import {
  type HclBlock,
  isStringLiteral,
  maskNonCode,
  parseBlocks,
  skipNonCode,
  stripTrailingComment,
  topLevelEntries,
} from "#app/scan/index";

export interface TfFile {
  /** path relative to the checkout, forward slashes. */
  path: string;
  text: string;
}

const LOCK_FILE = ".terraform.lock.hcl";

/** the files a plan reads configuration from, and the lock file that pins its providers. */
export const PREFLIGHT_SUFFIXES = [
  ".tf",
  ".tofu",
  ".tf.json",
  ".tofu.json",
  LOCK_FILE,
  ".tfbackend",
  "backend.hcl",
  "backend-config.hcl",
] as const;

/**
 * A file passed to `init -backend-config=<file>`: flat `key = value` text, not blocks, so it is
 * compared whole. The names are the conventional ones; a file given any other name is not seen.
 */
export const isBackendConfigPath = (path: string): boolean => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return (
    name.endsWith(".tfbackend") ||
    name.endsWith("backend.hcl") ||
    name.endsWith("backend-config.hcl")
  );
};

/** the `terraform` sub-blocks that say where state lives and how it is protected. */
const STATE_BLOCKS = ["backend", "cloud", "encryption"] as const;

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
  /** `${dir}\0${address}` of each {@link GUARDED} block → the places and bodies it was declared with. */
  externals: Map<string, { path: string; address: string; why: string; body: string }[]>;
  /** provider sources, normalised, with a file that named each */
  providers: Map<string, string>;
  /** module sources (local paths excluded), with a file that named each */
  modules: Map<string, string>;
  /** local module paths that leave the tree or point into a skipped directory, tree-relative */
  oddLocalModules: Map<string, string>;
  /** the directory of every local module called, from the planned one */
  localModules: Set<string>;
  /** `${dir}\0${kind}` of each state block kind → the file that declared it and a signature of each declaration. */
  state: Map<string, { path: string; kind: string; sigs: Set<string> }>;
  /** backend-config files by path → their text. */
  backendFiles: Map<string, string>;
  /** what a person should read but the preflight does not refuse; `key` is what is compared with the base. */
  flags: { key: string; path: string; message: string }[];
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
 * The text of a source written as a plain string. One with an escape or a template sequence is
 * not read as plain text: Terraform decodes those before it uses the source, and this reader
 * would classify the undecoded text. Refused, not decoded: a source with any of them has no
 * honest reason to.
 */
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
  /** the resources it has a block for, as `type.name` */
  resources: Set<string>;
  /** what its `import` blocks without a `provider` argument import: `type.name`, and the file */
  imports: Map<string, string>;
}

const emptyUse = (): DirUse => ({
  declared: new Set(),
  used: new Map(),
  resources: new Set(),
  imports: new Map(),
});

/** the local provider name at the start of a `provider` argument (`aws`, `aws.eu`, `"${aws.eu}"`); undefined for any other form. */
const providerName = (value: string): string | undefined =>
  /^(?:"|\$\{\s*)?([A-Za-z_][\w-]*)/.exec(value.trim())?.[1];

/** `type.name` of an import's target, when it is in the planned directory: one in a module must have a block there. */
const importTarget = (to: string): string | undefined =>
  /^(?:\$\{\s*)?((?!module\.)[A-Za-z_][\w-]*\.[A-Za-z_][\w-]*)/.exec(to.trim())?.[1];

function emptyDeclared(): Declared {
  return {
    externals: new Map(),
    providers: new Map(),
    modules: new Map(),
    oddLocalModules: new Map(),
    localModules: new Set(),
    state: new Map(),
    backendFiles: new Map(),
    flags: [],
    unreadable: [],
  };
}

const ODD_PROVIDER = "a provider argument is not written as the name of a provider";
const RUNS_A_PROGRAM = "it runs a program at plan time";

/** the blocks a diff may not add or change: what each does to a credentialed plan. */
const GUARDED: ReadonlyMap<string, string> = new Map([
  ["data external", RUNS_A_PROGRAM],
  ["data local_command", RUNS_A_PROGRAM],
  ["ephemeral local_command", RUNS_A_PROGRAM],
  [
    "data terraform_remote_state",
    "it points the plan, and its credentials, at another state location",
  ],
]);

/** note a block of a guarded type; false when its type is not one. */
function noteGuarded(
  d: Declared,
  path: string,
  keyword: "data" | "ephemeral",
  type: string,
  name: string,
  body: string,
): boolean {
  const why = GUARDED.get(`${keyword} ${type}`);
  if (why === undefined) return false;
  const key = `${posix.dirname(path)}\0${keyword}.${type}.${name}`;
  const list = d.externals.get(key) ?? [];
  list.push({ path, address: `${keyword} "${type}" "${name}"`, why, body });
  d.externals.set(key, list);
  return true;
}

/** `data "http"`: flagged, because a plan sends the request from the job that holds the credential. */
function noteHttp(d: Declared, path: string, name: string, body: string): void {
  d.flags.push({
    key: `${posix.dirname(path)}\0data.http.${name}\0${body}`,
    path,
    message: `data "http" "${name}" was added or changed; the plan sends its request from the job that holds the credential`,
  });
}

/** provider settings that move where requests and credentials go, or which certificates are trusted. */
const REDIRECTING_SETTING =
  /(^|_)(endpoints?|proxy)(_|$)|^(custom_ca_bundle|insecure|metadata_host|oidc_request_url)$/;

function noteOverride(
  d: Declared,
  path: string,
  provider: string,
  setting: string,
  value: string,
): void {
  if (!REDIRECTING_SETTING.test(setting)) return;
  d.flags.push({
    key: `${posix.dirname(path)}\0provider.${provider}.${setting}\0${value}`,
    path,
    message: `provider "${provider}" adds or changes ${setting}; it can change where requests and credentials are sent, or which certificates are trusted`,
  });
}

/** how many times a state block keyword appears at brace depth 0 of `body`, outside strings and comments. */
function stateWords(body: string): number {
  let depth = 0;
  let n = 0;
  for (let i = 0; i < body.length; i++) {
    const span = skipNonCode(body, i);
    if (span) {
      i = span.end;
      continue;
    }
    const c = body[i] as string;
    if (c === "{" || c === "[" || c === "(") depth++;
    else if (c === "}" || c === "]" || c === ")") depth--;
    else if (depth === 0 && /[A-Za-z_]/.test(c)) {
      const word = /^[A-Za-z_][\w-]*/.exec(body.slice(i, i + 64))?.[0] ?? c;
      if ((STATE_BLOCKS as readonly string[]).includes(word)) n++;
      i += word.length - 1;
    }
  }
  return n;
}

function noteState(d: Declared, path: string, kind: string, sig: string): void {
  const key = `${posix.dirname(path)}\0${kind}`;
  const entry = d.state.get(key) ?? { path, kind, sigs: new Set<string>() };
  entry.sigs.add(sig);
  d.state.set(key, entry);
}

/** JSON with object keys sorted, so two spellings of the same data are one signature. */
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = asObj(v);
  if (!o) return JSON.stringify(v);
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(",")}}`;
}

function noteProvider(d: Declared, path: string, source: string): void {
  const norm = normaliseProviderSource(source);
  if (!d.providers.has(norm)) d.providers.set(norm, path);
}

/** is this path, from the planned directory, not under it? */
const isOutside = (path: string): boolean =>
  path === ".." || path.startsWith("../") || posix.isAbsolute(path);

const isSkippedDir = (path: string): boolean =>
  path.split("/").some((seg) => NOT_A_SOURCE_DIR.has(seg));

function noteModule(d: Declared, path: string, source: string): void {
  if (!isLocalModuleSource(source)) {
    if (!d.modules.has(source)) d.modules.set(source, path);
    return;
  }
  const resolved = moduleDir(posix.dirname(path), source);
  d.localModules.add(resolved);
  const leaves = isOutside(resolved);
  if ((leaves || isSkippedDir(resolved)) && !d.oddLocalModules.has(resolved))
    d.oddLocalModules.set(resolved, path);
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
  const use = dirs.get(dir) ?? emptyUse();
  dirs.set(dir, use);
  // comments and heredoc bodies blanked, offsets kept: headers are found in `code`, bodies read from `text`
  const code = maskNonCode(text);
  if (hasEncodedLabel(code)) {
    unreadable(
      "a block label is written with an escape or a template sequence, which Terraform decodes",
    );
    return;
  }

  if (!heredocsArePlain(text)) {
    unreadable(
      "a line in a heredoc can be taken for its end where Terraform does not, or the reverse",
    );
    return;
  }
  if (hasJoiningComment(text, code)) {
    unreadable("a comment that spans lines stands between two pieces of code on what is one line");
    return;
  }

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

  const argument = (body: string, name: string) =>
    topLevelEntries(body).find((e) => e.name === name)?.value ?? undefined;
  /** the provider a block uses: its `provider` argument, else the one its type implies. */
  const usesProvider = (type: string, body: string) => {
    const own = argument(body, "provider");
    const name = own === undefined ? providerPrefix(type) : providerName(own);
    if (name === undefined) unreadable(ODD_PROVIDER);
    else use.used.set(name, path);
  };

  const top = listBlocks(code, KNOWN_BLOCKS, "");
  if (top.problem !== undefined) {
    unreadable(top.problem);
    return;
  }

  const dataBlock = (block: HclBlock, base: number) => {
    const [type, name] = block.labels;
    if (type === undefined) return;
    // the RAW text: a program held in a heredoc is the very thing that must not change unseen.
    // these are their own check; the provider they imply is not reported twice.
    if (noteGuarded(d, path, "data", type, name ?? "", rawBody(text, base, block))) return;
    if (type === "http" && name !== undefined) noteHttp(d, path, name, rawBody(text, base, block));
    usesProvider(type, block.body);
  };

  for (const block of top.blocks) {
    const [first] = block.labels;
    switch (block.keyword) {
      case "data":
        dataBlock(block, 0);
        break;
      case "ephemeral": {
        const body = rawBody(text, 0, block);
        if (first === undefined) break;
        if (!noteGuarded(d, path, "ephemeral", first, block.labels[1] ?? "", body))
          usesProvider(first, block.body);
        break;
      }
      case "resource":
        use.resources.add(block.labels.join("."));
        if (first !== undefined) usesProvider(first, block.body);
        break;
      case "action":
      case "list":
        if (first !== undefined) usesProvider(first, block.body);
        break;
      case "import": {
        const target = importTarget(argument(block.body, "to") ?? "");
        if (argument(block.body, "provider") !== undefined) usesProvider("", block.body);
        else if (target !== undefined) use.imports.set(target, path);
        break;
      }
      case "provider": {
        if (first === undefined) break;
        use.used.set(first, path);
        const body = rawBody(text, 0, block);
        // a `dynamic` block has no value of its own, so the whole provider body stands for it
        for (const entry of topLevelEntries(body))
          noteOverride(d, path, first, entry.name, entry.value ?? body);
        break;
      }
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
      case "terraform": {
        const nested = parseBlocks(block.body, [...STATE_BLOCKS]);
        // the block finder and a plain token count must agree on what is there: a state setting
        // either sees alone (written as an attribute, on a line it did not anchor) is a declaration
        // this reader cannot vouch for
        if (stateWords(block.body) !== nested.length) {
          unreadable(
            "a backend, cloud or encryption setting is not declared in a form that can be read",
          );
          return;
        }
        for (const sub of nested) {
          // the RAW text (comments and heredocs kept): a change anywhere inside is a change
          noteState(
            d,
            path,
            sub.keyword,
            `${sub.labels.join(" ")}\0${rawBody(text, block.bodyStart + 1, sub).trim()}`,
          );
        }
        for (const rp of parseBlocks(block.body, ["required_providers"])) {
          if (hasNonAsciiName(rp.body)) {
            unreadable("a required_providers entry has a name that is not plain ASCII");
            return;
          }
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
      }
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
  const use = dirs.get(dir) ?? emptyUse();
  dirs.set(dir, use);

  const dataGroups = (group: unknown) => {
    for (const types of asList(group)) {
      for (const [type, named] of Object.entries(asObj(types) ?? {})) {
        if (type === "http") {
          for (const instances of asList(named)) {
            for (const [name, body] of Object.entries(asObj(instances) ?? {})) {
              noteHttp(d, path, name, canonicalJson(body));
            }
          }
        }
        noteNamed("data", type, named);
      }
    }
  };
  const usesProvider = (type: string, own: unknown) => {
    const name =
      own === undefined || own === null
        ? providerPrefix(type)
        : typeof own === "string"
          ? providerName(own)
          : undefined;
    if (name === undefined) unreadable(ODD_PROVIDER);
    else use.used.set(name, path);
  };
  /** the providers the instances of one type use: each one's `provider`, else the one the type implies. */
  const usesProviders = (type: string, named: unknown) => {
    for (const instances of asList(named)) {
      for (const body of Object.values(asObj(instances) ?? {}).flatMap(asList)) {
        usesProvider(type, asObj(body)?.provider);
      }
    }
  };
  /** the instances of one type: `{ name: body }`, each guarded or a use of the type's provider. */
  const noteNamed = (keyword: "data" | "ephemeral", type: string, named: unknown) => {
    if (!GUARDED.has(`${keyword} ${type}`)) {
      usesProviders(type, named);
      return;
    }
    for (const instances of asList(named)) {
      for (const [name, body] of Object.entries(asObj(instances) ?? {})) {
        noteGuarded(d, path, keyword, type, name, JSON.stringify(body));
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
  for (const group of asList(doc.ephemeral)) {
    for (const [type, named] of Object.entries(asObj(group) ?? {}))
      noteNamed("ephemeral", type, named);
  }
  for (const key of ["resource", "action", "list"] as const) {
    for (const group of asList(doc[key])) {
      for (const [type, named] of Object.entries(asObj(group) ?? {})) {
        usesProviders(type, named);
        if (key !== "resource") continue;
        for (const instances of asList(named))
          for (const name of Object.keys(asObj(instances) ?? {}))
            use.resources.add(`${type}.${name}`);
      }
    }
  }
  for (const entry of asList(doc.import)) {
    const { to, provider } = asObj(entry) ?? {};
    const target = typeof to === "string" ? importTarget(to) : undefined;
    if (provider !== undefined && provider !== null) usesProvider("", provider);
    else if (target !== undefined) use.imports.set(target, path);
  }
  for (const group of asList(doc.provider)) {
    for (const [name, configs] of Object.entries(asObj(group) ?? {})) {
      use.used.set(name, path);
      for (const config of asList(configs)) {
        for (const [setting, value] of Object.entries(asObj(config) ?? {})) {
          if (setting !== "dynamic") {
            noteOverride(d, path, name, setting, canonicalJson(value));
            continue;
          }
          for (const dynamic of asList(value)) {
            for (const [inner, body] of Object.entries(asObj(dynamic) ?? {})) {
              noteOverride(d, path, name, inner, canonicalJson(body));
            }
          }
        }
      }
    }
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
    const tf = asObj(terraform);
    if (!tf) {
      unreadable("a terraform entry is not a JSON object, so it cannot be read");
      continue;
    }
    for (const kind of STATE_BLOCKS) {
      if (tf[kind] === undefined) continue;
      for (const item of asList(tf[kind])) {
        if (asObj(item) === undefined) {
          unreadable(`the ${kind} setting is not declared in a form that can be read`);
          continue;
        }
        noteState(d, path, kind, canonicalJson(item));
      }
    }
    for (const required of asList(asObj(terraform)?.required_providers)) {
      for (const [name, entry] of Object.entries(asObj(required) ?? {})) {
        use.declared.add(name);
        if (typeof entry === "string") {
          noteProvider(d, path, `hashicorp/${name}`);
          continue;
        }
        const fields = asObj(entry);
        if (!fields || !Object.keys(fields).every(plainText)) {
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
    if (isBackendConfigPath(file.path))
      d.backendFiles.set(file.path, file.text.replace(/\r\n/g, "\n"));
    else if (isJsonPath(file.path)) readJson(d, dirs, file);
    else readHcl(d, dirs, file);
  }
  // a provider a directory uses and does not declare is hashicorp's, by Terraform's own rule: a
  // tree cannot pull in a new one by leaving the declaration out
  for (const [dir, use] of dirs) {
    // an import with no resource block brings in the provider its type implies; with one, that block's
    for (const [target, path] of use.imports)
      if (!use.resources.has(target))
        use.used.set(providerPrefix(target.split(".")[0] ?? ""), path);
    for (const [name, path] of use.used) {
      if (use.declared.has(name) || name === "terraform") continue;
      noteProvider(d, path || dir, `hashicorp/${name}`);
    }
  }
  return d;
}

/**
 * A name Terraform and OpenTofu both skip when they load a directory (`IsIgnoredFile` in
 * `internal/configs/parser_config_dir.go` of each): a dotfile, an editor backup `x~`, an emacs
 * lock `#x#`. A block kept in one is not kept.
 */
export const isIgnoredConfigName = (name: string): boolean =>
  name.startsWith(".") || name.endsWith("~") || (name.startsWith("#") && name.endsWith("#"));

/** OpenTofu loads `x.tofu` in place of `x.tf`, and `x.tofu.json` in place of `x.tf.json`. */
const TF_TO_TOFU = [
  [".tf.json", ".tofu.json"],
  [".tf", ".tofu"],
] as const;

const isTofuPath = (path: string) => path.endsWith(".tofu") || path.endsWith(".tofu.json");

/** the files a directory load would read: ignored names dropped (the lock and backend-config files are not loaded that way),
 *  and each without the byte order mark that Terraform skips. */
function loadable(files: readonly TfFile[]): TfFile[] {
  return files
    .filter(
      (file) =>
        file.path.endsWith(LOCK_FILE) ||
        isBackendConfigPath(file.path) ||
        !isIgnoredConfigName(file.path.slice(file.path.lastIndexOf("/") + 1)),
    )
    .map((file) => ({ ...file, text: withoutByteOrderMark(file.text) }));
}

/** OpenTofu's view: a `.tf` file is dropped when a `.tofu` file of the same stem sits beside it. */
function tofuView(files: readonly TfFile[]): TfFile[] {
  const present = new Set(files.map((file) => file.path));
  return files.filter((file) => {
    for (const [tf, tofu] of TF_TO_TOFU) {
      if (file.path.endsWith(tf)) return !present.has(file.path.slice(0, -tf.length) + tofu);
    }
    return true;
  });
}

/** Terraform's view: it never loads a `.tofu` file. */
const terraformView = (files: readonly TfFile[]): TfFile[] =>
  files.filter((file) => !isTofuPath(file.path));

/** is a local module read and judged? One beside the planned directory is ({@link withCalledModules});
 *  one outside the repository, or in a directory the scanners skip, is not. */
export const isReadModule = (prefix: string, module: string): boolean =>
  !isSkippedDir(module) && !isOutside(posix.join(prefix, module));

/** the directory of every local module `files` call, from the planned one. */
export const localModulesOf = (files: readonly TfFile[]): string[] => [
  ...declarationsOf(loadable(files)).localModules,
];

/**
 * `files` with the local modules they call outside the planned directory, and the modules those
 * call in turn. A plan of `envs/dev` also runs `../../modules/app`, so a check of the directory
 * alone would pass a change to that module. `readModule` gives the configuration files of one
 * directory, by path from the planned one, and none when there is no such directory.
 */
export function withCalledModules(
  files: readonly TfFile[],
  readModule: (dir: string) => readonly TfFile[],
): TfFile[] {
  const out = [...files];
  const seen = new Set<string>();
  let from: readonly TfFile[] = files;
  while (from.length > 0) {
    const called = localModulesOf(from).filter((d) => isOutside(d) && !seen.has(d));
    for (const dir of called) seen.add(dir);
    // Terraform reads the lock file of the planned directory alone
    from = called.flatMap(readModule).filter((f) => !f.path.endsWith(LOCK_FILE));
    out.push(...from);
  }
  return out;
}

/**
 * The reasons the head tree may not be planned with a credential, empty when it
 * may. `base` is the tree the pull request branched from, `head` the tree to plan.
 *
 * Judged on what each engine loads (ignored names dropped on both sides, OpenTofu's `.tofu`
 * over `.tf`), once per engine when either tree holds a `.tofu` file, a problem in either
 * view standing.
 */
export function preflightProblems(
  base: readonly TfFile[],
  head: readonly TfFile[],
  changes: Changes = { config: [], other: [] },
  tree: TreeReader = {
    prefix: "",
    readHead: (path) => head.find((file) => file.path === path)?.text,
    readBase: (path) => base.find((file) => file.path === path)?.text,
    exposes: (path) => path === "." || head.some((file) => file.path.startsWith(`${path}/`)),
  },
): string[] {
  return inEachView(base, head, (b, h) => {
    const feeds = feedsOf(b, h, changes, tree);
    return [
      ...viewProblems(b, h, changes, tree.prefix, feeds),
      ...inputProblems(b, h, changes, tree, feeds),
    ];
  });
}

/**
 * What the change adds that the preflight reports and does not refuse: a `data "http"`, and a
 * provider setting that redirects requests or changes certificate trust. Judged on the same
 * views as {@link preflightProblems}. A value held in a variable or local is not followed.
 */
export function preflightFlags(base: readonly TfFile[], head: readonly TfFile[]): string[] {
  return inEachView(base, head, viewFlags);
}

function viewFlags(base: readonly TfFile[], head: readonly TfFile[]): string[] {
  const known = new Set(declarationsOf(base).flags.map((f) => f.key));
  return declarationsOf(head)
    .flags.filter((f) => !known.has(f.key))
    .map((f) => `${f.path}: ${f.message}`);
}

function inEachView(
  base: readonly TfFile[],
  head: readonly TfFile[],
  judge: (base: readonly TfFile[], head: readonly TfFile[]) => string[],
): string[] {
  const b = loadable(base);
  const h = loadable(head);
  if (![...b, ...h].some((file) => isTofuPath(file.path))) return [...new Set(judge(b, h))];
  return [
    ...new Set([...judge(terraformView(b), terraformView(h)), ...judge(tofuView(b), tofuView(h))]),
  ];
}

function viewProblems(
  base: readonly TfFile[],
  head: readonly TfFile[],
  changes: Changes,
  prefix: string,
  feeds: Feeds,
): string[] {
  const before = declarationsOf(base);
  const after = declarationsOf(head);
  const problems: string[] = [];

  for (const u of after.unreadable) {
    problems.push(`${u.path}: ${u.why}; the preflight cannot vouch for it`);
  }
  for (const [key, entries] of after.externals) {
    const known = new Set((before.externals.get(key) ?? []).map((e) => e.body));
    for (const e of entries) {
      if (known.has(e.body)) {
        // the block is the base's; what it runs, or where it points, can still have changed
        const runs = e.why === RUNS_A_PROGRAM;
        const other = changes.other.length > 0;
        if (
          (runs && other) ||
          feeds.altered(e.path, e.body) ||
          (other && feeds.namesFile(e.path, e.body))
        ) {
          problems.push(
            `${e.path}: ${e.address} is unchanged, but the change edits what it can run or read; ${e.why}`,
          );
        }
        continue;
      }
      const existed = before.externals.has(key);
      problems.push(`${e.path}: ${e.address} was ${existed ? "changed" : "added"}; ${e.why}`);
    }
  }
  const sameSigs = (a: Set<string>, b: Set<string>) =>
    a.size === b.size && [...a].every((x) => b.has(x));
  for (const [key, now] of after.state) {
    const was = before.state.get(key);
    if (was && sameSigs(was.sigs, now.sigs)) continue;
    problems.push(
      `${now.path}: the ${now.kind} configuration was ${was ? "changed" : "added"}; it decides where state is read and written`,
    );
  }
  for (const [key, was] of before.state) {
    if (!after.state.has(key)) {
      problems.push(
        `${was.path}: the ${was.kind} configuration was removed; it decided where state is read and written`,
      );
    }
  }
  for (const [path, text] of after.backendFiles) {
    const was = before.backendFiles.get(path);
    if (was === text) continue;
    problems.push(
      `${path}: a backend-config file was ${was === undefined ? "added" : "changed"}; it decides where state is read and written`,
    );
  }
  for (const path of before.backendFiles.keys()) {
    if (!after.backendFiles.has(path)) {
      problems.push(
        `${path}: a backend-config file was removed; it decided where state is read and written`,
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
    if (!before.oddLocalModules.has(resolved) && !isReadModule(prefix, resolved)) {
      problems.push(
        `${path}: a local module path (${resolved}) that leaves the repository or points into a directory the scanners skip; what it holds is not read`,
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
  // the last segment too: git lists a submodule as one path, with no file under it
  const inDir = (p: string, dir: string) => p.split("/").includes(dir);
  const inToolDir = (p: string) => p.split("/").some((d) => TOOL_OWNED_DIRS.has(d));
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
