import { errorMessageOr } from "@arkwarden/core/errors";
import { isTransientServerError, parseRetryAfter, retry } from "@arkwarden/core/retry";
import { PRODUCT_NAME, TOKEN_PREFIX } from "#app/brand";
import type { PushPermission, ShellPermission } from "#app/external";
import { log } from "#app/utils/cli";
import { apiFetch } from "#app/utils/cloud/apiFetch";
import { isBackendConfigured } from "#app/utils/cloud/apiUrl";
import type { RepoContext } from "#app/utils/github/github";

interface Mode {
  id: string;
  name: string;
  description: string;
  prompt: string;
}

/**
 * server-parsed TOC entry for `Repo.learnings`. depth is 1-6 (h1-h6),
 * line numbers are 1-indexed against the raw body. computed by
 * `parseLearningsHeadings` in `utils/learningsToc.ts` (server side) and
 * shipped over the run-context JSON boundary; the canonical declaration
 * lives there. duplicated here because the action runtime can't reach
 * across into the proprietary root-level codebase, and the JSON wire
 * means typecheck can't enforce shape equality across both sides.
 */
export interface LearningsHeading {
  depth: 1 | 2 | 3 | 4 | 5 | 6;
  title: string;
  startLine: number;
  endLine: number;
}

export interface RepoSettings {
  model: string | null;
  modes: Mode[];
  setupScript: string | null;
  postCheckoutScript: string | null;
  prepushScript: string | null;
  push: PushPermission;
  shell: ShellPermission;
  prApproveEnabled: boolean;
  modeInstructions: Record<string, string>;
  learnings: string | null;
  learningsHeadings: LearningsHeading[];
  envAllowlist: string | null;
}

/**
 * Account-level billing plan. Orthogonal to repo-level OSS status. Mirrors
 * the server's `AccountPlan` in `utils/billing.ts`. `"none"` = free tier,
 * `"payg"` = card on file / pay-as-you-go.
 */
export type AccountPlan = "none" | "payg";

/**
 * Cloud-managed module credentials for this repo, entered once in the dashboard's
 * Refactor dialog and sealed at rest. Delivered over the authenticated, repo-scoped
 * run-context call (never the GitHub `repository_dispatch` payload). Used by the
 * engine only as a FALLBACK for the matching action inputs — an explicit
 * `module_fetch_token` / `registry_token` input always wins. Both fields optional;
 * absent on OSS / unmanaged runs or when none were stored.
 */
export interface ModuleCredentials {
  /** read-only PAT for a private cross-repo `git::` module (refactor b.1). */
  moduleFetchToken?: string;
  /** bearer token for a private Terraform registry module (refactor b.4). */
  registryToken?: string;
}

export interface RunContext {
  settings: RepoSettings;
  apiToken: string;
  oss: boolean;
  plan: AccountPlan;
  /**
   * The maintained-pack control ids this run's ORG marked MANDATORY in the Cloud
   * dashboard (the "required controls" policy). Org-scoped by construction — the
   * run-context call is authenticated to exactly one org + repo, so a run only
   * ever receives its own org's policy. Merged into the gate's `required_controls`
   * so an open finding on any of these fails CI regardless of severity. `[]` for
   * OSS / unmanaged runs.
   */
  requiredControls: string[];
  /** the org's proven-fix library — patterns (finding-type → proven
   *  transformation) captured from prior `✗→✓` proofs across the org's fleet,
   *  served so this run can offer them as priors for matching finding-types. An
   *  untrusted blob coerced engine-side (utils/fixMemory `coerceLibrary`). `[]`
   *  for OSS / unentitled / unconfigured runs. */
  provenFixes: unknown[];
  /** G7 the org's fleet-wide dismissal record — which rules this org has waived,
   *  across how many DISTINCT repos, with the reasons given. A SURFACING signal
   *  only: it reorders the low-severity tail and can neither suppress a finding
   *  nor change a verdict (see `terraform/noiseProfile`). An untrusted blob
   *  coerced engine-side, same posture as {@link RunContext.provenFixes}. `[]`
   *  for OSS / unentitled / unconfigured runs. */
  noiseProfile: unknown[];
  /** the org's fleet-wide record of provider-upgrade transforms that have
   *  already planned cleanly elsewhere — counters keyed by transform id, never
   *  another repo's configuration. Annotates a detected transform with how widely
   *  it has been proven. An untrusted blob coerced engine-side, same posture as
   *  {@link RunContext.provenFixes}. `[]` for OSS / unentitled / unconfigured runs. */
  provenTransforms: unknown[];
  /** the org's APPROVED authored policy rules (`PolicyRuleSpec`s), enforced by
   *  the engine's `policy-gate`. An untrusted blob validated engine-side
   *  (`coercePolicyRules`); `[]` for OSS / unconfigured runs. */
  policyRules: unknown[];
  /** true when the Cloud is configured but its policy did not reach this run (it did not
   *  answer, rejected the run, or no credential existed, as on a fork pull request), so
   *  `policyRules` and `requiredControls` are unknown rather than empty. Engine-side
   *  only; never on the wire. */
  policyRulesUnavailable?: boolean;
  /** true when the run-context request kept failing for a transient reason (5xx, 429, network)
   *  after its retries, so the org's plan is unknown. Engine-side only; never on the wire. */
  cloudUnreachable?: boolean;
  /** Cloud-managed module credentials (see {@link ModuleCredentials}); undefined
   *  when none are stored for this repo. */
  moduleCredentials?: ModuleCredentials;
}

