import {
  accessSync,
  chmodSync,
  existsSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, relative } from "node:path";
import { errorMessage } from "@arkwarden/core/errors";
import { type } from "arktype";
import {
  MAX_TF_TOTAL_BYTES,
  parseModuleBlocks,
  readTextCapped,
  walkTfFiles,
} from "#app/mcp/modules";
import { loadProvidersSchema, unknownArgsForResource } from "#app/mcp/providerSchema";
import { DEFAULT_SHELL_NETWORK_HOSTS } from "#app/mcp/shellNetworkPolicy";
import { CHECKOV_SEVERITIES } from "#app/mcp/terraform/checkovSeverities";
import { fencedScratchDir } from "#app/mcp/terraform/fencedScratch";
import { relativeToPrefix, scanPrefix } from "#app/mcp/terraform/gitScope";
import { matchBraceBody, RESOURCE_HEADER, skipNonCode, unquoteLabel } from "#app/mcp/terraform/hcl";
import { checkovTypeToLanguage, trivyTypeToLanguage } from "#app/mcp/terraform/iacLanguages";
import type { IdentifierStyle } from "#app/mcp/terraform/identifierStyle";
import {
  dropAllStashedInit,
  dropStashedInit,
  hasStashedInit,
  restoreStashedInit,
} from "#app/mcp/terraform/initStash";
import { configFilesIn, localModuleClosure } from "#app/mcp/terraform/localModules";
import {
  type FetchDir,
  isFetchedModulePath,
  type ModuleFinding,
  moduleCallLine,
  relocateToCalls,
  topModuleName,
} from "#app/mcp/terraform/moduleFindings";
import type { NamingPolicy } from "#app/mcp/terraform/namingPolicy";
import { scanNative } from "#app/mcp/terraform/nativeScan";
import {
  type ResolvedRoot,
  resolveBaseRef,
  resolveRoots,
  toRepoRelative,
} from "#app/mcp/terraform/paths";
import type { PlanFile } from "#app/mcp/terraform/plan";
import { READ_ERRORS_CHECK } from "#app/mcp/terraform/scanCoverage";
import { egressEnvFor, type ToolsNetworkDirective } from "#app/mcp/terraform/scannerEgress";
import { parseScannerJson } from "#app/mcp/terraform/scannerJson";
import { egressIsolationOf, scannerSpawn } from "#app/mcp/terraform/scannerNetns";
import {
  type RunResult,
  run,
  runAsync,
  runTfAsync,
  SUBPROCESS_TIMEOUT_MS,
} from "#app/mcp/terraform/subprocess";
import { terraformRoute } from "#app/mcp/terraform/tfSandbox";
import { assertToolchainIntegrity } from "#app/mcp/terraform/toolchainIntegrity";
import {
  isWithin,
  type RootLayout,
  skipDirsFor,
  type TreeLayout,
  treeLayout,
  type VarFileMapping,
} from "#app/mcp/terraform/treeLayout";
import { runTreeToolSandboxed, treeToolRefusal, treeToolRoute } from "#app/mcp/terraform/treeTools";
import { notRunReason, untrustedTreeReason } from "#app/mcp/terraform/treeTrust";
import {
  buildConcern,
  type Concern,
  dedupe,
  isTerraformFile,
  lowerSeverity,
  rebaseConcern,
  type ScannerOutcome,
  type ScannerSkips,
  type Severity,
  skipped,
} from "#app/mcp/terraform/types";
import { noteModulesFetched } from "#app/mcp/thirdPartyText";
import { TreeSnapshot } from "#app/mcp/treeSnapshot";
import { ARKWARDEN_DATA_DIR, bootstrapArkwardenDataDir } from "#app/utils/agent/codexHome";
import { log } from "#app/utils/cli";
import { mapWithConcurrency } from "#app/utils/concurrency";
import { isCiRun, liveEnv, runnerEnv } from "#app/utils/processEnv";
import { type ResolvedToolSelection, scannerToolId } from "#app/utils/prompt/toolSelection";

// dirs already `terraform init`-ed this process, each with the module calls and
// provider requirements it was initialised for, so repeated scans don't re-init
// an unchanged root but one an edit gave a new module call is.
const initedDirs = new Map<string, string>();

/**
 * What `terraform init` installs for a root: every module call and provider
 * requirement across the root and the local modules it reaches. A refactor adds
 * a module call between two validates; the init the first one ran never
 * installed it, and validate's "Module not installed" is dropped as noise.
 */
function initFingerprint(absDir: string, snap: TreeSnapshot, withFiles = true): string {
  const parts: string[] = [];
  for (const dir of localModuleClosure(absDir, snap).dirs) {
    for (const file of configFilesIn(dir, snap)) {
      const text = snap.text(file) ?? "";
      // without the file names two roots that ask for the same things compare equal
      const at = withFiles ? file : "";
      if (file.endsWith(".json")) {
        parts.push(`${at}\n${text}`);
        continue;
      }
      for (const m of parseModuleBlocks(text)) {
        parts.push(`${at}|module|${m.name}|${m.source}|${m.version ?? ""}`);
      }
      for (const p of parseRequiredProviders(text)) {
        parts.push(`${at}|provider|${p.name}|${p.source ?? ""}|${p.version ?? ""}`);
      }
    }
  }
  return parts.sort().join("\n");
}

/** Forget every init, so the next validate re-runs it. */
export function resetTerraformInitCache(): void {
  initedDirs.clear();
  initFailedDirs.clear();
  dropAllStashedInit();
}

/**
 * Forget one root's init, so the next validate re-runs it — for output that was
 * taken out of the checkout and could not be set aside.
 */
export function forgetTerraformInit(root: string): void {
  const key = realpathOr(root);
  for (const dir of [...initedDirs.keys()]) {
    if (realpathOr(dir) === key) {
      initedDirs.delete(dir);
      initFailedDirs.delete(dir);
    }
  }
}

