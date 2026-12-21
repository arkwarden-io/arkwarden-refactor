import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errorMessage } from "@arkwarden/core/errors";
import { resolveEnv } from "@arkwarden/core/secrets";
import { type GuardrailContext, isGuardedMode, runStartSha } from "#app/mcp/guardrails/paths";
import { resolveToolSelection } from "#app/scan/index";
import { log } from "#app/utils/cli";
import { gitExec } from "#app/utils/gitExec";
import { parseDiffLines } from "#app/utils/unifiedDiff";

// --- secrets-safe diff scan -------------------------------------------

export interface SecretHit {
  file: string;
  line: number;
  rule: string;
}

/**
 * High-signal secret detectors applied to lines a fix ADDED. Kept deliberately
 * narrow (low false-positive) — the goal is to stop a "fix" that hardcodes a
 * literal credential (e.g. resolving a "use a variable" finding by pasting the
 * secret), not to be a general-purpose scanner. Each entry is [rule, regex].
 */
const SECRET_VALUE_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["aws-access-key-id", /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b/],
  ["pem-private-key", /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/],
  ["gcp-api-key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["github-token", /\bgh[pousr]_[0-9A-Za-z]{36,}\b/],
  ["slack-token", /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/],
  ["private-key-pem-block", /-----BEGIN PRIVATE KEY-----/],
];

