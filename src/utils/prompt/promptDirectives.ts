import { PRODUCT_NAME } from "#app/brand";
import { log } from "#app/utils/cli";
import type { RemediationCommand } from "#app/utils/github/remediationCommand";

/**
 * The engine-owned prompt DIRECTIVES, extracted from `utils/payload.ts` (E12):
 * structured scope a trusted dispatch/input may pin (targeted concern ids, a
 * refactor module-source variant, the user-facing language), each folded into
 * the run's task as engine-authored text. The invariant every function here
 * shares — and the reason they live together: only an ENUM or an ID LIST ever
 * crosses from the caller into the prompt, never prose, so none of these can be
 * used to author the prompt itself. Everything is re-exported from
 * `#app/utils/config/payload`, so consumers and tests are unchanged.
 */

/** parse the comma-separated `concern_ids` focus list — the specific concern ids a
 * dashboard "Remediate" dispatch targets. Structured scope (like severity/paths),
 * NOT task text. undefined when unset. */
export function parseConcernIds(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const ids = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  // an id is a token, never prose: one that is not goes nowhere near the engine-owned prompt
  const valid = ids.filter((id) => CONCERN_ID.test(id));
  if (valid.length < ids.length)
    log.warning(
      `» ignoring ${ids.length - valid.length} concern_ids entr${ids.length - valid.length === 1 ? "y" : "ies"} that are not concern ids`,
    );
  return valid.length > 0 ? valid : undefined;
}

const CONCERN_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/**
 * Append an engine-owned "fix exactly these concern ids" directive to a Remediate
 * run's task when the dispatch targeted specific findings (the Cloud "Remediate"
 * button). The task text stays engine-owned — only the id list comes from the
 * trusted dispatch — so this narrows scope without letting a customer author the
 * prompt. A no-op when there are no targeted ids.
 */
export function withConcernFocus(prompt: string, concernIds: string[] | undefined): string {
  if (!concernIds?.length) return prompt;
  return [
    prompt,
    "",
    "TARGETED FINDINGS — this run was dispatched to remediate specific concern(s).",
    `Act ONLY on the group(s) that contain these concern ids: ${concernIds.join(", ")}.`,
    "Do not act on any other group — not even a higher-severity one — and do not widen",
    "the scope. Each of these concerns is a group of its own on its own branch: fix each",
    "one on its group's branch, prove it ✗ → ✓ by re-scanning, and open one PR per concern.",
    "Never bundle two of them into one branch or PR.",
  ].join("\n");
}

/** a file or rule token from a comment command may carry only these characters into the prompt */
const SCOPE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,200}$/;

/**
 * Append the SCOPE of a parsed `@arkwarden fix …` comment command to a vetted
 * Remediate prompt. The command arrives as a comment body anyone who passes the
 * workflow's author check can write, so the body is never the task: only the
 * structured fields the parser extracted (an enum, a hex id, a file or rule token, a
 * one-character strategy label) are rendered, each as engine-authored text. A field
 * that is not a plain token is dropped, leaving the default scope. A no-op for a
 * null command.
 */
export function withCommandScope(prompt: string, command: RemediationCommand | null): string {
  if (!command) return prompt;
  const scope = ((): string | null => {
    switch (command.kind) {
      case "concern":
        return CONCERN_ID.test(command.concernRef)
          ? `act only on the group containing concern id \`${command.concernRef}\`${
              command.strategy ? `; apply strategy \`${command.strategy}\` to it` : ""
            }`
          : null;
      case "severity":
        return `set the scan severity_threshold to \`${command.severity}\` and act on the groups at or above it (up to max_prs)`;
      case "file":
        return SCOPE_TOKEN.test(command.file)
          ? `act on the group for the file \`${command.file}\``
          : null;
      case "rule":
        return SCOPE_TOKEN.test(command.ruleId)
          ? `sweep the single rule \`${command.ruleId}\` across every file it fires in (re-scan with group_by: "rule" and act on the one group for it)`
          : null;
      case "strategy":
        return /^[A-Za-z1-9]$/.test(command.strategy)
          ? `the reviewer picked strategy \`${command.strategy}\` on the proposal thread this run was triggered from: apply exactly that strategy to the concern the thread proposed it for`
          : null;
      case "all":
        return "act on the highest-severity groups, up to max_prs";
    }
  })();
  if (!scope) return prompt;
  return [
    prompt,
    "",
    "REQUESTED SCOPE — this run was started by a comment command; the engine parsed it and",
    "nothing else from the comment is part of your task.",
    `Scope: ${scope}. Do not widen it.`,
  ].join("\n");
}