function realpathOr(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

let pluginCacheDir: string | undefined;

/**
 * The environment for `terraform init`: `extraEnv` plus one provider plugin
 * cache for the whole process. A repository with many roots otherwise downloads
 * the same provider once per root, and a PR review inits every root twice (base
 * and head). Where `init` runs unsandboxed, the cache is private to the process (a
 * fresh `mkdtemp`) and removed on exit, unless the workflow names one in
 * `TF_PLUGIN_CACHE_DIR` to keep it between runs; in the sandbox the cache is the
 * sandbox's own, for the run, and the workflow's setting is not used. Using it without a lock file checksum is admitted: the lock file
 * init writes here is an artefact the scan removes, not a dependency decision.
 */
function initEnv(extraEnv?: Record<string, string>): Record<string, string> {
  // Sandboxed, init gets a plugin cache of its own, shared by every root of the run, and the
  // runner's `TF_PLUGIN_CACHE_DIR` is dropped on purpose (a provider the agent wrote must not be
  // left in a directory a later step trusts: see `tfSandbox.ts`). A directory made here, or one
  // the workflow names, would stay empty, so none is made.
  if (terraformRoute(["init"]).kind === "sandbox") {
    return { TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE: "true", ...extraEnv };
  }
  if (!pluginCacheDir) {
    const kept = runnerEnv.TF_PLUGIN_CACHE_DIR;
    if (kept) {
      mkdirSync(kept, { recursive: true });
      pluginCacheDir = kept;
    } else {
      // out of the agent's reach: provider binaries cached here run later, so a swap would run
      // there. No such place (CI without the data dir): no cache, init downloads as it must.
      const dir = fencedScratchDir("iw-tf-plugins-");
      if (!dir) return { ...extraEnv };
      pluginCacheDir = dir;
      process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
    }
  }
  return {
    TF_PLUGIN_CACHE_DIR: pluginCacheDir,
    TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE: "true",
    ...extraEnv,
  };
}

// roots whose last init did not complete, with what init said: validate there
// reads only what it can without the modules and providers init would have
// installed.
const initFailedDirs = new Map<string, string>();

/** init's own `Error:` headline and the line that explains it — "no available
 *  releases match the given constraints >= 6.42.0, ~> 5.0" is the whole story
 *  of a module bump the provider pin cannot satisfy. */
function initErrorOf(r: RunResult): string {
  const lines = r.stderr.split("\n").map((l) => l.replace(/^[│╷╵\s]+/, "").trim());
  const at = lines.findIndex((l) => l.startsWith("Error:"));
  if (at === -1) return `terraform init exited ${r.status}`;
  // the explanation is the first paragraph after it, which terraform wraps
  const rest = lines.slice(at + 1);
  const start = rest.findIndex((l) => l !== "");
  const end = start === -1 ? -1 : rest.indexOf("", start);
  const detail = start === -1 ? "" : rest.slice(start, end === -1 ? undefined : end).join(" ");
  return [lines[at], detail].filter(Boolean).join(" — ").slice(0, 400);
}

function recordInit(dir: string, fingerprint: string, r: RunResult): void {
  // mark done even on non-zero: a failed init won't succeed on retry until the
  // module calls or provider requirements change, and we don't want to re-run
  // it for every scanner call.
  initedDirs.set(dir, fingerprint);
  // even a failed init may have installed some modules before it stopped
  noteModulesFetched(dir);
  if (r.status !== 0 && !r.missing) {
    initFailedDirs.set(dir, initErrorOf(r));
    log.info(`» terraform init (for validate) did not complete cleanly — validate may be shallow`);
  } else {
    initFailedDirs.delete(dir);
  }
}

/**
 * The roots under `cwd` whose last `terraform init` failed, with init's error.
 * Their validate is shallow — "Module not installed" is all it can say, and that
 * is dropped as noise — so nothing that leans on validate may count them as
 * checked.
 */
export function initFailures(cwd: string): { root: string; error: string }[] {
  return resolveRoots(cwd).flatMap((r) => {
    const error = initFailedDirs.get(r.absDir);
    return error === undefined ? [] : [{ root: r.relDir || ".", error }];
  });
}

/** {@link initFailures}, the roots only. */
export function initFailedRoots(cwd: string): string[] {
  return initFailures(cwd).map((f) => f.root);
}

/**
 * `initRoots`, queued and awaited — the ONE step in a scan that writes into the
 * tree being scanned (`.terraform/modules`, `.terraform.lock.hcl`).
 *
 * It is awaited before any scanner starts so
 * that the parallel phase reads a tree in exactly the state the old sequential
 * order produced. Racing init against trivy/checkov would let them read a
 * half-populated module directory, and this product hashes findings into ids —
 * a finding that appears or vanishes with download timing is a flapping gate,
 * not a speedup.
 */
async function primeTerraformInit(
  roots: ResolvedRoot[],
  extraEnv?: Record<string, string>,
  snap: TreeSnapshot = new TreeSnapshot(),
  upgrade = false,
): Promise<void> {
  // one init at a time across concurrent scans (a review scans its base and
  // head together): they share the provider plugin cache, which Terraform does
  // not make safe for concurrent writers.
  const mine = initQueue.then(() => initRoots(roots, extraEnv, snap, upgrade));
  initQueue = mine.catch(() => {});
  return mine;
}

let initQueue: Promise<void> = Promise.resolve();

/**
 * Run `terraform init -backend=false` once per root so `terraform validate` has
 * provider schemas to check against. Without init, validate only emits "missing
 * required provider" — which VALIDATE_NOISE drops — so it was effectively inert.
 * `-backend=false` avoids needing real backend credentials; `-input=false` keeps
 * it non-interactive. Network-dependent and best-effort: if it fails (offline,
 * private module, etc.) validate still runs, just shallow. `extraEnv` carries
 * the optional module-fetch credential so a private cross-repo `git::` module
 * resolves. `upgrade` adds `-upgrade` (see `initUpgradeFor`): UpdateDependencies edits version
 * constraints, and an init that keeps the lock file proves the bump against the old versions.
 */
async function initRoots(
  roots: ResolvedRoot[],
  extraEnv: Record<string, string> | undefined,
  snap: TreeSnapshot,
  upgrade: boolean,
): Promise<void> {
  // init downloads and installs the providers the tree names, and validate then
  // executes them; on an untrusted tree neither runs (see treeTrust.ts).
  if (untrustedTreeReason() !== undefined) return;
  const pending: PendingInit[] = [];
  for (const root of roots) {
    // an init that kept the lock is not one that upgraded: the two never stand in for each other
    const fingerprint = (upgrade ? "upgrade\n" : "") + initFingerprint(root.absDir, snap);
    if (initedDirs.get(root.absDir) === fingerprint) {
      // a tool took this root's init output out of the checkout: it goes back in
      // place of an init, unless the lock file was edited since
      if (!hasStashedInit(root.absDir) || restoreStashedInit(root.absDir)) continue;
    }
    // the root was never initialised, or its configuration changed: init it, and
    // what a tool set aside for the old configuration is stale
    dropStashedInit(root.absDir);
    const lock = readTextCapped(join(root.absDir, ".terraform.lock.hcl")) ?? "";
    const asked = initFingerprint(root.absDir, snap, false);
    pending.push({ root, fingerprint, signature: `${asked}\n${lock}` });
  }
  const limit = initConcurrency();
  // Terraform does not promise a provider plugin cache is safe for concurrent
  // writers, so the first root of each distinct provider and module set inits
  // alone (it fills the cache); the rest of that set only read from it and run
  // `limit` at a time. With a limit of 1 every root runs alone, in order.
  const seen = new Set<string>();
  const warm: PendingInit[] = [];
  const rest: PendingInit[] = [];
  for (const p of pending) {
    if (limit === 1 || !seen.has(p.signature)) warm.push(p);
    else rest.push(p);
    seen.add(p.signature);
  }
  const results = new Map<PendingInit, RunResult>();
  const initOne = async (p: PendingInit): Promise<void> => {
    results.set(
      p,
      await runTfAsync(
        ["init", "-backend=false", "-input=false", "-no-color", ...(upgrade ? ["-upgrade"] : [])],
        p.root.absDir,
        initEnv(extraEnv),
      ),
    );
  };
  await mapWithConcurrency(warm, 1, initOne);
  await mapWithConcurrency(rest, limit, initOne);
  // recorded (and logged) in root order, whatever order the inits finished in
  for (const p of pending) {
    const r = results.get(p);
    if (r) recordInit(p.root.absDir, p.fingerprint, r);
  }
}

type PendingInit = { root: ResolvedRoot; fingerprint: string; signature: string };

const DEFAULT_INIT_CONCURRENCY = 3;
const MAX_INIT_CONCURRENCY = 8;

/**
 * How many `terraform init`s may run at once: `ARKWARDEN_INIT_CONCURRENCY`
 * (1 restores the old one-at-a-time order), else 3. Anything that is not a
 * positive integer falls back to the default; the ceiling keeps a typo from
 * fanning out a download per root.
 */
export function initConcurrency(env: NodeJS.ProcessEnv = liveEnv()): number {
  const raw = env.ARKWARDEN_INIT_CONCURRENCY?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_INIT_CONCURRENCY;
  const n = Number(raw);
  return n >= 1 ? Math.min(n, MAX_INIT_CONCURRENCY) : DEFAULT_INIT_CONCURRENCY;
}

// --- terraform fmt -------------------------------------------------------

/** shape a `terraform fmt` result into an outcome. */
function fmtOutcome(r: RunResult, cwd: string): ScannerOutcome {
  if (r.missing) return skipped("terraform-fmt", "terraform (or tofu) not installed");
  // exit 0 = all formatted; exit 3 = files need formatting (lists them on stdout);
  // other non-zero = real error (e.g. parse failure) — surface nothing, validate covers it.
  if (r.status === 0) return { source: "terraform-fmt", ran: true, concerns: [] };
  return {
    source: "terraform-fmt",
    ran: true,
    concerns: parseFmtOutput(r.stdout, cwd),
  };
}

/**
 * `terraform` when installed, else `tofu` — OpenTofu-only runners keep fmt
 * coverage (identical CLI surface; the source label stays "terraform-fmt" so
 * rule ids and content hashes never fork on the binary name).
 *
 * Safe to run alongside `terraform init`: `fmt -recursive` skips dot-directories,
 * so it never reads the `.terraform/` tree init is writing (verified against the
 * installed CLI — an unformatted file planted under `.terraform/` is not reported).
 */
export async function scanFmt(cwd: string): Promise<ScannerOutcome> {
  return fmtOutcome(await runTfAsync(["fmt", "-check", "-recursive", "-list=true"], cwd), cwd);
}

/** `terraform fmt -check -list=true` prints one unformatted file path per line. */
export function parseFmtOutput(stdout: string, cwd = ""): Concern[] {
  const files = stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return files.map<Concern>((raw) =>
    buildConcern({
      source: "terraform-fmt",
      rule: "unformatted",
      file: toRepoRelative(raw, cwd),
      line: null,
      severity: "low",
      category: "style",
      evidence: "File does not match `terraform fmt` canonical style.",
      remediation_hint: "Run `terraform fmt` to apply canonical formatting.",
    }),
  );
}

// --- terraform validate ---------------------------------------------------

// diagnostics that are environmental (the dir isn't initialized, or a provider
// plugin failed to install/launch) rather than a real best-practice issue.
// dropped so a scan can't emit false positives from toolchain hiccups — e.g.
// after `terraform init` (Bug 3), a crashed provider plugin surfaces as
// "Failed to load plugin schemas", which is noise, not a defect in the HCL.
const VALIDATE_NOISE = [
  "terraform init",
  "missing required provider",
  "module not installed",
  "module is not yet installed",
  "required plugins are not installed",
  "uninitialized",
  "failed to load plugin",
  "plugin did not respond",
  "could not load plugin",
];

/**
 * A local module source that resolves to no Terraform configuration, for every
 * call the root reaches. Validate would report it only as "Module not
 * installed", which is dropped as noise because an init that failed for an
 * environmental reason says the same; a local source involves no environment.
 */
function missingLocalModules(root: ResolvedRoot, snap: TreeSnapshot): Concern[] {
  return localModuleClosure(root.absDir, snap)
    .calls.filter((call) => !call.exists)
    .map((call) => {
      const file = posix.normalize(relative(root.absDir, call.file).replace(/\\/g, "/"));
      const target = posix.normalize(
        `${root.relDir || "."}/${relative(root.absDir, call.dir).replace(/\\/g, "/")}`,
      );
      return rebaseConcern(
        buildConcern({
          source: "terraform-validate",
          rule: "Unreadable module directory",
          file,
          line: call.line,
          severity: "high",
          category: "correctness",
          evidence:
            `module "${call.name}" has source "${call.source}", which resolves to ${target} — ` +
            "no Terraform configuration there.",
          remediation_hint:
            "A local module source is relative to the directory of the file that declares the " +
            "call: from env/dev, a module at modules/s3 is `../../modules/s3`.",
        }),
        root.relDir,
      );
    });
}

/** aggregate per-root validate outcomes. */
function validateOutcome(outcomes: ScannerOutcome[]): ScannerOutcome {
  const concerns: Concern[] = [];
  let anyRan = false;
  let sawMissing = false;
  let firstFailure: string | undefined;
  let unvalidated = 0;
  for (const outcome of outcomes) {
    unvalidated += outcome.unvalidated ?? 0;
    if (outcome.ran) {
      anyRan = true;
      concerns.push(...outcome.concerns);
    } else if (outcome.skipped_reason?.includes("not installed")) {
      sawMissing = true;
    } else {
      firstFailure ??= outcome.skipped_reason;
    }
  }
  if (!anyRan) {
    return sawMissing
      ? skipped("terraform-validate", "terraform not installed")
      : {
          ...skipped(
            "terraform-validate",
            firstFailure ?? "could not parse `terraform validate -json` output",
          ),
          unvalidated,
        };
  }
  return {
    source: "terraform-validate",
    ran: true,
    concerns: dedupe(concerns),
    unvalidated,
  };
}

/**
 * Per-root `validate` only — `terraform init` is NOT run here, because
 * `primeTerraformInit` has already done it for every root before the parallel
 * phase starts. Read-only from here, so the roots run concurrently.
 */
async function validateRoots(
  roots: ResolvedRoot[],
  snap: TreeSnapshot = new TreeSnapshot(),
): Promise<ScannerOutcome> {
  if (untrustedTreeReason() !== undefined) {
    // `unvalidated` is what makes the validate tool fail closed: a root that was
    // never validated is unknown, not clean.
    return {
      ...skipped("terraform-validate", notRunReason("`terraform validate`")),
      unvalidated: Math.max(roots.length, 1),
    };
  }
  const outcomes = await mapWithConcurrency(roots, 4, async (root) => {
    const r = await runTfAsync(["validate", "-json"], root.absDir);
    if (r.missing) return skipped("terraform-validate", "terraform (or tofu) not installed");
    // A validate that timed out or was killed (out of memory, a signal) prints
    // nothing, and an empty document parses as `{}`: no diagnostics, so the root
    // would read as valid. A process that failed without a report validated nothing.
    if (r.status !== 0 && r.stdout.trim() === "") {
      const why = r.stderr.trim().split(/\r?\n/).at(-1)?.trim().slice(0, 200) || "no output";
      return {
        ...skipped(
          "terraform-validate",
          `terraform validate exited ${r.status} without a report: ${why}`,
        ),
        unvalidated: 1,
      };
    }
    try {
      const concerns = [
        ...missingLocalModules(root, snap),
        ...parseValidateOutput(r.stdout, root.absDir).map((c) => rebaseConcern(c, root.relDir)),
      ];
      return { source: "terraform-validate" as const, ran: true, concerns };
    } catch {
      // terraform ran but emitted output we couldn't parse — a real CLI-level
      // failure (corrupted .terraform, a crash, an ancient terraform without
      // `-json`), NOT a clean tree. Flag it as unvalidated so the tool fails
      // closed rather than reporting this root as passing.
      return {
        ...skipped("terraform-validate", "could not parse `terraform validate -json` output"),
        unvalidated: 1,
      };
    }
  });
  return validateOutcome(outcomes);
}

/**
 * Run `terraform validate` across EVERY root and aggregate. `validate` is the
 * one scanner that's per-root (fmt/tflint/trivy/checkov are recursive over the
 * whole tree), so a multi-root repo only catches subdir-root validate errors
 * when we visit each root. Inits first, through the same queue a scan uses.
 */
export async function scanValidate(
  cwd: string,
  extraEnv?: Record<string, string>,
  upgradeInit = false,
): Promise<ScannerOutcome> {
  const snap = new TreeSnapshot();
  const roots = resolveRoots(cwd, snap);
  await primeTerraformInit(roots, extraEnv, snap, upgradeInit);
  return validateRoots(roots, snap);
}

/** parse `terraform validate -json`; keeps real errors, drops uninitialized-dir noise. */
export function parseValidateOutput(stdout: string, cwd = ""): Concern[] {
  const parsed = parseScannerJson(ValidateOutput, stdout, "terraform validate");
  const diags = (parsed.diagnostics ?? []).filter((d) => d.severity === "error");
  const concerns: Concern[] = [];
  for (const d of diags) {
    const text = `${d.summary ?? ""} ${d.detail ?? ""}`.toLowerCase();
    if (VALIDATE_NOISE.some((n) => text.includes(n))) continue;
    concerns.push(
      buildConcern({
        source: "terraform-validate",
        rule: d.summary ?? "error",
        file: toRepoRelative(d.range?.filename, cwd),
        line: d.range?.start?.line ?? null,
        severity: "high",
        category: "correctness",
        evidence: [d.summary, d.detail].filter(Boolean).join(" — "),
        remediation_hint: null,
      }),
    );
  }
  return concerns;
}

const ValidateDiagnostic = type({
  "severity?": "string",
  "summary?": "string",
  "detail?": "string",
  "range?": { "filename?": "string", "start?": { "line?": "number" } },
});
const ValidateOutput = type({
  "diagnostics?": ValidateDiagnostic.array().or("null"),
});

// --- provider-version awareness ------------------------------------

export interface ProviderRequirement {
  /** local name, e.g. `aws`. */
  name: string;
  /** registry source, e.g. `hashicorp/aws`, or null (legacy string form). */
  source: string | null;
  /** raw version constraint, e.g. `~> 5.0`, or null when unconstrained. */
  version: string | null;
  /** the pinned MAJOR (the lower-bound major of the constraint) — the number a
   * fix must target, since argument schemas differ across provider majors. */
  major: number | null;
}

/** the lower-bound major version from a constraint string (`~> 5.0` → 5,
 * `>= 3.1, < 4.0` → 3, `5` → 5). null when no number is present. */
function majorOf(version: string | null): number | null {
  if (!version) return null;
  const m = version.match(/(\d+)\s*\.\s*\d+/) ?? version.match(/(\d+)/);
  return m ? Number(m[1]) : null;
}

/**
 * Parse every `required_providers { … }` block in some HCL text into the pinned
 * provider requirements. Handles the modern object form
 * (`aws = { source = "hashicorp/aws", version = "~> 5.0" }`) and the legacy
 * string form (`aws = "~> 5.0"`). A repo's "correct" fix depends on the provider
 * MAJOR — argument names and valid blocks differ across AWS/Azure majors — so
 * surfacing the pinned major lets a fix target the right schema instead of
 * breaking `plan`. Brace-matched (not a fragile single regex) so nested objects
 * don't confuse it. First declaration of a name wins (dedup across files).
 *
 * The block header is matched as a BLOCK, not as a substring. A plain
 * `indexOf("required_providers")` also hit the word in a comment or a string —
 * and then brace-matched from the next `{` ANYWHERE in the file, which is
 * whatever block happened to come after. `fixtures/terraform-bad` says
 * "missing required_providers (tflint)" in a header comment and was parsed as
 * declaring providers named `bucket` and `acl`, read out of an
 * `aws_s3_bucket` resource twenty lines below. Every consumer inherited that:
 * the `unpinned-provider-version` rule, `terraform_version_currency` (which
 * would go on to look `bucket` up in the registry) and the standards report,
 * which is where it was finally noticed because it is the first surface that
 * shows a positive COUNT rather than acting on each row.
 */
const REQUIRED_PROVIDERS_BLOCK = /(?:^|[\s{])required_providers[\s]*\{/g;

/** true when `index` sits after a `#` or `//` on its own line. */
function inLineComment(hcl: string, index: number): boolean {
  const lineStart = hcl.lastIndexOf("\n", index) + 1;
  const before = hcl.slice(lineStart, index);
  return before.includes("#") || before.includes("//");
}

export function parseRequiredProviders(hcl: string): ProviderRequirement[] {
  const out: ProviderRequirement[] = [];
  const seen = new Set<string>();
  const header = new RegExp(REQUIRED_PROVIDERS_BLOCK);
  let match: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
  while ((match = header.exec(hcl)) !== null) {
    const idx = match.index;
    if (inLineComment(hcl, idx)) continue;
    // the brace this header itself opens — the last char of the match.
    const braceStart = header.lastIndex - 1;
    let depth = 0;
    let end = -1;
    for (let i = braceStart; i < hcl.length; i++) {
      if (hcl[i] === "{") depth++;
      else if (hcl[i] === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) break;
    const body = hcl.slice(braceStart + 1, end);
    header.lastIndex = end + 1;

    // object form: name = { source = "…", version = "…" }
    const objRe = /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*\{([^}]*)\}/g;
    let m: RegExpExecArray | null;
    // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
    while ((m = objRe.exec(body)) !== null) {
      // destructure with defaults — `name` is a required group, `inner` is `[^}]*`
      // (may be empty); the "" defaults only stand in for a non-match that can't happen.
      const [, name = "", inner = ""] = m;
      if (seen.has(name)) continue;
      seen.add(name);
      const source = inner.match(/source\s*=\s*"([^"]+)"/)?.[1] ?? null;
      const version = inner.match(/version\s*=\s*"([^"]+)"/)?.[1] ?? null;
      out.push({ name, source, version, major: majorOf(version) });
    }
    // legacy string form: name = "version" — run on the body with object blocks
    // stripped so an object's inner `source =`/`version =` lines aren't matched.
    const bodyNoObjects = body.replace(/([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*\{[^}]*\}/g, "");
    const strRe = /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*"([^"]+)"/g;
    // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
    while ((m = strRe.exec(bodyNoObjects)) !== null) {
      const [, name = "", version = ""] = m;
      if (seen.has(name)) continue;
      seen.add(name);
      out.push({ name, source: null, version, major: majorOf(version) });
    }
  }
  return out;
}

