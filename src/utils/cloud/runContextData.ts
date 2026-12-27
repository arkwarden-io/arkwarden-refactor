import * as core from "@actions/core";
import { isTransientServerError, retry } from "@arkwarden/core/retry";
import type { Octokit } from "@octokit/rest";
import { PRODUCT_NAME } from "#app/brand";
import { log } from "#app/utils/cli";
import { cloudOidcAudience } from "#app/utils/cloud/apiUrl";
import {
  type AccountPlan,
  fetchRunContext,
  type ModuleCredentials,
  type RepoSettings,
} from "#app/utils/cloud/runContext";
import { mintOidcToken, type OctokitWithPlugins, parseRepoContext } from "#app/utils/github/github";
import packageJson from "#package.json" with { type: "json" };

export interface RunContextData {
  repo: {
    owner: string;
    name: string;
    data: Awaited<ReturnType<Octokit["repos"]["get"]>>["data"];
  };
  repoSettings: RepoSettings;
  apiToken: string;
  oss: boolean;
  plan: AccountPlan;
  /** The org's mandatory crosswalk-pack control ids (Cloud "required controls"
   *  policy), org-scoped via the authenticated run-context. Merged into the gate. */
  requiredControls: string[];
  /** the org's proven-fix library (untrusted blob; coerced engine-side).
   *  `[]` for OSS / unentitled runs. */
  provenFixes: unknown[];
  /** the org's proven provider-upgrade transforms (untrusted blob;
   *  coerced engine-side). Counters only — never another repo's configuration.
   *  `[]` for OSS / unentitled runs. */
  provenTransforms: unknown[];
  /** G7 the org's fleet-wide dismissal record (untrusted blob; coerced
   *  engine-side). Reorders surfacing only — never suppresses. `[]` for OSS /
   *  unentitled runs. */
  noiseProfile: unknown[];
  /** the org's approved authored policy rules (untrusted blob; validated
   *  engine-side). Enforced by `policy-gate`. `[]` for OSS / unconfigured runs. */
  policyRules: unknown[];
  /** the Cloud is configured but did not answer — `policyRules` is unknown. */
  policyRulesUnavailable?: boolean;
  /** the run-context request kept failing transiently, so the org's plan is unknown. */
  cloudUnreachable?: boolean;
  /** Cloud-managed module credentials for this repo (a read-only module-repo PAT /
   *  a private-registry token), entered in the dashboard's Refactor dialog. A
   *  fallback for the matching action inputs; an explicit input still wins.
   *  undefined when none are stored. */
  moduleCredentials?: ModuleCredentials;
  /** The approved Terraform modules the org keeps in the Cloud; the `module_catalogue`
   *  input and `.arkwarden.yml` win over it. undefined when there are none. */
  moduleCatalogue?: string;
}

interface ResolveRunContextDataParams {
  octokit: OctokitWithPlugins;
  token: string;
}

/**
 * initialize run context data: parse context, fetch repo info and settings
 */
export async function resolveRunContextData(
  params: ResolveRunContextDataParams,
): Promise<RunContextData> {
  log.info(`» running ${PRODUCT_NAME} v${packageJson.version}...`);

  const repoContext = parseRepoContext();

  // The org-token reporting path authenticates the run to Cloud with an `api_token`.
  // run-context is the FIRST Cloud call and happens before payload resolution, so
  // read the input here and use it as the run-context Bearer — the GitHub job token
  // is no good to Cloud (and is never sent there), so without this the org-token path would 401 on run-context
  // (and silently lose org policy/settings) even though its end-of-run report works.
  // The tokenless GitHub App (OIDC) path is the alternative when there is no
  // api_token. Mask it the moment we read it.
  const apiToken = core.getInput("api_token") || undefined;
  if (apiToken) core.setSecret(apiToken);

  let oidcToken: string | undefined;
  try {
    oidcToken = await mintOidcToken(cloudOidcAudience());
  } catch {
    // OIDC not available (local dev, non-actions environment, fork PRs)
  }

  const [repoResponse, runContext] = await Promise.all([
    // This runs at run startup, BEFORE the clean-error surface in main.ts, so a
    // transient GitHub 5xx here would reject the Promise.all and hard-crash the
    // run (while its sibling fetchRunContext degrades to defaults). Retry the
    // transient blip; a deterministic 4xx (e.g. 404 repo) still fails fast. #999.
    retry(() => params.octokit.repos.get({ owner: repoContext.owner, repo: repoContext.name }), {
      delaysMs: [100, 500],
      shouldRetry: isTransientServerError,
      label: "repos.get",
    }),
    // Cloud bearer = the api_token when set; on the App path the OIDC header alone
    // authenticates. The workflow's job token goes to GitHub only (octokit), never here.
    fetchRunContext({
      token: apiToken,
      repoContext,
      oidcToken,
      // the engine only reads the proven-fix library when this action input is on
      // (payload.fixMemory is parsed from the same input), so say so up front
      fixMemory: ["true", "1", "yes", "on"].includes(
        core.getInput("fix_memory").trim().toLowerCase(),
      ),
    }),
  ]);

  // The minted run token is a bearer for this repository's reports:
  // mask it the moment it arrives, like the org token above, so a debug line or a
  // tool's echo of it never prints it.
  if (runContext.apiToken) core.setSecret(runContext.apiToken);

  // Mask any Cloud-managed module credentials the moment they arrive — they are
  // real secrets (a PAT / registry token) and must never surface in a log line.
  if (runContext.moduleCredentials) {
    for (const v of [
      runContext.moduleCredentials.moduleFetchToken,
      runContext.moduleCredentials.registryToken,
    ]) {
      if (v) core.setSecret(v);
    }
  }

  return {
    repo: {
      owner: repoContext.owner,
      name: repoContext.name,
      data: repoResponse.data,
    },
    repoSettings: runContext.settings,
    apiToken: runContext.apiToken,
    oss: runContext.oss,
    plan: runContext.plan,
    requiredControls: runContext.requiredControls,
    provenFixes: runContext.provenFixes,
    provenTransforms: runContext.provenTransforms,
    noiseProfile: runContext.noiseProfile,
    policyRules: runContext.policyRules,
    ...(runContext.policyRulesUnavailable ? { policyRulesUnavailable: true } : {}),
    ...(runContext.cloudUnreachable ? { cloudUnreachable: true } : {}),
    ...(runContext.moduleCredentials ? { moduleCredentials: runContext.moduleCredentials } : {}),
    ...(runContext.moduleCatalogue ? { moduleCatalogue: runContext.moduleCatalogue } : {}),
  };
}
