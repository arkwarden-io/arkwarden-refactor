import type { PushPermission, ShellPermission } from "#app/external";
import { apiFetch } from "#app/utils/apiFetch";
import { isBackendConfigured } from "#app/utils/apiUrl";
import { log } from "#app/utils/cli";
import type { RepoContext } from "#app/utils/github";

export interface Mode {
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
  stopScript: string | null;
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
}

const defaultSettings: RepoSettings = {
  model: null,
  modes: [],
  setupScript: null,
  postCheckoutScript: null,
  prepushScript: null,
  stopScript: null,
  push: "restricted",
  shell: "restricted",
  prApproveEnabled: false,
  modeInstructions: {},
  learnings: null,
  learningsHeadings: [],
  envAllowlist: null,
};

const defaultRunContext: RunContext = {
  settings: defaultSettings,
  apiToken: "",
  oss: false,
  plan: "none",
  requiredControls: [],
};

function fellBackToDefaults(reason: string): RunContext {
  if (isBackendConfigured()) {
    log.warning(
      `» repo settings unavailable (${reason}); using defaults — Cloud policy (required controls, modes, model) is NOT applied for this run`,
    );
  }
  return defaultRunContext;
}

/**
 * Actionable hint for a 401/403 from the run-context call — by far the most common
 * setup mistake. A Cloud-connected workflow authenticates to Terramend Cloud one of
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
      `» Terramend Cloud rejected this run (HTTP ${status}) and NO GitHub Actions OIDC token was ` +
      "available. To report via the Terramend GitHub App (tokenless), add `id-token: write` to this " +
      "workflow's `permissions:` block — no secret needed. Or pass an `api_token` input (a tmnd_ org " +
      "token from the Cloud Tokens page) to use the org-token path instead. Until then this run can't " +
      "reach Cloud and runs as pure OSS (results stay in CI)."
    );
  }
  return (
    `» Terramend Cloud rejected this run's GitHub OIDC identity (HTTP ${status}). The OIDC token was ` +
    "sent, so `id-token: write` is set correctly — check instead that the Terramend GitHub App is " +
    "installed on this repository's owner, and that `GITHUB_OIDC_AUDIENCE` (if you set it) matches " +
    "the value configured in Terramend Cloud."
  );
}

/**
 * fetch run context from Terramend API
 * returns settings + API token for subsequent calls
 * returns defaults if fetch fails (warns when a backend was configured)
 */
export async function fetchRunContext(params: {
  token: string;
  repoContext: RepoContext;
  oidcToken?: string | undefined;
}): Promise<RunContext> {
  const timeoutMs = 30000;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${params.token}`,
    };
    if (params.oidcToken) {
      headers["X-GitHub-OIDC-Token"] = params.oidcToken;
    }

    const response = await apiFetch({
      path: `/api/repo/${params.repoContext.owner}/${params.repoContext.name}/run-context`,
      headers,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      if ((response.status === 401 || response.status === 403) && isBackendConfigured()) {
        log.warning(cloudAuthHint(response.status, params.oidcToken));
      }
      return fellBackToDefaults(`run-context HTTP ${response.status}`);
    }

    const data = (await response.json()) as {
      settings: RepoSettings | null;
      apiToken: string;
      oss?: boolean;
      plan?: AccountPlan;
      requiredControls?: string[];
    } | null;

    if (data === null) {
      return fellBackToDefaults("run-context returned no body");
    }

    return {
      settings: {
        ...defaultSettings,
        ...data.settings,
        modes: data.settings?.modes ?? [],
        setupScript: data.settings?.setupScript ?? null,
        postCheckoutScript: data.settings?.postCheckoutScript ?? null,
        prepushScript: data.settings?.prepushScript ?? null,
        stopScript: data.settings?.stopScript ?? null,
        learningsHeadings: data.settings?.learningsHeadings ?? [],
      },
      apiToken: data.apiToken,
      oss: data.oss ?? false,
      plan: data.plan ?? "none",
      requiredControls: Array.isArray(data.requiredControls) ? data.requiredControls : [],
    };
  } catch (err) {
    clearTimeout(timeoutId);
    return fellBackToDefaults(err instanceof Error ? err.message : "request failed");
  }
}