/** read the repo's `*.tf` files (recursively — root + subdir roots + nested
 * modules) and parse their pinned provider requirements (best-effort; an
 * unreadable tree yields none). First declaration of a provider wins. */
export function collectProviderRequirements(cwd: string): ProviderRequirement[] {
  let text = "";
  for (const f of walkTfFiles(cwd)) {
    // byte-capped per file and in aggregate: a hostile repo with one multi-GB
    // `.tf` would otherwise OOM the run near V8's string limit.
    if (text.length >= MAX_TF_TOTAL_BYTES) break;
    const t = readTextCapped(join(cwd, f));
    if (t !== null) text += `${t}\n`;
  }
  return parseRequiredProviders(text);
}

// --- argument-vs-schema validation ------------------------------

/** the top-level arguments of a single `resource` block. */
export interface ResourceArguments {
  resourceType: string;
  /** the resource's local name (`resource "aws_s3_bucket" "<name>"`). */
  name: string;
  /** top-level attribute + nested-block names (meta-arguments excluded). */
  args: string[];
}

// Terraform meta-arguments are valid on EVERY resource and never appear in a
// provider's schema — exclude them so they're not flagged as unknown. `dynamic`
// is handled specially (its quoted label is the real block name).
const RESOURCE_META_ARGUMENTS: ReadonlySet<string> = new Set([
  "count",
  "for_each",
  "provider",
  "depends_on",
  "lifecycle",
  "provisioner",
  "connection",
]);

/**
 * Parse every `resource "<type>" "<name>" { … }` block's TOP-LEVEL argument
 * names (attributes assigned with `=` and nested block labels) from some HCL.
 * Conservative by design — it skips `"…"` strings and `#`/`//` line comments so
 * an interpolation's braces or a commented line can't corrupt the brace depth or
 * fabricate an argument, and only reports depth-0 names. A `dynamic "x"` block
 * contributes `x` (the generated block type). Used to cross-check written
 * arguments against the installed provider schema; pure.
 */
export function parseResourceArguments(hcl: string): ResourceArguments[] {
  const out: ResourceArguments[] = [];
  const re = new RegExp(RESOURCE_HEADER, "g");
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
  while ((m = re.exec(hcl)) !== null) {
    const resourceType = unquoteLabel(m[1] ?? "");
    const name = unquoteLabel(m[2] ?? "");
    const braceStart = hcl.indexOf("{", m.index);
    if (braceStart === -1) break;
    const body = matchBraceBody(hcl, braceStart);
    if (!body) break;
    re.lastIndex = body.end + 1;
    out.push({ resourceType, name, args: topLevelArgNames(body.text) });
  }
  return out;
}

/** extract the depth-0 argument names from a resource block body (string-,
 * comment-, and heredoc-aware), excluding meta-arguments. */