const defaultSettings: RepoSettings = {
  model: null,
  modes: [],
  setupScript: null,
  postCheckoutScript: null,
  prepushScript: null,
  push: "restricted",
  shell: "restricted",
  prApproveEnabled: false,
  modeInstructions: {},
  learnings: null,
  learningsHeadings: [],
  envAllowlist: null,
};

/**
 * Settings the Cloud may not set. Each either runs code on the runner (the three
 * scripts), re-admits an environment variable the engine withholds
 * (`envAllowlist`, which overrides the sensitive-name deny) or loosens what the
 * agent may do (`shell`, `push`) or what the bot may do on the pull request
 * (`prApproveEnabled`: a Cloud-set `true` lets the bot submit APPROVE and
 * REQUEST_CHANGES reviews). A response from the network is not the repository
 * owner speaking, and a Cloud (or API_URL) that can write them reaches every
 * customer's CI. `shell`, `push` and `prApproveEnabled` (the `pr_approve` input) have a
 * workflow input; the scripts and the allowlist have none, so they stay at their
 * defaults until one is added.
 *
 * Deliberately NOT forbidden, because they steer the run without widening what
 * it may do (shell, push, tools and the spend limits come from the workflow
 * whatever these say):
 * - `model`: the `model` input and the payload override it, and the provider
 *   credentials and `max_run_*` limits are the workflow's. Managed models need it.
 * - `modes`, `modeInstructions`, `learnings`, `learningsHeadings`: prompt text
 *   and mode definitions the org keeps in the Cloud, which is what org policy is.
 *   They change what the agent attempts, never what it is permitted to do.
 */
export const NETWORK_FORBIDDEN_SETTINGS = [
  "setupScript",
  "postCheckoutScript",
  "prepushScript",
  "envAllowlist",
  "shell",
  "push",
  "prApproveEnabled",
] as const satisfies readonly (keyof RepoSettings)[];

/**
 * The run-context `settings` blob with every {@link NETWORK_FORBIDDEN_SETTINGS}
 * key put back to its default, and the names of the ones the response tried to
 * set to anything else, so the caller can warn. A value equal to the default
 * (`shell: "restricted"`) changes nothing and is dropped without a warning.
 */
export function sanitizeRepoSettings(rawSettings: unknown): {
  settings: RepoSettings;
  ignored: string[];
} {
  // the blob is untrusted: anything but an object is no settings at all, and each field
  // the engine reads is checked for the type it reads it as
  const raw: Partial<Record<keyof RepoSettings, unknown>> | undefined = isRecord(rawSettings)
    ? rawSettings
    : undefined;
  const ignored = NETWORK_FORBIDDEN_SETTINGS.filter(
    (key) => raw?.[key] != null && raw[key] !== defaultSettings[key],
  );
  const defaults = Object.fromEntries(
    NETWORK_FORBIDDEN_SETTINGS.map((key) => [key, defaultSettings[key]]),
  ) as Pick<RepoSettings, (typeof NETWORK_FORBIDDEN_SETTINGS)[number]>;
  const settings: RepoSettings = {
    ...defaultSettings,
    model: typeof raw?.model === "string" ? raw.model : null,
    modes: Array.isArray(raw?.modes) ? raw.modes.filter(isMode) : [],
    modeInstructions: stringRecord(raw?.modeInstructions),
    learnings: typeof raw?.learnings === "string" ? raw.learnings : null,
    learningsHeadings: Array.isArray(raw?.learningsHeadings)
      ? raw.learningsHeadings.filter(isLearningsHeading)
      : [],
    // last, so nothing in `raw` survives for these
    ...defaults,
  };
  return { settings, ignored };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMode(value: unknown): value is Mode {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.description === "string" &&
    typeof value.prompt === "string"
  );
}

