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