function topLevelArgNames(body: string): string[] {
  const names = new Set<string>();
  let depth = 0;
  let atStmtStart = true;
  for (let i = 0; i < body.length; i++) {
    const span = skipNonCode(body, i);
    if (span) {
      i = span.end;
      // a comment/heredoc ends a line (next token is a fresh statement); a
      // string ends mid-line (still inside the current statement).
      atStmtStart = span.endsLine;
      continue;
    }
    const ch = body[i]!;
    if (ch === "{") {
      depth++;
      atStmtStart = false;
      continue;
    }
    if (ch === "}") {
      depth--;
      atStmtStart = false;
      continue;
    }
    if (ch === "\n") {
      atStmtStart = true;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") continue;
    // a non-space char that starts a statement at depth 0 → read an identifier.
    if (depth === 0 && atStmtStart && /[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < body.length && /[A-Za-z0-9_-]/.test(body[j]!)) j++;
      const ident = body.slice(i, j);
      // skip whitespace after the identifier to classify it.
      let k = j;
      while (k < body.length && (body[k] === " " || body[k] === "\t")) k++;
      const next = body[k];
      if (next === "=" && body[k + 1] !== "=") {
        // attribute assignment: `name = …`
        if (!RESOURCE_META_ARGUMENTS.has(ident)) names.add(ident);
      } else if (next === "{") {
        // nested block: `name { … }`
        if (!RESOURCE_META_ARGUMENTS.has(ident)) names.add(ident);
      } else if (next === '"') {
        // labeled block: `dynamic "x" {` → the generated block is `x`;
        // other labeled blocks (`provisioner "remote-exec"`) are meta.
        if (ident === "dynamic") {
          const labelEnd = body.indexOf('"', k + 1);
          if (labelEnd !== -1) names.add(body.slice(k + 1, labelEnd));
        }
      }
      i = j - 1;
      atStmtStart = false;
      continue;
    }
    atStmtStart = false;
  }
  return [...names];
}

export interface UnknownArgument {
  resource_type: string;
  /** the resource's local name. */
  name: string;
  /** repo-relative file the resource is declared in. */
  file: string;
  /** the argument names not present in the installed provider's schema. */
  unknown: string[];
}

/**
 * Cross-check every resource's written arguments against the
 * INSTALLED provider's schema, so an argument that's invalid for the pinned
 * provider major (a "correct" fix for the wrong version) is caught at validate
 * time, not as a later `plan` failure. Degrades green: returns
 * `{ checked: false }` when the schema is unavailable (terraform not installed /
 * dir not init-ed). A resource type absent from the schema is skipped (can't
 * judge), never flagged.
 */
export function checkArgumentsAgainstSchema(cwd: string): {
  checked: boolean;
  unknown_arguments: UnknownArgument[];
} {
  const schema = loadProvidersSchema(cwd);
  if (!schema) return { checked: false, unknown_arguments: [] };
  const out: UnknownArgument[] = [];
  for (const f of walkTfFiles(cwd)) {
    const text = readTextCapped(join(cwd, f));
    if (text === null) continue;
    for (const block of parseResourceArguments(text)) {
      const verdict = unknownArgsForResource(schema, block.resourceType, block.args);
      if (!verdict.unknownResourceType && verdict.unknown.length > 0) {
        out.push({
          resource_type: block.resourceType,
          name: block.name,
          file: f,
          unknown: verdict.unknown,
        });
      }
    }
  }
  return { checked: true, unknown_arguments: out };
}

/** A parsed resource block plus the file it came from. `parseResourceArguments`
 *  works on one file's text and so cannot carry a location; the transform-pack
 *  matcher needs one to tell the agent WHERE to edit. */
export interface LocatedResource extends ResourceArguments {
  /** repo-relative file the resource is declared in. */
  file: string;
}

/** Every `resource` block under `cwd`, with its file. Best-effort in the same
 *  way as `collectProviderRequirements` — an unreadable file is skipped rather
 *  than failing the walk. */
export function collectResourceArguments(cwd: string): LocatedResource[] {
  const out: LocatedResource[] = [];
  for (const f of walkTfFiles(cwd)) {
    const text = readTextCapped(join(cwd, f));
    if (text === null) continue;
    for (const block of parseResourceArguments(text)) out.push({ ...block, file: f });
  }
  return out;
}

// --- egress ---------------------------------------------------------------

/** The integrity probe's spawn under `tool`'s egress policy. `--version` needs
 * no network, so under deny it runs in the namespace whenever the host has one. */
function probeUnder(tool: string, egress: Record<string, string> | null) {
  return (args: string[]) => ({
    ...scannerSpawn(tool, args, egress, false),
    env: egress ?? undefined,
  });
}

/** An operator `allow=` host is admitted for EVERY denied tool (private mirrors,
 * a ruleset's API endpoints), so while one is configured no denied tool can be
 * cut off from the network without breaking that promise. */
function operatorHostsAdmitted(network: ToolsNetworkDirective | undefined): boolean {
  return (network?.extraAllowedHosts.length ?? 0) > 0;
}

// --- tflint ---------------------------------------------------------------

function tflintSeverity(s: string | undefined): Severity {
  switch ((s ?? "").toLowerCase()) {
    case "error":
      return "high";
    case "warning":
      return "medium";
    default:
      return "low";
  }
}

// dirs we've already attempted `tflint --init` in, so repeated scans don't re-init.
const tflintInitedDirs = new Set<string>();

/**
 * Install tflint's provider ruleset plugins via `tflint --init` when the dir has
 * a `.tflint.hcl` declaring them. Core `tflint --recursive` runs only the
 * built-in rules; the high-value provider rules (deprecated args, invalid
 * instance types, missing-tag policies, etc.) live in the aws/azurerm/google
 * plugins, which must be installed first. Opt-in by design — we only init when
 * the repo ships a `.tflint.hcl`, so we don't force AWS rules onto an Azure/GCP
 * repo. Best-effort and network-dependent: a failed init just leaves tflint
 * running its core rules, exactly as before.
 */
async function ensureTflintInit(cwd: string, extraEnv?: Record<string, string>): Promise<void> {
  if (tflintInitedDirs.has(cwd)) return;
  // mark first: a failed init won't succeed on retry within the same run, and
  // we don't want to re-attempt the network fetch on every scanner call.
  tflintInitedDirs.add(cwd);
  if (!existsSync(join(cwd, ".tflint.hcl"))) return;
  // `.tflint.hcl` names the plugin binaries `--init` installs and tflint then
  // runs, and on an untrusted tree its author chose them.
  if (untrustedTreeReason() !== undefined) {
    log.info(
      "» tflint --init not run: the tree is untrusted, so its ruleset plugins are not installed",
    );
    return;
  }
  // The tree's `.tflint.hcl` names the plugin binaries `--init` downloads and tflint then
  // starts, and on a trusted tree the agent may have written it: the download and the
  // plugins run where the agent's shell runs (its allow-list admits GitHub's release
  // hosts), or not at all.
  const route = treeToolRoute();
  if (route === "refused") {
    log.info("» tflint --init not run: no sandbox on this runner, so no plugin is installed");
    return;
  }
  if (route === "sandbox") {
    const r = await runTreeToolSandboxed(
      "tflint",
      ["--init"],
      cwd,
      undefined,
      "shell",
      SUBPROCESS_TIMEOUT_MS,
    );
    if (r.status !== 0 && !r.missing) {
      log.info(
        "» tflint --init did not complete cleanly — provider ruleset plugins may be unavailable",
      );
    }
    return;
  }
  // under egress denial the overlay still admits GitHub's release hosts, so
  // ruleset plugins install; everything else dies at the blackhole proxy. The
  // fetch needs a route, so it never runs in the namespace — which is what makes
  // a denied tflint `partial` whenever the repo ships a `.tflint.hcl`.
  const init = scannerSpawn("tflint", ["--init"], extraEnv ?? null, true);
  const r = await runAsync(init.cmd, init.args, cwd, extraEnv);
  if (r.status !== 0 && !r.missing) {
    log.info(
      "» tflint --init did not complete cleanly — provider ruleset plugins may be unavailable",
    );
  }
}

/** shape a tflint result into an outcome. */
/**
 * A scanner that exited non-zero with nothing on stdout produced no report — it
 * crashed, timed out or was killed. The JSON parsers read empty stdout as `{}`,
 * so without this check the run would record a clean scan it never did.
 */
/** Why a scanner's report could not be read. The scanner then counts as not
 *  run, so the reason must say more than "could not parse". */
function unparsedReason(tool: "tflint" | "trivy" | "checkov", error: unknown): string {
  const why = errorMessage(error).slice(0, 200);
  return `could not parse ${tool} json output: ${why}`;
}

function noReport(tool: "tflint" | "trivy" | "checkov", r: RunResult): ScannerOutcome | null {
  if (r.status === 0 || r.stdout.trim() !== "") return null;
  const why = r.stderr.trim().split(/\r?\n/).at(-1)?.trim().slice(0, 200) || "no output";
  return skipped(tool, `${tool} exited ${r.status} without a report: ${why}`);
}

function tflintOutcome(r: RunResult, cwd: string, egress: unknown): ScannerOutcome {
  if (r.missing) return skipped("tflint", "tflint not installed");
  const crashed = noReport("tflint", r);
  if (crashed) return crashed;
  try {
    const concerns = parseTflintOutput(r.stdout, cwd);
    const errors = tflintErrors(r.stdout);
    return {
      source: "tflint",
      ran: true,
      concerns,
      ...(errors.length ? { partial: [readErrors("tflint", errors)] } : {}),
      ...(egress ? { egress_isolation: egressIsolationOf("tflint") } : {}),
    };
  } catch (error) {
    return skipped("tflint", unparsedReason("tflint", error));
  }
}

const TFLINT_SCAN_ARGS = ["--format", "json", "--recursive"];

const UNTRUSTED_TFLINT_CONFIG = "# engine-owned: the checked-out tree's .tflint.hcl is not read\n";

export interface UntrustedTflintSetup extends Disposable {
  config: string;
  pluginDir: string;
  /** whether the config and plugin dir are still exactly what was written. */
  intact(): boolean;
}

const dataDirWritable = (): boolean => {
  try {
    accessSync(ARKWARDEN_DATA_DIR, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
};

/** where an untrusted scan's tflint files go: the engine's private data dir the
 *  sandbox fences. The dir is otherwise only made for Codex auth, so it is
 *  made here when missing: a fork-PR review with no Codex run would find none,
 *  and tflint would never run on it. Undefined when it cannot be made (not CI,
 *  or no passwordless sudo): the temp dir is reachable by the agent, so tflint
 *  is then not run on an untrusted tree. */
function untrustedTflintBase(): string | undefined {
  if (!isCiRun()) return undefined;
  if (dataDirWritable()) return ARKWARDEN_DATA_DIR;
  try {
    bootstrapArkwardenDataDir();
  } catch (error) {
    log.info(
      `» could not make ${ARKWARDEN_DATA_DIR} for the untrusted-tree scanners: ${errorMessage(error)}`,
    );
    return undefined;
  }
  return dataDirWritable() ? ARKWARDEN_DATA_DIR : undefined;
}

const isPlainEntry = (path: string, kind: "dir" | "file"): boolean => {
  const st = lstatSync(path);
  return !st.isSymbolicLink() && (kind === "dir" ? st.isDirectory() : st.isFile());
};

/**
 * What tflint runs with on an untrusted tree. The repository's own
 * `.tflint.hcl` names plugins (and a plugin directory) that tflint loads and
 * executes, and `--init` being skipped does not stop that: a binary already in
 * the plugin dir, or one the config points at, still runs. So the scan reads
 * an engine-owned config with no `plugin` blocks (`--config` replaces the
 * per-directory files under `--recursive` too) and an empty engine-owned plugin
 * directory, leaving only tflint's built-in rules.
 *
 * Both are made fresh for each scan (never cached across scans, which the agent
 * could tamper with in between) and removed when the returned setup is
 * disposed. `intact()` is checked right before the spawn. Undefined when the
 * files cannot be made, and the caller then reports tflint as not run.
 */
export function untrustedTflintSetup(): UntrustedTflintSetup | undefined {
  const base = untrustedTflintBase();
  if (base === undefined) return undefined;
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(base, "iw-tflint-"));
    chmodSync(dir, 0o700);
    const root = dir;
    const pluginDir = join(root, "plugins");
    mkdirSync(pluginDir, { mode: 0o700 });
    const config = join(root, "tflint.hcl");
    writeFileSync(config, UNTRUSTED_TFLINT_CONFIG, { mode: 0o600 });
    return {
      config,
      pluginDir,
      intact: () => {
        try {
          return (
            isPlainEntry(root, "dir") &&
            isPlainEntry(pluginDir, "dir") &&
            isPlainEntry(config, "file") &&
            readdirSync(pluginDir).length === 0 &&
            readFileSync(config, "utf8") === UNTRUSTED_TFLINT_CONFIG
          );
        } catch {
          return false;
        }
      },
      [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
    };
  } catch {
    if (dir) rmSync(dir, { recursive: true, force: true });
    return undefined;
  }
}

/** An engine-owned directory a scanner run on an untrusted tree reads its config from. */
interface UntrustedScannerDir extends Disposable {
  dir: string;
  /** absolute path of one of the files written into the directory. */
  file(name: string): string;
  /** whether the directory still holds exactly what was written, and none of the names it must not. */
  intact(): boolean;
}

/**
 * A fresh private directory in the engine's fenced data dir, holding the given
 * files, for a scanner that would otherwise read its configuration from the
 * checked-out tree. Checkov imports Python from the `external-checks-dir` of a
 * `.checkov.yaml` it finds, and trivy takes custom check directories and
 * ignore rules from `trivy.yaml` and `.trivyignore`: on a tree an outsider
 * wrote each of those is code execution or a way to hide a finding.
 *
 * `absent` names files that must not appear in the directory (checkov looks for
 * its config in its working directory). Made fresh for each scan and removed on
 * dispose. Undefined when it cannot be made, and the caller reports the scanner
 * as not run.
 */
function untrustedScannerDir(
  prefix: string,
  files: Readonly<Record<string, string>> = {},
  absent: readonly string[] = [],
): UntrustedScannerDir | undefined {
  const base = untrustedTflintBase();
  if (base === undefined) return undefined;
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(base, prefix));
    chmodSync(dir, 0o700);
    const root = dir;
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(root, name), text, { mode: 0o600 });
    }
    return {
      dir: root,
      file: (name) => join(root, name),
      intact: () => {
        try {
          return (
            isPlainEntry(root, "dir") &&
            Object.entries(files).every(
              ([name, text]) =>
                isPlainEntry(join(root, name), "file") &&
                readFileSync(join(root, name), "utf8") === text,
            ) &&
            !readdirSync(root).some((name) => absent.includes(name))
          );
        } catch {
          return false;
        }
      },
      [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
    };
  } catch {
    if (dir) rmSync(dir, { recursive: true, force: true });
    return undefined;
  }
}

/** the sentence for a scanner that was not run because its engine-owned config could not be set up. */
function notRunUnsafeConfig(tool: "trivy" | "checkov", what: string): ScannerOutcome {
  return skipped(
    tool,
    `not run: ${tool} reads ${what} from the checked-out tree, which is untrusted (${
      untrustedTreeReason() ?? "unknown origin"
    }), and the Action-owned config it runs with could not be set up here. This is neither a pass nor a failure.`,
  );
}

/** the outcome for a scanner whose engine-owned config no longer matches what was written. */
function notRunChangedConfig(tool: "trivy" | "checkov"): ScannerOutcome {
  log.info(`» ${tool} not run: its engine-owned config was changed before the scan`);
  return skipped(
    tool,
    `not run: ${tool}'s Action-owned config was changed before the scan; this is neither a pass nor a failure.`,
  );
}

const UNTRUSTED_TRIVY_FILES = {
  "trivy.yaml": "# engine-owned: the checked-out tree's trivy.yaml is not read\n",
  trivyignore: "# engine-owned: the checked-out tree's .trivyignore is not read\n",
} as const;

/** checkov reads its config from the scanned directory, then its working directory. */
const CHECKOV_CONFIG_NAMES = [".checkov.yaml", ".checkov.yml"] as const;

export async function scanTflint(
  cwd: string,
  network?: ToolsNetworkDirective,
): Promise<ScannerOutcome> {
  // The integrity gate THROWS on a known-compromised build, and must keep doing
  // so from inside the parallel phase — `runScanners` lets that rejection
  // propagate rather than folding it into an outcome.
  const egress = egressEnvFor("tflint", network);
  assertToolchainIntegrity("tflint", cwd, probeUnder("tflint", egress));
  // `tflint --init` installs ruleset plugins outside the scanned tree, and is
  // awaited before the scan proper, so it neither races the other scanners nor
  // reorders within this one.
  await ensureTflintInit(cwd, egress ?? undefined);
  let args = TFLINT_SCAN_ARGS;
  let overlay = egress;
  let env: Record<string, string> | undefined = egress ?? undefined;
  const untrusted = untrustedTreeReason() !== undefined;
  using setup = untrusted ? untrustedTflintSetup() : undefined;
  if (untrusted) {
    if (!setup) {
      return skipped("tflint", notRunReason("`tflint`"));
    }
    args = ["--config", setup.config, ...TFLINT_SCAN_ARGS];
    const engineEnv = { TFLINT_PLUGIN_DIR: setup.pluginDir, TFLINT_CONFIG_FILE: setup.config };
    // the overlay decides egress isolation, so only an existing one is extended
    overlay = egress ? { ...egress, ...engineEnv } : null;
    env = { ...egress, ...engineEnv };
  }
  if (!untrusted) {
    // the tree's own `.tflint.hcl` is read, so the plugins it names run: in the sandbox, with no route
    const route = treeToolRoute();
    if (route === "refused") return skipped("tflint", treeToolRefusal("tflint"));
    if (route === "sandbox") {
      const r = await runTreeToolSandboxed(
        "tflint",
        args,
        cwd,
        undefined,
        "none",
        SUBPROCESS_TIMEOUT_MS,
      );
      return tflintOutcome(r, cwd, egress);
    }
  }
  const scan = scannerSpawn("tflint", args, overlay, operatorHostsAdmitted(network));
  // the agent can reach the temp dir: nothing may have been dropped into the
  // plugin dir or changed in the config since they were written
  if (setup && !setup.intact()) {
    log.info("» tflint not run: its engine-owned config or plugin dir was changed before the scan");
    return skipped(
      "tflint",
      "not run: tflint's Action-owned config or plugin dir was changed before the scan; this is neither a pass nor a failure.",
    );
  }
  const r = await runAsync(scan.cmd, scan.args, cwd, env);
  // and nothing may have changed while tflint ran, or what it loaded is unknown
  if (setup && !setup.intact()) {
    log.info(
      "» tflint result discarded: its engine-owned config or plugin dir changed during the scan",
    );
    return skipped(
      "tflint",
      "not run: tflint's Action-owned config or plugin dir changed during the scan, so its result was discarded; this is neither a pass nor a failure.",
    );
  }
  return tflintOutcome(r, cwd, egress);
}