function isLearningsHeading(value: unknown): value is LearningsHeading {
  return (
    isRecord(value) &&
    typeof value.depth === "number" &&
    value.depth >= 1 &&
    value.depth <= 6 &&
    typeof value.title === "string" &&
    typeof value.startLine === "number" &&
    typeof value.endLine === "number"
  );
}

/** the string-valued entries of an untrusted object; `{}` for anything else. */
function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

const defaultRunContext: RunContext = {
  settings: defaultSettings,
  apiToken: "",
  oss: false,
  plan: "none",
  requiredControls: [],
  provenFixes: [],
  noiseProfile: [],
  provenTransforms: [],
  policyRules: [],
};

/** what the Cloud said when it refused the run-context request for a missing token scope. */
type ScopeRefusal = { scope: string };

let scopeNotice: string | undefined;

/**
 * The run summary's note that the org's Cloud policy was not applied to this run (the Cloud
 * refused the token's scope, rejected the run's identity, did not answer, or no credential
 * was available at all, as for every fork pull request), or undefined when it was applied
 * or no Cloud is configured. Read after `fetchRunContext`; set by it.
 */
export function cloudScopeNotice(): string | undefined {
  return scopeNotice;
}

/**
 * A 403 whose body is the Cloud's `missing_scope` refusal (`{"code":"missing_scope",
 * "scope":"read"}`), as opposed to a 403 for an identity the Cloud does not know. The body is
 * untrusted: the scope is kept only when it looks like a scope name.
 */
async function readScopeRefusal(response: {
  json?: () => Promise<unknown>;
}): Promise<ScopeRefusal | undefined> {
  try {
    const body: unknown = await response.json?.();
    if (!isRecord(body) || body.code !== "missing_scope") return undefined;
    const scope = typeof body.scope === "string" ? body.scope.trim() : "";
    return { scope: /^[A-Za-z0-9:_.-]{1,40}$/.test(scope) ? scope : "(unnamed)" };
  } catch {
    return undefined;
  }
}

/**
 * The Cloud answered, and refused this run's token because it lacks a scope. That is a
 * configuration the repo owner can fix, not an unauthenticated run: said loudly, in the log
 * and the job summary, with the scope named, and the policy rules marked unavailable so the
 * run's report says policy was not applied instead of reading "no rules" as a pass.
 */
function refusedForScope(refusal: ScopeRefusal): RunContext {
  const message =
    `${PRODUCT_NAME} Cloud refused this run's token: it is missing the \`${refusal.scope}\` scope. ` +
    "The org's policy (required controls, approved rules, modes, model) was NOT applied for this run, " +
    "and the report says so. Issue the token again with that scope on the Cloud Tokens page.";
  log.warning(`» ${message}`);
  scopeNotice = ["### Cloud policy was not applied", "", message].join("\n");
  return { ...defaultRunContext, policyRulesUnavailable: true };
}

/** a failure reason as it may appear in the job summary: an error message can come from the
 *  network, so only plain characters are kept, and only the start of it. */
function summaryText(reason: string): string {
  return reason.replace(/[^\w .,:/()-]/g, " ").slice(0, 120);
}

/**
 * The Cloud is configured but its policy did not reach this run (no credential, an auth
 * rejection, 5xx, 429, network failure, empty body). The org's required controls and
 * approved rules are then UNKNOWN, not absent: `requiredControls` comes back empty
 * because there is nowhere to read them from, so the run is marked
 * `policyRulesUnavailable` and its summary says the policy was not applied, rather
 * than letting the gate read an empty list as "this org requires nothing". With no
 * Cloud configured (`API_URL` unset) there is no org policy and nothing to flag.
 */
