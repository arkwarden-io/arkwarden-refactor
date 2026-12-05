/**
 * Single source of truth for the product brand on the engine side.
 *
 * Every user-visible product name, slug, prefix, and brand-derived filename
 * must come from this module — a rebrand (or a white-label build) is then a
 * handful of one-line edits here. The one permitted exception is `action.yml`,
 * which is static YAML and cannot import; src/brand.test.ts asserts it stays
 * in sync with these values.
 *
 * The reviewer subagent name is NOT defined here — it is a separate sub-brand
 * owned by `REVIEWER_AGENT_NAME` in src/agents/reviewer.ts.
 */

/** Display name — PR bodies, review comments, run summaries, agent labels. */
export const PRODUCT_NAME = "ArkWarden";

/** Lowercase wordmark — package/dir names, CLI usage strings, slugs. */
export const PRODUCT_SLUG = "arkwarden";

/** Installed command name (package.json `bin`) — usage text, help, and the npx bootstrap. */
export const CLI_BIN = `${PRODUCT_SLUG}-refactor`;

/** PR comment trigger, e.g. `@arkwarden fix`. */
export const COMMENT_COMMAND = `@${PRODUCT_SLUG}`;

/** SARIF `driver.name`, CycloneDX VEX tool component, evidence `tool.name` —
 * the emitted artifacts all use the lowercase wordmark. */
export const TOOL_NAME = PRODUCT_SLUG;

/** Cloud API token prefix — must match the Cloud UI's `TOKEN_PREFIX`. */
export const TOKEN_PREFIX = "akw_";

/** Prefix for all brand-scoped environment variables. */
export const ENV_PREFIX = "ARKWARDEN_";

/** Primary domain — the Cloud API's default host and bearer-credential allowlist root. */
export const PRIMARY_DOMAIN = "arkwarden.io";
/** Default Cloud API base URL. */
export const DEFAULT_API_URL = `https://${PRIMARY_DOMAIN}`;
/** Docs base URL, used in in-product setup links. Path form, not a `docs.`
 *  subdomain: the docs live on the main site (arkwarden-cloud serves `/docs`),
 *  and no `docs.` DNS record exists — subdomain links would 404 outright. */
export const DOCS_URL = `https://${PRIMARY_DOMAIN}/docs`;
/**
 * Deep links into the docs site that in-product messages print.
 *
 * Centralised because five destinations are printed from eleven call sites
 * across three files — a docs restructure should be one edit here, not a grep.
 *
 * Every value is a REAL page plus a REAL anchor on the docs site. The earlier
 * form invented standalone pages (`/docs/bedrock`, `/docs/keys`, …) that were
 * never written, so each link 404'd at exactly the moment it mattered: the user
 * reading it is mid-way through a broken setup. `tests/docs-deep-links.test.ts`
 * in the Cloud repo pins that every anchor below still exists.
 */
export const DOC_LINKS = {
  /** Routing a run through AWS Bedrock. */
  bedrock: `${DOCS_URL}/models#amazon-bedrock`,
  /** Routing a run through Google Vertex AI. */
  vertex: `${DOCS_URL}/models#google-vertex-ai`,
  /** Pointing a run at any OpenAI-compatible endpoint. */
  openaiCompatible: `${DOCS_URL}/models#openai-compatible`,
  /** Where provider API keys go, and what a rejected key means. */
  providerKeys: `${DOCS_URL}/models#provider-keys`,
  /** The full workflow `permissions:` template. */
  workflowPermissions: `${DOCS_URL}/configuration#required-permissions`,
} as const;
/** Status-page subdomain, linked from transient-error messages. */
export const STATUS_URL = `https://status.${PRIMARY_DOMAIN}`;
/** Asset-hosting subdomain, used for static images embedded in PR/issue markdown. */
export const UPLOADS_URL = `https://uploads.${PRIMARY_DOMAIN}`;

// ---------------------------------------------------------------------------
// Brand-derived filenames (repo config, state, and emitted artifacts).
// ---------------------------------------------------------------------------

/** Repo config file (YAML). */
export const CONFIG_FILE = `.${PRODUCT_SLUG}.yml`;
/** Repo config file (`.yaml` spelling variant). */
export const CONFIG_FILE_YAML = `.${PRODUCT_SLUG}.yaml`;
/** Repo config file (JSON variant). */
export const CONFIG_FILE_JSON = `.${PRODUCT_SLUG}.json`;
/** Committed baseline of accepted pre-existing findings. */
export const BASELINE_FILE = `.${PRODUCT_SLUG}.baseline.json`;
/** Committed fix-library (proven-fix recall) file — the repo's own copy of the
 *  Fix library the Cloud dashboard shows. */
export const FIX_MEMORY_FILE = `.${PRODUCT_SLUG}.fix-library.json`;
/** Repo-committed reviewer learnings file seeded by the server. */
export const LEARNINGS_FILE = `${PRODUCT_SLUG}-learnings.md`;
/** Rolling PR summary snapshot file. */
export const SUMMARY_FILE = `${PRODUCT_SLUG}-summary.md`;
/** Signed evidence bundle. */
export const EVIDENCE_FILE = `${PRODUCT_SLUG}-evidence.json`;
/** Detached signature for the evidence bundle. */
export const EVIDENCE_SIG_FILE = `${EVIDENCE_FILE}.sig`;
/** SARIF report. */
export const SARIF_FILE = `${PRODUCT_SLUG}.sarif`;
/** CycloneDX VEX document. */
export const VEX_FILE = `${PRODUCT_SLUG}-vex.cdx.json`;
/** OSCAL Assessment Results document. */
export const OSCAL_FILE = `${PRODUCT_SLUG}-oscal.json`;
/** What each remediation push was confirmed with, in the signed evidence bundle. */
export const PUSH_CONFIRMATIONS_FILE = `${PRODUCT_SLUG}-push-confirmations.json`;
/** Credential-free cost-analysis artifact committed to the PR. */
export const COST_FILE = "cost.md";

// ---------------------------------------------------------------------------
// Brand-derived identities.
// ---------------------------------------------------------------------------

/** The product's GitHub App bot login. */
export const BOT_LOGIN = `${PRODUCT_SLUG}[bot]`;
/** The bot's GitHub noreply commit-author email. */
export const BOT_EMAIL = `${BOT_LOGIN}@users.noreply.github.com`;
/** Default GitHub Actions OIDC audience for the product API. */
export const OIDC_AUDIENCE = `${PRODUCT_SLUG}-api`;