/** parse `tflint --format json` output into concerns. */
export function parseTflintOutput(stdout: string, cwd = ""): Concern[] {
  const parsed = parseScannerJson(TflintOutput, stdout, "tflint");
  return (parsed.issues ?? []).map<Concern>((issue) => {
    const rule = issue.rule?.name ?? "issue";
    return buildConcern({
      source: "tflint",
      rule,
      file: toRepoRelative(issue.range?.filename, cwd),
      line: issue.range?.start?.line ?? null,
      severity: tflintSeverity(issue.rule?.severity),
      category: "style",
      evidence: issue.message ?? rule,
      remediation_hint: issue.rule?.link ?? null,
    });
  });
}

const TflintIssue = type({
  "rule?": { "name?": "string", "severity?": "string", "link?": "string" },
  "message?": "string",
  "range?": { "filename?": "string", "start?": { "line?": "number" } },
});
const TflintOutput = type({
  "issues?": TflintIssue.array().or("null"),
  // what tflint could not do: a config or plugin it could not load, a file it
  // could not read. It exits non-zero with `issues: []` alongside.
  // typed loosely on purpose: a shape drift here must not fail the whole scan
  "errors?": "unknown",
});

/** The errors tflint reported in its JSON output (empty when it reported none). */
function tflintErrors(stdout: string): string[] {
  const parsed = parseScannerJson(TflintOutput, stdout, "tflint");
  if (!Array.isArray(parsed.errors)) return [];
  return parsed.errors.map((e: unknown) => {
    const o = e && typeof e === "object" ? (e as { message?: unknown; summary?: unknown }) : {};
    const text = typeof o.message === "string" ? o.message : o.summary;
    return typeof text === "string" && text !== "" ? text : "unspecified error";
  });
}

/** A scanner's own report that it could not read part of the tree. */
function readErrors(tool: string, what: string[]): { check: string; reason: string } {
  const shown = what.slice(0, 3).map((w) => w.slice(0, 160));
  const more = what.length > shown.length ? ` (and ${what.length - shown.length} more)` : "";
  return {
    check: READ_ERRORS_CHECK,
    reason: `${tool} reported ${what.length} error(s) and did not check what they affect: ${shown.join("; ")}${more}`,
  };
}

// --- trivy ----------------------------------------------------------------

/** shape a trivy result into an outcome. */
function trivyOutcome(r: RunResult, cwd: string, egress: unknown): ScannerOutcome {
  if (r.missing) return skipped("trivy", "trivy not installed");
  const crashed = noReport("trivy", r);
  if (crashed) return crashed;
  try {
    return {
      source: "trivy",
      ran: true,
      concerns: parseTrivyOutput(r.stdout, cwd),
      ...(egress ? { egress_isolation: egressIsolationOf("trivy") } : {}),
    };
  } catch (error) {
    return skipped("trivy", unparsedReason("trivy", error));
  }
}

// tfsec was archived by Aqua and folded into Trivy; `trivy config` is its
// maintained successor with a larger ruleset (the AVD-* checks). `--quiet`
// keeps Trivy's progress chatter off stdout so the JSON parses cleanly.
async function scanTrivy(
  cwd: string,
  layout: TreeLayout,
  scope: readonly string[] | undefined,
  network?: ToolsNetworkDirective,
): Promise<ScannerOutcome> {
  // Supply-chain gate: refuse to execute a known-compromised trivy build
  // (GHSA-69fq-xp46-6x23). Throws — a backdoored scanner is not a 'skip'.
  const egress = egressEnvFor("trivy", network);
  assertToolchainIntegrity("trivy", cwd, probeUnder("trivy", egress));
  // `trivy config` pulls its misconfiguration checks bundle from the registries
  // the overlay admits, so the scan needs a route and a denied trivy stays
  // `partial`.
  // `trivy.yaml` in the working directory names custom check directories, and
  // `.trivyignore` drops findings: on an untrusted tree trivy runs with
  // engine-owned versions of both (an explicit `--config` is read alone).
  const untrusted = untrustedTreeReason() !== undefined;
  using setup = untrusted ? untrustedScannerDir("iw-trivy-", UNTRUSTED_TRIVY_FILES) : undefined;
  if (untrusted && !setup) return notRunUnsafeConfig("trivy", "its config and ignore file");
  const runTrivy = async (args: string[]) => {
    if (setup && !setup.intact()) return notRunChangedConfig("trivy");
    // `--ignorefile` belongs to the `config` subcommand, so both go after it
    const [sub, ...rest] = args;
    const scan = scannerSpawn(
      "trivy",
      setup
        ? [
            sub ?? "config",
            "--config",
            setup.file("trivy.yaml"),
            "--ignorefile",
            setup.file("trivyignore"),
            ...rest,
          ]
        : args,
      egress,
      true,
    );
    return trivyOutcome(await runAsync(scan.cmd, scan.args, cwd, egress ?? undefined), cwd, egress);
  };
  const plan = trivyRuns(layout, scope);
  const [whole, ...perRoot] = plan;
  const outcome = await runTrivy(trivyArgs(whole as TrivyRun));
  if (!outcome.ran) return outcome;
  // a few at a time (see mergeVariableRuns): each run is a few seconds, and the
  // base and head of a review overlap on top of that
  const failedRuns: string[] = [];
  const merged = mergeVariableRuns(outcome.concerns, perRoot, async (run) => {
    const r = await runTrivy(trivyArgs(run));
    if (!r.ran) {
      log.warning(`» trivy with ${run.tfVars.join(", ")} did not run — ${r.skipped_reason}`);
      failedRuns.push(run.tfVars.join(", "));
    }
    return r.ran ? r.concerns : [];
  });
  const concerns = await merged;
  return withVariableRunGap({ ...outcome, concerns }, failedRuns);
}

/**
 * A per-variable-file run that did not run leaves the outcome `ran: true` (the
 * whole-tree run did), but findings that exist only under that file's values are
 * missing. Say so as a coverage gap, so the scanner is not reported as fully
 * read when part of what it should have checked was not. It is reported under
 * the scanner-read-errors check, so the gate counts it as a coverage gap.
 */
export function withVariableRunGap(
  outcome: ScannerOutcome,
  failed: readonly string[],
): ScannerOutcome {
  if (failed.length === 0) return outcome;
  const shown = failed.slice(0, 3).join("; ");
  const more = failed.length > 3 ? ` (and ${failed.length - 3} more)` : "";
  return {
    ...outcome,
    partial: [
      ...(outcome.partial ?? []),
      {
        check: READ_ERRORS_CHECK,
        reason: `did not run with ${failed.length} variable file(s) (${shown}${more}), so findings that exist only under those values are not reported`,
      },
    ],
  };
}

/** One `trivy config` run: the variable files it loads, the directories it skips. */
interface TrivyRun {
  tfVars: string[];
  skipDirs: string[];
  /** a root's run keeps only findings in that root's closure */
  keep?: string[];
}

/**
 * The trivy runs that cover `layout`. trivy evaluates variables from their
 * defaults unless told otherwise, so a value set in a `.tfvars` file is
 * invisible to a plain run, and a file passed to a whole-tree run applies to
 * every root in it. So the whole tree is scanned once without variable files,
 * then each root that has some once per file set, with every other root
 * skipped (a root's own directory alone would lose its `../modules`): its
 * auto-loaded files, then those plus each `-var-file` file in turn, as each
 * `terraform plan` would load them. A tree with a single root loads its
 * auto-loaded files in the whole-tree run.
 */
export function trivyRuns(layout: TreeLayout, scope: readonly string[] | undefined): TrivyRun[] {
  const inScope = (root: RootLayout) => !scope || scope.includes(root.dir);
  const single = layout.roots.length === 1 ? layout.roots[0] : undefined;
  const runs: TrivyRun[] = [
    {
      tfVars: single && inScope(single) ? single.autoVarFiles : [],
      skipDirs: scope ? skipDirsFor(layout.tfDirs, scope) : [],
    },
  ];
  for (const root of layout.roots.filter(inScope)) {
    const sets = [
      ...(root === single || root.autoVarFiles.length === 0 ? [] : [root.autoVarFiles]),
      ...root.varFiles.map((f) => [...root.autoVarFiles, f]),
    ];
    for (const tfVars of sets) {
      runs.push({ tfVars, skipDirs: skipDirsFor(layout.tfDirs, root.closure), keep: root.closure });
    }
  }
  return runs;
}

/** `trivy config` arguments for one run over the scan directory. */
export function trivyArgs(run: TrivyRun): string[] {
  // the memory cache: concurrent runs over two trees would otherwise contend
  // for the lock on trivy's on-disk scan cache, which a config scan never reuses
  const args = ["config", "--format", "json", "--quiet", "--cache-backend", "memory"];
  for (const f of run.tfVars) args.push("--tf-vars", f);
  for (const d of run.skipDirs) args.push("--skip-dirs", d);
  args.push(".");
  return args;
}

/** how many per-variable-file scanner runs go at once. */
const VARIABLE_RUN_CONCURRENCY = 3;

/**
 * Add each variable-file run's findings to the plain run's: only those in the
 * run's root closure, and only those the plain run lacks, each noting the
 * variable files that produce it.
 */
export async function mergeVariableRuns<R extends { tfVars: string[]; keep?: string[] }>(
  plain: Concern[],
  runs: readonly R[],
  scan: (run: R) => Promise<Concern[]>,
): Promise<Concern[]> {
  const out = [...plain];
  const seen = new Set(plain.map((c) => c.id));
  // The runs are independent subprocesses, so a few go at once (a repository with
  // `envs/{dev,stage,prod}.tfvars` pays roots × files runs, each a few seconds of
  // start-up). The merge below still walks them in input order, so which
  // variable file a finding is attributed to does not depend on which run
  // finished first.
  const scanned = await mapWithConcurrency(runs, VARIABLE_RUN_CONCURRENCY, scan);
  for (const [i, run] of runs.entries()) {
    for (const c of scanned[i] ?? []) {
      const dir = posix.dirname(c.location.file);
      if (seen.has(c.id) || !run.keep?.some((k) => (k || ".") === dir)) continue;
      seen.add(c.id);
      out.push({ ...c, evidence: `${c.evidence} (with the values in ${run.tfVars.join(", ")})` });
    }
  }
  return out;
}

/**
 * Parse `trivy config --format json` output into concerns. Trivy nests
 * misconfigurations under `Results[].Misconfigurations[]`, keyed to the result's
 * `Target` file. `trivy config` reports only failures by default, but we
 * defensively drop any `Status: "PASS"` entry so an `--include-non-failures`
 * run can't leak passing checks into the concern set. Each concern carries the
 * IaC language from the result's `Type` (terraform / cloudformation / kubernetes
 * / helm / dockerfile / azure-arm), which is what the read-only surfaces scope on
 * — trivy scans every format it finds, and the language tag keeps that honest.
 */
export function parseTrivyOutput(stdout: string, cwd = ""): Concern[] {
  const parsed = parseScannerJson(TrivyOutput, stdout, "trivy");
  const concerns: Concern[] = [];
  const inModules: ModuleFinding[] = [];
  for (const result of parsed.Results ?? []) {
    const file = toRepoRelative(result.Target, cwd);
    const language = trivyTypeToLanguage(result.Type);
    for (const m of result.Misconfigurations ?? []) {
      if (m.Status === "PASS") continue;
      const rule = m.AVDID || m.ID || "issue";
      const start = m.CauseMetadata?.StartLine;
      const concern = buildConcern({
        source: "trivy",
        rule,
        file,
        line: typeof start === "number" && start > 0 ? start : null,
        severity: lowerSeverity(m.Severity),
        category: "security",
        evidence: m.Message || m.Description || m.Title || rule,
        code_snippet: trivyCodeSnippet(m.CauseMetadata?.Code?.Lines),
        remediation_hint: m.Resolution || m.References?.[0] || null,
        language,
      });
      const call = isFetchedModulePath(file) ? trivyModuleCall(m.CauseMetadata, cwd) : null;
      if (call) inModules.push({ concern, ...call });
      else concerns.push(concern);
    }
  }
  return [...concerns, ...relocateToCalls(inModules)];
}

/**
 * The repository call a trivy finding inside a fetched module traces back to.
 * Trivy lists the finding's occurrences from the resource outwards — the
 * resource in the module, any module call inside it, then the call in the
 * repository — so the first occurrence in repository code is the call.
 */
function trivyModuleCall(
  cause: TrivyCause | undefined,
  cwd: string,
): Omit<ModuleFinding, "concern"> | null {
  const occurrences = cause?.Occurrences ?? [];
  const at = occurrences.findIndex(
    (o) => o.Filename && !isFetchedModulePath(toRepoRelative(o.Filename, cwd)),
  );
  const site = occurrences[at];
  if (!site?.Filename) return null;
  const inner = occurrences
    .slice(0, at)
    .map((o) => o.Resource)
    .filter((r): r is string => !!r)
    .reverse();
  const address = [cause?.Resource, ...inner].filter(Boolean).join(".");
  return {
    call: { file: toRepoRelative(site.Filename, cwd), line: site.Location?.StartLine ?? null },
    address: address || site.Resource || "the module",
  };
}