function fellBackToDefaults(reason: string, unreachable = false): RunContext {
  if (!isBackendConfigured()) return defaultRunContext;
  const message =
    `${PRODUCT_NAME} Cloud policy was not applied to this run (${summaryText(reason)}). The org's mandatory ` +
    "required controls and approved rules are unknown, so a pass below does not cover them.";
  log.warning(
    `» repo settings unavailable (${reason}); using defaults — Cloud policy (required controls, modes, model) is NOT applied for this run`,
  );
  scopeNotice = ["### Cloud policy was not applied", "", message].join("\n");
  return {
    ...defaultRunContext,
    policyRulesUnavailable: true,
    ...(unreachable ? { cloudUnreachable: true } : {}),
  };
}

/**
 * Actionable hint for a 401/403 from the run-context call — by far the most common
 * setup mistake. A Cloud-connected workflow authenticates to ArkWarden Cloud one of
 * two ways: the tokenless GitHub App path (the engine mints a GitHub Actions OIDC
 * token, which needs `permissions: id-token: write`), or an org token passed as the
 * `api_token` input. With neither, Cloud only sees the workflow's GitHub job token —
 * which it can't use — and rejects the run, so reporting + learnings silently no-op.
 * The message is tailored to whether an OIDC token was even available this run, so we
 * don't tell someone to add a permission they already granted.
 */
function cloudAuthHint(status: number, oidcToken: string | undefined): string {
  if (!oidcToken) {
    return (
      `» ${PRODUCT_NAME} Cloud rejected this run (HTTP ${status}) and NO GitHub Actions OIDC token was ` +
      `available. To report via the ${PRODUCT_NAME} GitHub App (tokenless), add \`id-token: write\` to this ` +
      `workflow's \`permissions:\` block — no secret needed. Or pass an \`api_token\` input (a ${TOKEN_PREFIX} org ` +
      "token from the Cloud Tokens page) to use the org-token path instead. Until then this run can't " +
      "reach Cloud and runs as pure OSS (results stay in CI)."
    );
  }
  return (
    `» ${PRODUCT_NAME} Cloud rejected this run's GitHub OIDC identity (HTTP ${status}). The OIDC token was ` +
    `sent, so \`id-token: write\` is set correctly — check instead that the ${PRODUCT_NAME} GitHub App is ` +
    "installed on this repository's owner, and that `GITHUB_OIDC_AUDIENCE` (if you set it) matches " +
    `the value configured in ${PRODUCT_NAME} Cloud.`
  );
}

/** Coerce the untrusted run-context `moduleCredentials` blob into the typed shape,
 *  keeping only non-empty string values. Returns undefined when nothing usable is
 *  present (so the engine treats it as "no managed credentials"). */
export function parseModuleCredentials(
  raw: { moduleFetchToken?: unknown; registryToken?: unknown } | undefined,
): ModuleCredentials | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: ModuleCredentials = {};
  if (typeof raw.moduleFetchToken === "string" && raw.moduleFetchToken.trim())
    out.moduleFetchToken = raw.moduleFetchToken;
  if (typeof raw.registryToken === "string" && raw.registryToken.trim())
    out.registryToken = raw.registryToken;
  return out.moduleFetchToken || out.registryToken ? out : undefined;
}

/** the waits before the second and third attempt at the run-context request */
const RUN_CONTEXT_RETRY_DELAYS_MS = [1_000, 3_000] as const;

/**
 * fetch run context from ArkWarden API
 * returns settings + API token for subsequent calls
 * returns defaults if fetch fails (warns when a backend was configured), after retrying a
 * transient failure (5xx, 429, network)
 */