/**
 * The five module-source variants a Refactor run can be pinned to. `auto` (the
 * default) lets the engine pick the lowest-risk BEHAVIOUR-PRESERVING source
 * (b.2 → b.1 → b.3) and deliberately excludes the behaviour-altering b.4. The
 * other four map 1:1 onto the spec's b-variants and let the operator force one:
 *   - `same-repo`   → b.2 (a module already in this repo, `./modules/x`)
 *   - `org-repo`    → b.1 (a module in a separate org repo, fetched read-only)
 *   - `author`      → b.3 (mechanically extract a new module)
 *   - `third-party` → b.4 (adopt a registry/community module — ALTERS behaviour)
 * The value is structured SCOPE, never task text: the engine still owns the
 * Refactor prompt (the security boundary), and this only narrows which source
 * the agent may resolve to. See {@link withRefactorSource}.
 */
export type RefactorSource = "auto" | "same-repo" | "org-repo" | "author" | "third-party";

const REFACTOR_SOURCE_VALUES = new Set<RefactorSource>([
  "auto",
  "same-repo",
  "org-repo",
  "author",
  "third-party",
]);

/** Aliases the control plane / a workflow may use for a refactor_source value,
 * mapped to the canonical token. Lets the Cloud picker and a human workflow use
 * the variant ids (b1/b2/…) or friendlier words interchangeably. Keyed lowercase. */
const REFACTOR_SOURCE_ALIASES: Readonly<Record<string, RefactorSource>> = {
  b2: "same-repo",
  "same-repo-module": "same-repo",
  local: "same-repo",
  b1: "org-repo",
  "org-module-repo": "org-repo",
  git: "org-repo",
  "cross-repo": "org-repo",
  b3: "author",
  "author-module": "author",
  new: "author",
  extract: "author",
  b4: "third-party",
  thirdparty: "third-party",
  registry: "third-party",
  external: "third-party",
};

/** parse the `refactor_source` input into a canonical {@link RefactorSource}.
 * Unset → undefined (the consumer treats that as `auto`). An unknown value
 * warns and falls back to `auto` rather than hard-failing the run (mirrors how
 * an unknown `mode`/`model` degrades). */
export function parseRefactorSource(raw: string | undefined): RefactorSource | undefined {
  const v = raw?.trim().toLowerCase();
  if (!v) return undefined;
  if (REFACTOR_SOURCE_VALUES.has(v as RefactorSource)) return v as RefactorSource;
  const aliased = REFACTOR_SOURCE_ALIASES[v];
  if (aliased) return aliased;
  log.warning(
    `» unknown refactor_source "${raw}" — defaulting to auto (valid: auto, same-repo, org-repo, author, third-party)`,
  );
  return "auto";
}

/** the engine-owned directive appended for each pinned variant — the structured
 * counterpart of the variant text already in the vetted Refactor prompt. */
const REFACTOR_SOURCE_DIRECTIVES: Readonly<Record<RefactorSource, string>> = {
  auto: [
    "Resolve the module source automatically, lowest risk first: a module that already",
    "exists in THIS repo (b.2), else one in a separate org repo fetched READ-ONLY (b.1),",
    "else author a new one by mechanical extraction (b.3). Do NOT adopt a third-party /",
    "registry module (b.4): that ALTERS behaviour and is only permitted when the operator",
    "explicitly sets refactor_source to `third-party`. Ship only a refactor proven equivalent.",
  ].join("\n"),
  "same-repo": [
    "Use ONLY a module that already exists in THIS repository (variant b.2 — a local",
    "module called by its `call_source`, candidate `kind: local`). Do not author a new module, reach into",
    "another repo, or adopt a registry module. If no suitable in-repo module matches the",
    "cluster, report that and stop — do not fall back to another variant.",
  ].join("\n"),
  "org-repo": [
    "Use ONLY a module from the organisation's SEPARATE module repository (variant b.1 —",
    "a `git::…?ref=<pinned-sha>` source, candidate `kind: git`), fetched READ-ONLY via the",
    "supplied module-fetch credential. ⚠️ NEVER open a write PR against that module repo and",
    "NEVER edit its vendored code — fix any module-internal concern at the CALL SITE via",
    "inputs, or flag `fix needed in module repo <repo>`. If no org module matches, report and stop.",
  ].join("\n"),
  author: [
    "AUTHOR a new module by MECHANICAL extraction (variant b.3): move the cluster's existing",
    "resource blocks verbatim into `./modules/<name>/`, parameterise each hardcoded value into",
    "a `variable` with a SECURE default (or no default), expose the needed `output`s, and",
    "replace the root resources with a `module` call passing the original values. Do not adopt",
    "an external module; the equivalence check is the guardrail that proves you changed nothing.",
  ].join("\n"),
  "third-party": [
    "Adopt a THIRD-PARTY / registry module (variant b.4). This ALTERS behaviour: equivalence",
    "is FALSE and must NEVER be claimed. Follow the b.4 path — scan with external-module",
    "resolution ON (no finding-laundering), remediate module-sourced findings via INPUTS",
    "(`needs-fork` where no knob exists), pin the EXACT version (provenance), and ship",
    "`proposed — unproven` by default (banner + label), or a reviewed plan delta with opt-in creds.",
  ].join("\n"),
};