const TrivyCodeLine = type({
  "Number?": "number",
  "Content?": "string",
  "IsCause?": "boolean",
  "Truncated?": "boolean",
});
type TrivyCodeLine = typeof TrivyCodeLine.infer;

const TrivyMisconfiguration = type({
  "ID?": "string",
  "AVDID?": "string",
  "Title?": "string",
  "Description?": "string",
  "Message?": "string",
  "Resolution?": "string",
  "Severity?": "string",
  "References?": "string[]",
  "Status?": "string",
  "CauseMetadata?": {
    "Resource?": "string",
    "StartLine?": "number",
    "EndLine?": "number",
    "Code?": { "Lines?": TrivyCodeLine.array().or("null") },
    "Occurrences?": type({
      "Resource?": "string",
      "Filename?": "string",
      "Location?": { "StartLine?": "number" },
    })
      .array()
      .or("null"),
  },
});
type TrivyCause = NonNullable<(typeof TrivyMisconfiguration.infer)["CauseMetadata"]>;

// Max source lines (and chars) we keep for a finding's snippet — enough to show
// the offending block, bounded so a pathological scan can't bloat the report.
const SNIPPET_MAX_LINES = 8;
const SNIPPET_MAX_CHARS = 1000;

/** The offending source from a trivy finding's `CauseMetadata.Code.Lines`:
 *  prefer the lines trivy marked as the cause, else the whole shown window.
 *  Returns null when trivy attached no code (older trivy / `--quiet` edge). */
function trivyCodeSnippet(lines: TrivyCodeLine[] | null | undefined): string | null {
  if (!lines?.length) return null;
  const cause = lines.filter((l) => l.IsCause && !l.Truncated);
  const picked = (cause.length ? cause : lines.filter((l) => !l.Truncated)).slice(
    0,
    SNIPPET_MAX_LINES,
  );
  return tidySnippet(picked.map((l) => l.Content ?? ""));
}

/**
 * Best-effort fallback so EVERY located finding shows its code, not only the
 * trivy/checkov ones whose scanner emits a source window. For any concern that
 * has a line but no scanner-attached snippet (terraform-validate, tflint, …),
 * read the flagged line from disk. Files are read once and cached; a missing or
 * unreadable file just leaves the snippet null. Pure-ish (read-only I/O).
 */
export function attachSourceSnippets(concerns: Concern[], cwd: string): Concern[] {
  const cache = new Map<string, string[] | null>();
  const fileLines = (file: string): string[] | null => {
    const cached = cache.get(file);
    if (cached !== undefined) return cached;
    let lines: string[] | null = null;
    try {
      const abs = join(cwd, file);
      if (existsSync(abs)) lines = readTextCapped(abs)?.split(/\r?\n/) ?? null;
    } catch {
      lines = null;
    }
    cache.set(file, lines);
    return lines;
  };
  return concerns.map((c) => {
    if (c.code_snippet || c.location.line == null || !c.location.file) return c;
    const raw = fileLines(c.location.file)?.[c.location.line - 1];
    if (raw == null) return c;
    const snippet = tidySnippet([raw]);
    return snippet ? { ...c, code_snippet: snippet } : c;
  });
}

/** Join source lines into a clipped snippet, dropping a common leading indent so
 *  the code reads cleanly in the narrow finding panel. Returns null when empty. */
function tidySnippet(rawLines: string[]): string | null {
  const lines = rawLines.map((l) => l.replace(/\s+$/, ""));
  while (lines.length && lines[0]?.trim() === "") lines.shift();
  while (lines.length && lines[lines.length - 1]?.trim() === "") lines.pop();
  if (!lines.length) return null;
  const indent = Math.min(
    ...lines.filter((l) => l.trim() !== "").map((l) => l.length - l.trimStart().length),
  );
  const text = lines.map((l) => l.slice(indent)).join("\n");
  return text.trim() ? text.slice(0, SNIPPET_MAX_CHARS) : null;
}

const TrivyResult = type({
  "Target?": "string",
  "Class?": "string",
  "Type?": "string",
  "Misconfigurations?": TrivyMisconfiguration.array(),
});
const TrivyOutput = type({ "Results?": TrivyResult.array().or("null") });

// --- checkov --------------------------------------------------------------

export function checkovArgs(
  downloadDir: string | undefined,
  frameworks: string[],
  /** the directory to scan; an absolute one is passed as `--directory=<dir>` (see checkovRuns) */
  directory = ".",
  absolute = false,
  /** run only these checks and report every skip (see {@link scanCheckovSkips}) */
  skipRules?: readonly string[],
): string[] {
  // `--framework` pins checkov to EXACTLY the languages this run scopes to
  // (derived from `iac_languages` ∩ what the tree contains — see
  // checkovFrameworksFor). The default stays Terraform-only so the fix loop's
  // scan never widens; the read-only Assess path passes the detected set.
  // Explicit is deliberate: checkov's own default is `all`, which also scans
  // CI configs / secrets / SAST — noise the crosswalk isn't tuned for.
  // NB: no `--compact` — it omits `code_block` from the JSON, which is exactly
  // the offending source we attach to each finding (the detail's "flagged
  // location"). `--quiet` already suppresses the progress banner.
  //
  // `--download-external-modules true` (off by default in checkov, and in
  // ArkWarden) makes checkov resolve and scan INSIDE registry/git modules. The
  // refactor `b.4` path (adopting a third-party module) MUST turn this on: a
  // naive re-scan with it off stops looking inside the adopted module, so a pile
  // of findings would vanish without being fixed — a false ✗→✓ ("finding-
  // laundering"). Off by default keeps the normal scan fast and offline.
  //
  // The download goes to `downloadDir`, outside the tree. Left at checkov's
  // default it lands in `.external_modules/` in the checkout: the whole git
  // repository of every module, examples and all, which every later scan then
  // reads as the repository's own code, and which dirties the tree a push
  // refuses.
  // Checkov finds its config file by scanning argv for the tokens `-d` and
  // `--directory` (then its working directory, then home). The `=` form is
  // not one of them, so an untrusted scan names its directory that way and runs
  // from an engine-owned working directory: the tree's `.checkov.yaml`, whose
  // `external-checks-dir` imports Python, is then found nowhere.
  const args = [
    ...(absolute ? [`--directory=${directory}`] : ["-d", directory]),
    "--framework",
    ...frameworks,
    "-o",
    "json",
  ];
  // `--quiet` is what keeps the JSON to `results.failed_checks`: without it checkov lists every
  // passed check too, and `skipped_checks` and the names of `parsing_errors` with them (the count
  // stays in `summary`). A skip report is the one run that wants them, and is limited to the
  // checks asked about so it stays small.
  if (skipRules) args.push("--check", skipRules.join(","));
  else args.push("--quiet");
  if (downloadDir) {
    args.push("--download-external-modules", "true");
    args.push("--external-modules-download-path", downloadDir);
  }
  return args;
}

// not RegExp.escape: these patterns are handed to checkov's Python `re` as
// --skip-path values, where JS's `\xNN`-escaped leading character is noise
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * checkov `--skip-path` values for the directories a scoped scan leaves out.
 * checkov matches each as a regular expression against a path whose form
 * depends on how it walked there, so a pattern is anchored at a path
 * separator and the end; one that would also match a directory the scan
 * keeps (`envs/prod` and `nested/envs/prod`) is not passed — the scope filter
 * still drops its findings, the scan just reads it.
 */
export function checkovSkipPaths(tfDirs: readonly string[], skip: readonly string[]): string[] {
  const read = tfDirs.filter((d) => !skip.some((s) => isWithin(d, s)));
  return skip
    .map((d) => ({ d, re: new RegExp(`(^|/)${escapeRegExp(d)}$`) }))
    .filter(({ re }) => !read.some((k) => re.test(k)))
    .flatMap(({ d }) => ["--skip-path", `(^|/)${escapeRegExp(d)}$`]);
}

/** shape a checkov result into an outcome. */
function checkovOutcome(
  r: RunResult,
  cwd: string,
  egress: unknown,
  downloadDir: string | undefined,
  /** this was the skip report run: read the skipped checks too */
  skipReport = false,
): ScannerOutcome {
  if (r.missing) return skipped("checkov", "checkov not installed");
  const crashed = noReport("checkov", r);
  if (crashed) return crashed;
  try {
    const unparsed = checkovUnparsedFiles(r.stdout);
    return {
      source: "checkov",
      ran: true,
      concerns: parseCheckovOutput(r.stdout, cwd, downloadDir),
      ...(skipReport ? { skips: readCheckovSkips(r.stdout, cwd, downloadDir) } : {}),
      ...(unparsed.count > 0 ? { partial: [checkovUnparsed(unparsed)] } : {}),
      ...(egress ? { egress_isolation: egressIsolationOf("checkov") } : {}),
    };
  } catch (error) {
    return skipped("checkov", unparsedReason("checkov", error));
  }
}

async function scanCheckov(
  cwd: string,
  layout: TreeLayout,
  scope: readonly string[] | undefined,
  downloadExternalModules = false,
  frameworks: string[] = ["terraform", "terraform_json"],
  network?: ToolsNetworkDirective,
  skipRules?: readonly string[],
): Promise<ScannerOutcome> {
  // Same integrity gate as trivy/tflint. No checkov advisory exists today, so
  // this is a no-op denylist check — but it also probes the version, which the
  // evidence bundle's provenance block records: the signed bundle names
  // the exact scanner builds that produced its findings.
  // module download is the one checkov run that needs the network: it may reach the
  // registries and GitHub the shell does, and nothing else
  const egress = egressEnvFor(
    "checkov",
    network,
    downloadExternalModules ? DEFAULT_SHELL_NETWORK_HOSTS : [],
  );
  assertToolchainIntegrity("checkov", cwd, probeUnder("checkov", egress));
  // the fenced dir when there is one; else the temp dir, since without a download directory the
  // scan would silently stop looking inside the modules it was asked to adopt
  const downloadDir = downloadExternalModules
    ? (fencedScratchDir("iw-checkov-modules-") ??
      mkdtempSync(join(tmpdir(), "iw-checkov-modules-")))
    : undefined;
  try {
    return await checkovRuns(
      cwd,
      layout,
      scope,
      downloadDir,
      frameworks,
      egress,
      network,
      skipRules,
    );
  } finally {
    if (downloadDir) rmSync(downloadDir, { recursive: true, force: true });
  }
}

/**
 * The checks a skip silenced, for the rules asked about. Checkov reports its skips only in a
 * run that is not `--quiet`, which lists every passed check as well, so this is its own run,
 * limited with `--check` to the rules the proof reads. A run that cannot say is `read: false`,
 * never an empty list: an unread skip must not look like no skip.
 */
async function scanCheckovSkips(
  scan: [
    cwd: string,
    layout: TreeLayout,
    scope: readonly string[] | undefined,
    downloadExternalModules: boolean | undefined,
    frameworks: string[] | undefined,
    network: ToolsNetworkDirective | undefined,
  ],
  rules: readonly string[],
): Promise<ScannerSkips> {
  if (!rules.every((r) => CHECKOV_RULE_ID.test(r))) {
    return { read: false, reason: "a rule to look up skips for is not a checkov rule id" };
  }
  const probe = await scanCheckov(...scan, rules);
  return (
    probe.skips ?? {
      read: false,
      reason: probe.skipped_reason ?? "checkov did not report which checks a skip silenced",
    }
  );
}