// An HCL / tfvars / JSON assignment of a STRING LITERAL to a secret-named attribute, e.g.
// `password = "hunter2"`, `administrator_login_password = "x"` or `"password": "x"`. The key may
// be bare or quoted (`=` for HCL, `:` for JSON and YAML). Whether the KEY names a secret is decided
// by isSecretKey (a suffix of the snake_case / camelCase words), not by this pattern, so a prefixed
// attribute such as `master_password` or `primary_access_key` is caught as well as a bare `password`.
// The captured value is filtered in code (see scanDiffForSecrets) to exclude empty strings and any
// value containing a Terraform interpolation `${...}` — references like `= var.x` / `= local.y`
// already fail the quoted-value match. Only a real inlined literal trips it.
const ASSIGNMENT = /(?<![\w-])["']?([A-Za-z_][\w-]*)["']?\s*[=:]\s*"([^"]*)"/g;

// A key names a secret when it ENDS in one of these words (after the `_wo` write-only marker is
// dropped). `password`/`secret`/`token` match as a plain suffix (`dbpassword`, `sas_token`); the
// `*_key` family needs a word boundary and a qualifier, because a bare `key` is ordinary (a backend
// state `key`, a tag key). `password_policy`, `password_wo_version`, `secret_name`, `kms_key_id`
// and `manage_master_user_password` (a boolean, not a string) end in something else and are not hit.
const SECRET_KEY_SUFFIX =
  /(?:password|passwd|passphrase|secret|token|apikey|(?:^|_)(?:access_key|secret_key|api_key|private_key|account_key|signing_key|shared_key|credentials?|connection_string|secret_string|secret_data))$/;

/**
 * True when an attribute name (HCL, JSON or tfvars; snake_case, kebab-case, camelCase or
 * PascalCase) names a secret: `password`, `master_password`, `administratorLoginPassword`,
 * `shared_access_key`, `AWS_SECRET_ACCESS_KEY`, `sas_token`, `client_secret`, `connection_string`.
 */
export function isSecretKey(key: string): boolean {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .replace(/-/g, "_")
    .replace(/_wo$/, "");
  return SECRET_KEY_SUFFIX.test(words);
}

/**
 * Scan a unified `git diff` for inlined secrets on ADDED lines only. Tracks the
 * current file from `+++ b/<path>` headers and the new-side line number from
 * `@@` hunk headers, so each hit carries an accurate `file:line`. Pure — the
 * guardrail feeds it `git diff` output. Removed/context lines are ignored (a
 * secret already in the base isn't this run's doing).
 */
export function scanDiffForSecrets(diff: string): SecretHit[] {
  const hits: SecretHit[] = [];
  let file = "(unknown)";
  for (const line of parseDiffLines(diff)) {
    if (line.kind === "file") {
      file = line.path === "/dev/null" ? "(deleted)" : line.path;
      continue;
    }
    if (line.kind !== "add") continue;
    const content = line.text;
    for (const [rule, re] of SECRET_VALUE_PATTERNS) {
      if (re.test(content)) hits.push({ file, line: line.newLine, rule });
    }
    // only a real inlined literal trips it: skip empty strings and any value
    // carrying a `${...}` interpolation — including one with literal text before
    // the interpolation (e.g. `connection_string = "postgres://u:${var.pw}@h"`),
    // which the prior first-char-only exclusion wrongly flagged and dead-ended.
    for (const [, key, value] of content.matchAll(ASSIGNMENT)) {
      if (key && value && !value.includes("${") && isSecretKey(key)) {
        hits.push({ file, line: line.newLine, rule: "hardcoded-secret-assignment" });
        break; // one hit per line, as before
      }
    }
  }
  return hits;
}

/**
 * Parse a `gitleaks detect --report-format json` report (an array of finding
 * objects) into the shared `SecretHit` shape. Pure, so it's unit-testable
 * without the binary. `gitleaks:` prefixes the rule so a hit's engine is
 * obvious next to the built-in detectors. Tolerates an empty / non-array report.
 */
export function parseGitleaksReport(json: string): SecretHit[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const hits: SecretHit[] = [];
  for (const f of parsed as Array<Record<string, unknown>>) {
    const file = typeof f.File === "string" && f.File ? f.File : "(unknown)";
    const line = typeof f.StartLine === "number" ? f.StartLine : 0;
    const rule = typeof f.RuleID === "string" && f.RuleID ? f.RuleID : "secret";
    hits.push({ file, line, rule: `gitleaks:${rule}` });
  }
  return hits;
}

/**
 * Optional deeper secret scan via the external `gitleaks` binary, opt-in through
 * the `gitleaks` action input. Best-effort: returns `null` when gitleaks isn't
 * installed or can't run (the built-in scanner already provides the fail-closed
 * baseline, so an absent gitleaks degrades to "built-in only" rather than
 * failing the push). Scans the commits this run added (`<base>..HEAD`) and uses
 * `--exit-code 0` so a leak doesn't make the process exit non-zero — we read the
 * JSON report instead. Restricted env, so no secret leaks into the subprocess.
 */
const GITLEAKS_TIMEOUT_MS = 120_000;

/**
 * gitleaks loads a config in this order: `--config`, then `$GITLEAKS_CONFIG`, then
 * `$GITLEAKS_CONFIG_TOML`, then `.gitleaks.toml` in the scanned tree. That tree is the pull
 * request's, so its own config could allowlist the very secret it adds. The scan therefore
 * always passes `--config` (which wins over the rest) with the default ruleset and no
 * allowlist, and the two env variables are removed from its environment as well.
 * The same holds for the other two ways a tree can silence its own findings. Inline
 * `gitleaks:allow` comments are switched off (`--ignore-gitleaks-allow`). A committed
 * `.gitleaksignore` is read from the `--source` root whatever `--gitleaks-ignore-path` says
 * (checked on 8.30.1), so the scan's source is the repository's git directory, not the working
 * tree: it holds only history, never a file the pull request can commit. The ignore path and
 * the working directory are the engine's own config dir as well.
 * `useDefault` needs gitleaks v8.21 or newer, which has both flags; an older binary that
 * rejects one exits non-zero, which is reported below as a scan that did not run.
 */
const GITLEAKS_ENGINE_CONFIG =
  "# engine-owned: the checked-out tree's .gitleaks.toml is not read\n[extend]\nuseDefault = true\n";

function scanWithGitleaks(ctx: GuardrailContext, base: string): SecretHit[] | null {
  const reportPath = join(ctx.tmpdir, `gitleaks-report-${process.pid}.json`);
  // the git directory, resolved the way the diff gates resolve the repository
  let gitDir: string;
  try {
    gitDir = gitExec(["rev-parse", "--absolute-git-dir"], {
      log: false,
      ...(ctx.payload.cwd ? { cwd: ctx.payload.cwd } : {}),
    }).trim();
  } catch (error) {
    log.warning(
      `» gitleaks could not find the git directory (${errorMessage(error)}) — built-in secret scanner still enforced, gitleaks coverage NOT applied`,
    );
    return null;
  }
  if (!gitDir) {
    log.warning(
      "» gitleaks could not find the git directory — built-in secret scanner still enforced, gitleaks coverage NOT applied",
    );
    return null;
  }
  // made fresh for each scan, outside the scanned tree, and removed after it
  let configDir: string;
  let configPath: string;
  try {
    configDir = mkdtempSync(join(ctx.tmpdir, "gitleaks-config-"));
    configPath = join(configDir, "gitleaks.toml");
    writeFileSync(configPath, GITLEAKS_ENGINE_CONFIG, { mode: 0o600 });
  } catch (error) {
    log.warning(
      `» gitleaks config could not be written (${errorMessage(error)}) — built-in secret scanner still enforced, gitleaks coverage NOT applied`,
    );
    return null;
  }
  const env = resolveEnv("restricted") as NodeJS.ProcessEnv;
  delete env.GITLEAKS_CONFIG;
  delete env.GITLEAKS_CONFIG_TOML;
  const result = spawnSync(
    "gitleaks",
    [
      "detect",
      "--config",
      configPath,
      "--gitleaks-ignore-path",
      configDir,
      "--ignore-gitleaks-allow",
      "--source",
      gitDir,
      "--log-opts",
      `${base}..HEAD`,
      "--report-format",
      "json",
      "--report-path",
      reportPath,
      "--exit-code",
      "0",
      "--no-banner",
      "--redact",
    ],
    {
      cwd: configDir,
      encoding: "utf-8",
      env,
      maxBuffer: 64 * 1024 * 1024,
      timeout: GITLEAKS_TIMEOUT_MS,
    },
  );
  try {
    rmSync(configDir, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
  if (result.error) {
    const missing = (result.error as NodeJS.ErrnoException).code === "ENOENT";
    log.warning(
      missing
        ? "» gitleaks requested but not installed — falling back to the built-in secret scanner only"
        : `» gitleaks could not run (${result.error.message}) — built-in secret scanner still enforced`,
    );
    return null;
  }
  // `--exit-code 0` means a finished scan exits 0 whether or not it found anything: any other
  // status (a bad config, git refusing the repository, a kill on the timeout) is a run that
  // did not scan, and its missing report is not a clean result
  if (result.status !== 0) {
    log.warning(
      `» gitleaks exited ${result.status ?? `on signal ${result.signal ?? "unknown"}`} without scanning (an unsupported flag means gitleaks older than v8.21) — built-in secret scanner still enforced, gitleaks coverage NOT applied`,
    );
    return null;
  }
  try {
    const report = readFileSync(reportPath, "utf8");
    return parseGitleaksReport(report);
  } catch {
    log.warning(
      "» gitleaks wrote no report, so it did not scan — built-in secret scanner still enforced, gitleaks coverage NOT applied",
    );
    return null;
  } finally {
    try {
      rmSync(reportPath, { force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
}

/**
 * Block a push whose diff (since run start) inlines a secret. Reuses the same
 * run-start baseline as the path guardrail. No-op outside a guarded mode. Fails
 * closed on a missing baseline. The diff is read with `$` (restricted env), so
 * no secret leaks into the subprocess.
 *
 * The built-in detectors always run (the deterministic, fail-closed baseline).
 * When the operator opts in via the `gitleaks` input, gitleaks ALSO runs for
 * deeper coverage and its hits are merged — but its absence never weakens the
 * baseline (see scanWithGitleaks).
 */
export function assertNoSecretsInDiff(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  const base = runStartSha(ctx);
  if (!base) {
    throw new Error(
      "push blocked (secret-scan guardrail): could not establish the run-start commit to scan the diff for inlined secrets. " +
        "Ensure the run started from a clean checkout.",
    );
  }
  const diff = gitExec(["diff", base, "HEAD"], { log: false });
  const hits = scanDiffForSecrets(diff);

  // optional deeper engine — merged on top of the built-in baseline. Opted in
  // via the `gitleaks` input OR by naming "gitleaks" in the unified tools_enabled
  // list; an explicit `-gitleaks` there turns it back off.
  const gitleaksEnabled = resolveToolSelection(ctx.payload).enabled("gitleaks");
  let gitleaksScanned = false;
  if (gitleaksEnabled) {
    const gitleaksHits = scanWithGitleaks(ctx, base);
    if (gitleaksHits) {
      gitleaksScanned = true;
      hits.push(...gitleaksHits);
    }
  }

  if (hits.length > 0) {
    throw new Error(
      `push blocked (secret-scan guardrail): the change appears to inline ${hits.length} secret(s) — a fix must reference a variable/secret store, never paste a literal. ` +
        `Remove or parameterise these and re-push:\n` +
        hits.map((h) => `  - ${h.file}:${h.line} (${h.rule})`).join("\n"),
    );
  }
  log.info(
    `» secret-scan guardrail ok (no inlined secrets in the diff${gitleaksScanned ? ", built-in + gitleaks" : ""})`,
  );
}
