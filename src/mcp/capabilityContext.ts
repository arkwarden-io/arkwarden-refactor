import type { AgentId } from "#app/external";
import type { ToolState } from "#app/toolState";
import type { RunContextData } from "#app/utils/cloud/runContextData";
import type { ResolvedPayload } from "#app/utils/config/payload";
import type { OctokitWithPlugins } from "#app/utils/github/github";

/**
 * Capability contexts: the narrow, per-family subsets of the 28-field
 * `ToolContext` (see `mcp/server.ts`). Each interface is a structural subset, so
 * the full `ToolContext` is assignable to it — the server wires every tool with
 * one `ToolContext` and each factory sees only the capability it declares.
 *
 * The point is the TEST SURFACE. A git tool typed `GitToolContext` is unit-tested
 * by constructing seven real fields with real types — not a 28-field object cast
 * `as unknown as ToolContext`, whose cast hides whichever field the tool actually
 * reaches for. `LocalToolContext` (see `mcp/localContext.ts`) is the cwd-scoped
 * member of this same family; these three add the GitHub / git / cloud surfaces.
 *
 * `payload` and `toolState` stay their full shared types — they are legitimately
 * broad state carriers every family reads, and narrowing them buys nothing for
 * the test surface (a fixture builds them either way). What each interface drops
 * is the top-level capability fields a family never touches: a cloud tool needn't
 * fabricate an `octokit`, a git tool needn't fabricate an `apiToken`.
 */

/**
 * GitHub REST/GraphQL capability: the authenticated `octokit` client, the repo
 * coordinates it addresses, the installation token (raw-asset fetch), and the
 * review-surface fields (`agentId` for tool-ref rendering, `prApproveEnabled`).
 * The home of the ~15 issue/PR/review/comment/label tools.
 */
export interface GitHubToolContext {
  octokit: OctokitWithPlugins;
  githubInstallationToken: string;
  repo: RunContextData["repo"];
  payload: ResolvedPayload;
  toolState: ToolState;
  tmpdir: string;
  agentId: AgentId;
  prApproveEnabled: boolean;
}

/**
 * Git capability: the token pushes authenticate with, the single-flight re-minter
 * (`refreshGitToken`), the prepush lifecycle hook, and the repo/payload/state the
 * push guardrails read. No `octokit` — the git tools shell out, they don't call
 * the API.
 */
export interface GitToolContext {
  gitToken: string;
  // single-flight git-token re-minter, or undefined when re-minting isn't
  // possible (off-CI / external GH_TOKEN). Mirrors `ToolContext.refreshGitToken`.
  refreshGitToken?: ((stale: string) => Promise<string>) | undefined;
  prepushScript: string | null;
  repo: RunContextData["repo"];
  payload: ResolvedPayload;
  toolState: ToolState;
  // needed only so the git tools can hand this context to the push guardrails,
  // which spill a gitleaks report under tmpdir (see `mcp/guardrails.ts`).
  tmpdir: string;
}

/**
 * Cloud capability: the identity a tool presents to Infraweaver Cloud — the run's
 * `api_token` (a `iwvr_`/`tmpx_` bearer) and its `runId`. Consumed by the upload
 * tool and by `patchWorkflowRunFields`. See `utils/cloudClient.ts` (E3).
 */
export interface CloudToolContext {
  apiToken: string;
  runId: number | undefined;
}

/**
 * The write tools that create a GitHub artifact AND report its node-id back to
 * Cloud via `patchWorkflowRunFields` (create_pull_request, create_issue,
 * create_review, the plan-comment writers) genuinely span two capabilities: the
 * GitHub surface plus the cloud identity. Naming the intersection keeps their
 * signatures honest about both.
 */
export type GitHubWriteToolContext = GitHubToolContext & CloudToolContext;