/** The plain checkov run and one per variable file, sharing one module download. */
async function checkovRuns(
  cwd: string,
  layout: TreeLayout,
  scope: readonly string[] | undefined,
  downloadDir: string | undefined,
  frameworks: string[],
  egress: Record<string, string> | null,
  network: ToolsNetworkDirective | undefined,
  skipRules?: readonly string[],
): Promise<ScannerOutcome> {
  // an untrusted tree's own .checkov.yaml is never read: see checkovArgs
  const untrusted = untrustedTreeReason() !== undefined;
  using setup = untrusted
    ? untrustedScannerDir("iw-checkov-", {}, CHECKOV_CONFIG_NAMES)
    : undefined;
  if (untrusted && !setup) return notRunUnsafeConfig("checkov", "its config (`.checkov.yaml`)");
  // A trusted tree is not a tree the agent has left alone: checkov imports the Python of an
  // `external-checks-dir` from a `.checkov.yaml` it finds there, so it runs where the agent's
  // shell runs, or not at all (see treeTools.ts). An untrusted tree never reaches that
  // config, and keeps the engine-owned working directory above.
  const route = untrusted ? "host" : treeToolRoute();
  if (route === "refused") return skipped("checkov", treeToolRefusal("checkov"));
  const dirArgs = (dir: string, downloadTo = downloadDir) =>
    checkovArgs(
      downloadTo,
      frameworks,
      setup ? join(cwd, dir) : dir || ".",
      setup !== undefined,
      skipRules,
    );
  const runCheckov = async (args: string[], dir: string) => {
    if (setup && !setup.intact()) return notRunChangedConfig("checkov");
    // Python's UTF-8 mode: on a Windows host checkov otherwise decodes source
    // files as cp1252 and dies on the first non-ASCII byte.
    if (route === "sandbox") {
      // checkov scans offline unless it is fetching external modules
      const r = await runTreeToolSandboxed(
        "checkov",
        args,
        cwd,
        { PYTHONUTF8: "1" },
        downloadDir !== undefined ? "shell" : "none",
        SUBPROCESS_TIMEOUT_MS,
      );
      return checkovOutcome(r, join(cwd, dir), egress, downloadDir, skipRules !== undefined);
    }
    // checkov scans offline unless it is fetching external modules.
    const scan = scannerSpawn(
      "checkov",
      args,
      egress,
      downloadDir !== undefined || operatorHostsAdmitted(network),
    );
    const r = await runAsync(scan.cmd, scan.args, setup ? setup.dir : cwd, {
      ...egress,
      PYTHONUTF8: "1",
    });
    return checkovOutcome(r, join(cwd, dir), egress, downloadDir, skipRules !== undefined);
  };
  const skip = scope ? checkovSkipPaths(layout.tfDirs, skipDirsFor(layout.tfDirs, scope)) : [];
  const outcome = await runCheckov([...dirArgs(""), ...skip], "");
  // a skip is placed by its file and line, which a variable file does not move: it can add
  // instances of the same resource (`a[1]` beside `a[0]`), and the proof reads a skip by the
  // line, so the plain run's list names the resource as a variable run would
  if (!outcome.ran || skipRules) return outcome;
  // checkov loads each directory's terraform.tfvars and *.auto.tfvars itself.
  // A `-var-file` file applies to every directory it scans, so each runs over
  // its own root — checkov follows `../modules` from there, and reports their
  // files relative to it.
  const runs = layout.roots
    .filter((root) => !scope || scope.includes(root.dir))
    .flatMap((root) => root.varFiles.map((f) => ({ root, tfVars: [f], keep: root.closure })))
    .map((run, n) => ({ ...run, n }));
  const failedRuns: string[] = [];
  // the runs go several at a time, so each downloads into a directory of its own: two
  // clones of one module into one path collide. They sit inside `downloadDir`, which
  // stays the root that marks a path as fetched and the one removed afterwards.
  const merged = await mergeVariableRuns(outcome.concerns, runs, async ({ root, n, ...run }) => {
    const r = await runCheckov(
      [
        ...dirArgs(root.dir, downloadDir && join(downloadDir, `run-${n}`)),
        "--var-file",
        join(cwd, run.tfVars[0] ?? ""),
      ],
      root.dir,
    );
    if (!r.ran) {
      log.warning(`» checkov with ${run.tfVars.join(", ")} did not run — ${r.skipped_reason}`);
      failedRuns.push(run.tfVars.join(", "));
      return [];
    }
    return r.concerns.map((c) => rebaseConcern(c, root.dir));
  });
  return withVariableRunGap({ ...outcome, concerns: merged }, failedRuns);
}

/** parse `checkov -o json` output (object for one framework, array for several).
 *  Each block's `check_type` names the framework that produced it (terraform /
 *  cloudformation / kubernetes / …) — carried onto every concern as its language. */
export function parseCheckovOutput(
  stdout: string,
  cwd = "",
  downloadDir?: string,
  /** `skipped_checks` reads the checks a skip silenced instead of the ones that failed */
  list: "failed_checks" | "skipped_checks" = "failed_checks",
): Concern[] {
  const fetched = downloadDir ? { cwd, dir: downloadDir } : undefined;
  const parsed = parseScannerJson(CheckovOutputs, stdout, "checkov");
  const blocks = Array.isArray(parsed) ? parsed : [parsed];
  const concerns: Concern[] = [];
  const inModules: ModuleFinding[] = [];
  for (const block of blocks) {
    const language = checkovTypeToLanguage(block.check_type);
    for (const check of list === "failed_checks"
      ? (block.results?.failed_checks ?? [])
      : skippedChecksOf(block)) {
      // checkov emits 0 for "no specific line"; normalize to null (matching the
      // trivy parser and the reviewer's findings.json) so the content id is
      // stable and a reviewer-loaded checkov concern re-verifies ✗→✓.
      const startLine = check.file_line_range?.[0];
      const rule = check.check_id ?? "issue";
      const file = toRepoRelative(check.file_path ?? undefined, cwd);
      const concern = buildConcern({
        source: "checkov",
        rule,
        file,
        line: typeof startLine === "number" && startLine > 0 ? startLine : null,
        // open-source checkov reports a severity only with a Prisma Cloud key;
        // without one, the engine's own rating of the check (checkovSeverities.ts)
        severity: check.severity
          ? lowerSeverity(check.severity)
          : (CHECKOV_SEVERITIES[rule] ?? "medium"),
        category: "security",
        evidence: check.check_name ?? rule,
        code_snippet: checkovCodeSnippet(check.code_block),
        remediation_hint: check.guideline ?? null,
        language,
      });
      const call = isFetchedModulePath(file, fetched)
        ? checkovModuleCall(check, cwd, fetched)
        : null;
      if (call) inModules.push({ concern, ...call });
      else concerns.push(concern);
    }
  }
  return [...concerns, ...relocateToCalls(inModules)];
}

/**
 * The checks checkov says a skip silenced. A block with results always lists them when the run
 * is not `--quiet`; a block without results, a missing list or a malformed one is an error, never
 * an empty list, so that a skip checkov did not tell us about is not read as no skip.
 */
function skippedChecksOf(block: CheckovBlock): CheckovFailedCheck[] {
  // A block with no `results` is checkov's bare summary: it printed that when nothing matched
  // `--check`, and also when a `skip-path` or a `baseline` in its config silenced everything it
  // found. Which of those it was is not said, so the skips are unread, not none.
  if (!block.results) {
    throw new Error("checkov printed only its summary, so what a skip silenced is unknown");
  }
  const checks = CheckovFailedCheck.array()(block.results.skipped_checks);
  if (checks instanceof type.errors) {
    throw new Error(`checkov skipped_checks shape mismatch: ${checks.summary}`);
  }
  return checks;
}

/** What a run asked to report its skips found: every silenced check, or why they are unread. */
function readCheckovSkips(
  stdout: string,
  cwd: string,
  downloadDir: string | undefined,
): ScannerSkips {
  try {
    return {
      read: true,
      suppressed: parseCheckovOutput(stdout, cwd, downloadDir, "skipped_checks"),
      // `--check` on the command line overrides the config's own selection of checks, so this
      // run can fail a rule the plain run never ran
      failing: parseCheckovOutput(stdout, cwd, downloadDir),
    };
  } catch (error) {
    return { read: false, reason: unparsedReason("checkov", error) };
  }
}

/**
 * The repository call a checkov finding inside a fetched module traces back to.
 * `caller_file_path` names it when the finding depends on the call's inputs;
 * otherwise the `source_module_` breadcrumb names the file, and the call is
 * found in it by the module's name.
 */
function checkovModuleCall(
  check: CheckovFailedCheck,
  cwd: string,
  fetched: FetchDir | undefined,
): Omit<ModuleFinding, "concern"> | null {
  const address = check.resource ?? "";
  const caller = check.caller_file_path ? toRepoRelative(check.caller_file_path, cwd) : null;
  if (caller && !isFetchedModulePath(caller, fetched)) {
    const line = check.caller_file_line_range?.[0];
    return { call: { file: caller, line: line && line > 0 ? line : null }, address };
  }
  const name = topModuleName(address);
  const crumb = check.breadcrumbs?.source_module_?.find((b) => b.path)?.path;
  if (!name || !crumb) return null;
  const file = toRepoRelative(crumb, cwd);
  if (isFetchedModulePath(file, fetched)) return null;
  return { call: { file, line: moduleCallLine(cwd, file, name) }, address };
}

/** The offending source from a checkov finding's `code_block` — an array of
 *  `[lineNumber, content]` pairs for the flagged resource block. */
function checkovCodeSnippet(block: [number, string][] | null | undefined): string | null {
  if (!block?.length) return null;
  return tidySnippet(block.slice(0, SNIPPET_MAX_LINES).map(([, content]) => content ?? ""));
}

// checkov writes `null`, not an absent key, for a value a check lacks (a check
// with no guideline URL is common), and one rejected check fails the whole
// parse — so every optional field here also admits null.
const CheckovFailedCheck = type({
  "check_id?": "string | null",
  "resource?": "string | null",
  "caller_file_path?": "string | null",
  "caller_file_line_range?": "number[] | null",
  "breadcrumbs?": type({
    "source_module_?": type({ "path?": "string | null" }).array().or("null"),
  }).or("null"),
  "check_name?": "string | null",
  "severity?": "string | null",
  "file_path?": "string | null",
  "file_line_range?": "number[] | null",
  "code_block?": type(["number", "string"]).array().or("null"),
  "guideline?": "string | null",
});
type CheckovFailedCheck = typeof CheckovFailedCheck.infer;
const CheckovOutput = type({
  "check_type?": "string",
  "results?": {
    "failed_checks?": CheckovFailedCheck.array(),
    // files checkov could not parse, which it therefore did not check
    // typed loosely on purpose: a shape drift here must not fail the whole scan
    "parsing_errors?": "unknown",
    // present only without `--quiet`; read by `skippedChecksOf`, which refuses a drifted shape
    "skipped_checks?": "unknown",
  },
  // a `--quiet` run keeps only the count of the files it could not parse, here
  "summary?": { "parsing_errors?": "unknown" },
});
type CheckovBlock = typeof CheckovOutput.infer;

/**
 * The files checkov could not parse, which it therefore did not check. A `--quiet` run (the
 * engine's own) drops the list of names from its JSON and keeps only the count in `summary`;
 * a run that is not quiet names them.
 */
function checkovUnparsedFiles(stdout: string): { files: string[]; count: number } {
  const parsed = parseScannerJson(CheckovOutputs, stdout, "checkov");
  const blocks = Array.isArray(parsed) ? parsed : [parsed];
  const files = [
    ...new Set(
      blocks.flatMap((b) => {
        const errors = b.results?.parsing_errors;
        return Array.isArray(errors) ? errors.map((f: unknown) => String(f)) : [];
      }),
    ),
  ];
  const counted = blocks.reduce((sum, b) => {
    const n = b.summary?.parsing_errors;
    return sum + (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);
  }, 0);
  return { files, count: Math.max(files.length, counted) };
}

/** the partial coverage a checkov run that could not parse files leaves behind */
function checkovUnparsed(unparsed: { files: string[]; count: number }): {
  check: string;
  reason: string;
} {
  if (unparsed.files.length > 0) return readErrors("checkov", unparsed.files);
  return {
    check: READ_ERRORS_CHECK,
    reason: `checkov could not parse ${unparsed.count} file(s) and did not check what they affect`,
  };
}
// object for one framework, array for several — see parseCheckovOutput.
const CheckovOutputs = CheckovOutput.or(CheckovOutput.array());

/**
 * Terraform files changed on the current branch vs the base. Returns null when
 * the base can't be determined (caller then falls back to a full scan).
 */