/**
 * Append the engine-owned module-source directive to a Refactor run's task when
 * the operator pinned a `refactor_source` variant (the Cloud refactor picker, or
 * the `refactor_source` action input). The task text stays engine-owned — only
 * the enum comes from the trusted dispatch/input — so this narrows WHICH source
 * the agent may resolve to without letting a customer author the prompt (the same
 * boundary as {@link withConcernFocus}). A no-op when the variant is unset (the
 * vetted prompt's own risk-ordered guidance applies).
 */
export function withRefactorSource(prompt: string, source: RefactorSource | undefined): string {
  if (!source) return prompt;
  return [
    prompt,
    "",
    `PINNED MODULE SOURCE — this run was dispatched with refactor_source: ${source}.`,
    REFACTOR_SOURCE_DIRECTIVES[source],
  ].join("\n");
}

/**
 * The languages a run's user-facing PROSE can be written in. English is the
 * source/default; the others are the L1 marketing languages — the same five
 * the Cloud ships translations for. This governs LLM-authored
 * explanations only — never the Terraform, the identifiers, or the evidence.
 */
export type UserFacingLanguage = "en" | "de" | "es" | "pl" | "ro";

/** English display name of each language, used in the vetted directive. */
const LANGUAGE_NAMES: Readonly<Record<UserFacingLanguage, string>> = {
  en: "English",
  de: "German",
  es: "Spanish",
  pl: "Polish",
  ro: "Romanian",
};

/** Friendly aliases the control plane / a workflow may send, mapped to the code.
 *  Keyed lowercase; an `en-*`/`de-*` regional tag collapses to its base language. */
const LANGUAGE_ALIASES: Readonly<Record<string, UserFacingLanguage>> = {
  english: "en",
  german: "de",
  deutsch: "de",
  spanish: "es",
  espanol: "es",
  castellano: "es",
  polish: "pl",
  polski: "pl",
  romanian: "ro",
  romana: "ro",
};

/** parse the `language:` input into a {@link UserFacingLanguage}. Unset → "en".
 * Accepts a code (`de`), a regional tag (`de-DE`), or a name (`German`). An
 * unknown value warns and falls back to "en" rather than hard-failing the run —
 * mirroring how an unknown `mode`/`model`/`refactor_source` degrades. */
export function parseLanguage(raw: string | undefined): UserFacingLanguage {
  const v = raw?.trim().toLowerCase();
  if (!v) return "en";
  const base = v.split(/[-_]/)[0] ?? v;
  if (base in LANGUAGE_NAMES) return base as UserFacingLanguage;
  const aliased = LANGUAGE_ALIASES[v] ?? LANGUAGE_ALIASES[base];
  if (aliased) return aliased;
  log.warning(
    `» unknown language "${raw}" — writing user-facing prose in English (valid: ${Object.keys(LANGUAGE_NAMES).join(", ")})`,
  );
  return "en";
}

/**
 * Append the engine-owned "write user-facing prose in <language>" directive to a
 * run's task. Structured enum input, never workflow prose — the engine still owns
 * the prompt (the security boundary, same as {@link withConcernFocus} /
 * {@link withRefactorSource}). A no-op for English (the default), so existing runs
 * are byte-for-byte unchanged. The directive is glossary-aware: it localizes the
 * EXPLANATIONS a human reads and holds every identifier, code block, path, rule
 * id, control name, and the product terms verbatim in English — so a translated
 * PR body never corrupts the Terraform it describes.
 */
export function withLanguageDirective(prompt: string, language: UserFacingLanguage): string {
  if (language === "en") return prompt;
  const name = LANGUAGE_NAMES[language];
  return [
    prompt,
    "",
    `USER-FACING LANGUAGE — write every explanation meant for a human reader (PR titles and`,
    `bodies, review-comment text, issue / dashboard notes, and the run summary) in ${name}.`,
    "This governs PROSE ONLY. Keep verbatim, in English: all Terraform identifiers and resource",
    "addresses, every code block / diff / file path / CLI command / log excerpt, scanner rule",
    "ids, severity tokens, and compliance control and framework names. Never translate the",
    `product names ${PRODUCT_NAME}, Remediate, Assess, or Refactor. Where ${name} has no established`,
    "technical term, keep the English one rather than inventing a translation.",
  ].join("\n");
}