export async function fetchRunContext(params: {
  /** the org `api_token`, when one was given. Never the workflow's job token: that
   *  one authorises GitHub, is no good to Cloud, and must not leave the runner. */
  token?: string | undefined;
  repoContext: RepoContext;
  oidcToken?: string | undefined;
  /** the run's `fix_memory` input. When it is off the engine discards the org's
   *  proven-fix library, so the request says so (`fix_memory=0`) and the Cloud can
   *  skip reading it. Left out, the request is the one older engines send. */
  fixMemory?: boolean | undefined;
}): Promise<RunContext> {
  scopeNotice = undefined;
  // With neither credential there is nothing to authenticate with, and a request
  // would only announce the repository to a host nobody configured. A standalone
  // run gets the defaults at once, with no round trip.
  if (!params.token && !params.oidcToken) {
    if (isBackendConfigured()) log.warning(cloudAuthHint(401, undefined));
    return fellBackToDefaults("no api_token or OIDC token was available");
  }
  // no `signal`: apiFetch applies the cloud transport's default timeout
  try {
    const headers: Record<string, string> = {};
    if (params.token) headers.Authorization = `Bearer ${params.token}`;
    if (params.oidcToken) {
      headers["X-GitHub-OIDC-Token"] = params.oidcToken;
    }

    // a 5xx, a 429 or a dropped connection is retried: one blip must not cost the run the org's
    // policy (and the plan that decides which model it may use). The read is idempotent.
    let response: Awaited<ReturnType<typeof apiFetch>>;
    try {
      response = await retry(
        async () => {
          const res = await apiFetch({
            path: `/api/repo/${params.repoContext.owner}/${params.repoContext.name}/run-context${
              params.fixMemory === false ? "?fix_memory=0" : ""
            }`,
            headers,
          });
          if (res.status >= 500 || res.status === 429) {
            const error = new Error(`run-context HTTP ${res.status}`) as Error & {
              status: number;
              retryAfterMs?: number | undefined;
            };
            error.status = res.status;
            error.retryAfterMs = parseRetryAfter(res.headers?.get?.("retry-after"));
            throw error;
          }
          return res;
        },
        {
          delaysMs: RUN_CONTEXT_RETRY_DELAYS_MS,
          label: "run-context",
          // every status thrown above (a bare 500 included), and a dropped connection
          shouldRetry: (error) =>
            (error as { status?: number }).status === 429 || isTransientServerError(error),
        },
      );
    } catch (err) {
      return fellBackToDefaults(errorMessageOr(err, "request failed"), true);
    }

    if (!response.ok) {
      const refusal = response.status === 403 ? await readScopeRefusal(response) : undefined;
      if (refusal) return refusedForScope(refusal);
      if ((response.status === 401 || response.status === 403) && isBackendConfigured()) {
        log.warning(cloudAuthHint(response.status, params.oidcToken));
      }
      return fellBackToDefaults(`run-context HTTP ${response.status}`);
    }

    // untrusted: anything but a JSON object is not a run context, and is named as such
    // (the policy rules stay UNKNOWN, as for an empty body, rather than reading as none)
    const body: unknown = await response.json();
    if (body === null || body === undefined) {
      return fellBackToDefaults("run-context returned no body");
    }
    if (!isRecord(body)) {
      return fellBackToDefaults(
        `run-context body is ${Array.isArray(body) ? "an array" : typeof body}, not an object`,
      );
    }
    const data = body;

    const moduleCredentials = parseModuleCredentials(
      isRecord(data.moduleCredentials) ? data.moduleCredentials : undefined,
    );
    const { settings, ignored } = sanitizeRepoSettings(data.settings);
    if (ignored.length > 0) {
      log.warning(
        `» run-context tried to set ${ignored.join(", ")}; ignored — the network cannot set these. ` +
          "Only shell, push and prApproveEnabled have a workflow input (shell, push, pr_approve); " +
          "the scripts and the env allowlist have none and stay at their defaults",
      );
    }
    return {
      settings,
      // the response is untrusted: anything but a string is no token
      apiToken: typeof data.apiToken === "string" ? data.apiToken : "",
      oss: data.oss === true,
      plan: data.plan === "payg" ? "payg" : "none",
      requiredControls: Array.isArray(data.requiredControls)
        ? data.requiredControls.filter((id): id is string => typeof id === "string")
        : [],
      provenFixes: Array.isArray(data.provenFixes) ? data.provenFixes : [],
      provenTransforms: Array.isArray(data.provenTransforms) ? data.provenTransforms : [],
      noiseProfile: Array.isArray(data.noiseProfile) ? data.noiseProfile : [],
      policyRules: Array.isArray(data.policyRules) ? data.policyRules : [],
      ...(moduleCredentials ? { moduleCredentials } : {}),
    };
  } catch (err) {
    return fellBackToDefaults(errorMessageOr(err, "request failed"));
  }
}