export function changedTerraformFiles(cwd: string): Set<string> | null {
  const base = resolveBaseRef(cwd);
  if (!base) return null;
  const mergeBase = run("git", ["merge-base", base, "HEAD"], cwd);
  const from = mergeBase.status === 0 && mergeBase.stdout.trim() ? mergeBase.stdout.trim() : base;
  const diff = run("git", ["diff", "--name-only", from, "HEAD"], cwd);
  if (diff.status !== 0) return null;
  // `git diff` reports paths relative to the repo ROOT, but a concern's
  // `location.file` is relative to the scan `cwd` (toRepoRelative). When `cwd`
  // is a repo SUBDIRECTORY (the `cwd` action input resolved under
  // GITHUB_WORKSPACE) the two path spaces disagree — e.g. git says
  // `infra/main.tf` while the concern says `main.tf` — and the in-scope check
  // would silently drop every concern. Re-base the diff paths onto `cwd` by
  // stripping the cwd→root prefix and discarding anything outside it, so both
  // sides are cwd-relative.
  const prefix = scanPrefix(cwd);
  const files: string[] = [];
  for (const raw of diff.stdout.split("\n")) {
    // null: the changed file lives outside the scanned subdir
    const f = relativeToPrefix(raw.trim(), prefix);
    if (!f) continue;
    // `isTerraformFile`, not a fourth private copy of the extension list. This
    // set filters which concerns a `scan_scope: "diff"` run keeps, so it must
    // admit exactly what `buildConcernResult` admits: a dialect this misses is
    // one whose concerns vanish from a diff-scoped scan — including the VERIFY
    // scan, where a finding disappearing because it was filtered out is
    // indistinguishable from one that was actually fixed. That is a false ✗→✓,
    // the same finding-laundering the `download_external_modules` note guards
    // against one file over.
    if (isTerraformFile(f)) files.push(f);
  }
  return new Set(files);
}

export interface RunScannersOptions {
  /** init with `-upgrade` (the UpdateDependencies mode; see `initUpgradeFor`) */
  upgradeInit?: boolean | undefined;
  /** how many times a string must repeat in one directory before the native
   *  `repeated-literal` rule reports it. Undefined uses the pack default. */
  repeatedLiteralThreshold?: number | undefined;
  /** the `identifier_style` setting for the native `identifier-style` rule. Undefined is `off`. */
  identifierStyle?: IdentifierStyle | undefined;
  /** the `naming:` block for the native cloud-name rules. Undefined or null is off. */
  naming?: NamingPolicy | null | undefined;
  /** the plan JSON the workflow supplied, parsed, for the cloud-name rules to judge a name a
   *  variable builds. The ✗→✓ re-scan is handed the same plan as the scan. Undefined: none. */
  plan?: PlanFile | undefined;
  /** the resolved tool selection. A scanner whose tool is gated/disabled
   * is reported as a `skipped` outcome (with the licence/disable reason) instead
   * of running, so `terraform_scan` and the ✗→✓ verifier see the SAME toolchain. */
  selection?: ResolvedToolSelection | undefined;
  /** module-fetch credential env, threaded into `terraform validate`'s
   * init so a private cross-repo `git::` module resolves during a scan. */
  terraformEnv?: Record<string, string> | undefined;
  /** when true, checkov resolves and scans INSIDE registry/git modules
   * (`--download-external-modules true`). Required by the refactor b.4 path so
   * adopting a third-party module can't launder its internal findings; off by
   * default to keep the normal scan fast and offline. */
  downloadExternalModules?: boolean | undefined;
  /** checkov `--framework` values (see checkovFrameworksFor). Defaults to the
   * Terraform-only pair — the fix loop never widens; the read-only Assess path
   * passes the language-scope-derived set for multi-language breadth. */
  checkovFrameworks?: string[] | undefined;
  /** per-scanner egress policy (the `tools_network` input).
   * A denied tool runs under the blackhole-proxy env overlay, inside a network
   * namespace where the host has one and the invocation needs no network (see
   * scannerNetns.ts); its outcome records `egress_isolation` as `"kernel"` or
   * `"partial"` accordingly. Absent ⇒ open egress (today's behaviour) — deny is
   * opt-in. */
  toolsNetwork?: ToolsNetworkDirective | undefined;
  /** the directories a scoped scan covers (`scopeFor`), relative to the scan
   * directory; a finding elsewhere is dropped and roots outside are not
   * initialised. Undefined scans the whole tree. */
  scope?: string[] | undefined;
  /** `-var-file` files whose root the `var_files` setting names. */
  varFiles?: VarFileMapping[] | undefined;
  /**
   * Checkov rule ids (`CKV_AWS_19`) to report skips for. The proof of a cloud finding's fix
   * asks which of its rules a skip silenced on the resource; checkov says so only in a run that
   * is not `--quiet`, so the checkov outcome gets one more, narrow run and carries its answer
   * in `skips`. Undefined asks nothing and costs nothing.
   */
  checkovSkipRules?: readonly string[] | undefined;
}

/** A checkov rule id as the crosswalk spells it, and so safe to hand `--check`. */
const CHECKOV_RULE_ID = /^CKV2?_[A-Z0-9]+_\d+$/;

/** run every scanner once over `cwd`. shared by `terraform_scan` and the
 * deterministic remediation verifier so both see the identical toolchain. A
 * scanner the selection has turned off is emitted as `skipped` (never run), so
 * the gate applies identically to the scan and its verification re-scan. */
export async function runScanners(
  cwd: string,
  opts: RunScannersOptions = {},
  snap: TreeSnapshot = new TreeSnapshot(),
): Promise<ScannerOutcome[]> {
  const {
    selection,
    terraformEnv,
    downloadExternalModules,
    checkovFrameworks,
    toolsNetwork,
    scope,
    checkovSkipRules,
  } = opts;
  const layout = treeLayout(cwd, opts.varFiles, snap);
  reportUnmatchedVarFiles(layout);
  const gate = async (
    source: Concern["source"],
    runner: () => Promise<ScannerOutcome>,
  ): Promise<ScannerOutcome> => {
    if (!selection) return runner();
    const id = scannerToolId(source);
    if (id && !selection.enabled(id)) {
      return {
        ...skipped(source, selection.offReason(id) ?? "disabled by tools_enabled"),
        disabled: true,
      };
    }
    return runner();
  };

  // PHASE 1 — the only step that writes into the tree being scanned. Awaited
  // before anything reads, so every scanner below sees the same fully-initialised
  // tree the old sequential order gave it. (Skipped when validate is gated off:
  // nothing then needs the provider schema that init produces.)
  const validateToolId = scannerToolId("terraform-validate");
  const validateOn = !selection || !validateToolId || selection.enabled(validateToolId);
  // one root walk, shared by init and validate — the sequential version resolved
  // them once inside scanValidate, and this must not become two walks.
  const roots = validateOn
    ? resolveRoots(cwd, snap).filter((r) => !scope || scope.includes(r.relDir))
    : [];
  if (validateOn) await primeTerraformInit(roots, terraformEnv, snap, opts.upgradeInit === true);

  // PHASE 2 — read-only scanners, concurrently. This is the win: the wall clock
  // becomes the slowest scanner rather than the sum of all of them. checkov is
  // read-only here even when it downloads external modules: they go to a
  // directory outside the tree (see checkovArgs).
  const parallel: Promise<ScannerOutcome>[] = [
    gate("terraform-fmt", () => scanFmt(cwd)),
    gate("terraform-validate", () => validateRoots(roots, snap)),
    gate("tflint", () => scanTflint(cwd, toolsNetwork)),
    gate("trivy", () => scanTrivy(cwd, layout, scope, toolsNetwork)),
    gate("checkov", async () => {
      const outcome = await scanCheckov(
        cwd,
        layout,
        scope,
        downloadExternalModules,
        checkovFrameworks,
        toolsNetwork,
      );
      const rules = [...new Set(checkovSkipRules ?? [])];
      if (!outcome.ran || rules.length === 0) return outcome;
      const skips = await scanCheckovSkips(
        [cwd, layout, scope, downloadExternalModules, checkovFrameworks, toolsNetwork],
        rules,
      );
      return { ...outcome, skips };
    }),
  ];
  // Not `Promise.all`: an integrity gate REFUSING a compromised scanner throws,
  // and with Promise.all the other rejections would surface as unhandled while
  // the first propagated. allSettled collects them, then the first rejection is
  // rethrown — so a backdoored trivy still aborts the scan, exactly as before.
  const settled = await Promise.allSettled(parallel);
  const rejection = settled.find((s) => s.status === "rejected");
  if (rejection?.status === "rejected") throw rejection.reason;
  const upstream = settled.map((s) => (s as PromiseFulfilledResult<ScannerOutcome>).value);

  // The native pack is never gated: it is our own code, carries no third-party
  // licence, and shells out to nothing (`scannerToolId` returns null for it).
  // It reads the provider schema that PHASE 1's init produced.
  const outcomes = [
    ...upstream,
    scanNative(cwd, {
      repeatedLiteralThreshold: opts.repeatedLiteralThreshold,
      identifierStyle: opts.identifierStyle,
      naming: opts.naming,
      plan: opts.plan,
      snap,
    }),
  ];
  if (!scope) return outcomes;
  const kept = new Set(scope);
  const inScope = (c: Concern) => {
    const dir = posix.dirname(c.location.file);
    return kept.has(dir === "." ? "" : dir);
  };
  return outcomes.map((o) => ({ ...o, concerns: o.concerns.filter(inScope) }));
}

const reportedVarFiles = new Set<string>();

/** Say once per run which variable files no scan loads, and why. */
function reportUnmatchedVarFiles(layout: TreeLayout): void {
  for (const { file, reason } of layout.unmatched) {
    const line = `» ${file} is not loaded by the scan: ${reason}`;
    if (reportedVarFiles.has(line)) continue;
    reportedVarFiles.add(line);
    log.info(line);
  }
}

export interface RemediationVerdict {
  /** true only when every original concern id is absent from the re-scan. */
  verified: boolean;
  /** original ids no longer present (the fix cleared them). */
  resolved: string[];
  /** original ids still present (the fix did NOT clear them). */
  remaining: string[];
}

/**
 * Deterministic ✗→✓ check: partition the group's original `concern_ids` into
 * those gone from a fresh scan (`resolved`) and those still present
 * (`remaining`). Concern ids are content hashes (`sha1(source|rule|file|line)`),
 * so a missing id means that exact concern is gone — the correct primitive for
 * "did the fix clear it", independent of severity/scope filtering. This is the
 * code-level replacement for the agent eyeballing a re-scan and self-reporting.
 */
export function computeRemediationVerdict(
  originalConcernIds: string[],
  currentConcernIds: Set<string>,
): RemediationVerdict {
  const resolved: string[] = [];
  const remaining: string[] = [];
  for (const id of originalConcernIds) {
    if (currentConcernIds.has(id)) remaining.push(id);
    else resolved.push(id);
  }
  return { verified: remaining.length === 0, resolved, remaining };
}

/**
 * Regression guard. The full re-scan (`terraform_verify_remediation`)
 * already sees the whole workspace, so a concern the fix *introduced* shows up
 * in the current scan. Regressions are exactly the content ids present after the
 * fix that were not in the pre-fix baseline — `current − baseline`. A non-empty
 * result means the fix traded one defect for another (e.g. an encryption block
 * that trips a different tflint rule) and must downgrade the PR to needs-human.
 *
 * Both id sets are computed the same way (the deduped union of every scanner's
 * concern ids, unfiltered by severity) so the diff is apples-to-apples — a
 * regression at ANY severity is caught, not just ones above the run threshold.
 * Returns sorted ids for a stable PR body.
 */
export function computeRegressions(
  baselineConcernIds: Iterable<string>,
  currentConcernIds: Iterable<string>,
): string[] {
  const baseline = new Set(baselineConcernIds);
  const regressions = new Set<string>();
  for (const id of currentConcernIds) {
    if (!baseline.has(id)) regressions.add(id);
  }
  return [...regressions].sort();
}

/**
 * Line-INDEPENDENT ✗→✓ partition (the integrity-preserving replacement for the
 * raw-id `computeRemediationVerdict` when scan context is available). Each
 * requested entry carries its display `id` and its `key` (see `concernKeyOf`);
 * a concern is `remaining` iff its KEY still appears in the re-scan, else
 * `resolved`. Because a fix that shifts lines keeps the same (source|rule|file)
 * key, an unfixed concern can no longer be mis-reported as resolved. Pure.
 */
export function partitionByKey(
  requested: { id: string; key: string }[],
  currentKeys: Set<string>,
): RemediationVerdict {
  const resolved: string[] = [];
  const remaining: string[] = [];
  for (const r of requested) {
    if (currentKeys.has(r.key)) remaining.push(r.id);
    else resolved.push(r.id);
  }
  return { verified: remaining.length === 0, resolved, remaining };
}

/**
 * Line-INDEPENDENT regression set: one representative current concern id per KEY
 * present in the re-scan but absent from the pre-fix baseline keys. A pre-existing
 * concern that merely shifted to a new line (same key) is NOT a regression — only
 * a genuinely new (rule, file) defect is. Replaces the raw-id `computeRegressions`
 * for the integrity path. Pure; returns sorted ids for a stable PR body.
 */
export function regressionIdsByKey(
  current: { id: string; key: string }[],
  baselineKeys: Set<string>,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of current) {
    if (baselineKeys.has(c.key) || seen.has(c.key)) continue;
    seen.add(c.key);
    out.push(c.id);
  }
  return out.sort();
}
