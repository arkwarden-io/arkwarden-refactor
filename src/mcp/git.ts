import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { $git, $gitFetchWithDeepen } from "@arkwarden/ci/gitAuth";
import { errorMessage } from "@arkwarden/core/errors";
import { writeToolOutputFile } from "@arkwarden/sandbox/seal";
import { regex } from "arkregex";
import { type } from "arktype";
import { PRODUCT_NAME } from "#app/brand";
import type { PushPermission } from "#app/external";
import type { GitToolContext } from "#app/mcp/capabilityContext";
import {
  assertChangeValidatedAndProven,
  assertNoBlockedDestroy,
  assertNoForeignDialectIntroduced,
  assertNoFormattingChurn,
  assertNoLoosenedUpperBound,
  assertNoSecretsInDiff,
  assertNoUncoveredRename,
  assertNoUnreviewedMajorBump,
  assertNoVendoredModuleEdits,
  assertRefactorEquivalence,
  assertRemediationVerified,
  assertThirdPartyAdoptionOptIn,
  enforceCiPathBaseline,
  enforceProtectedPaths,
  enforceRemediationPaths,
  isBranchPerChangeMode,
  isEngineBranch,
  isGuardedModeName,
  noteWeakenedLifecycleGuards,
  readMovedRegistryModules,
  runMode,
  withChangedFilesMemo,
} from "#app/mcp/guardrails";
import { assertNoNewGatingFinding } from "#app/mcp/guardrails/newFindings";
import { PLAIN_PATHS_CONFIG, runStartSha } from "#app/mcp/guardrails/paths";
import { assertNoOutsiderText } from "#app/mcp/outsiderGuard";
import {
  confirmPush,
  confirmsPushIn,
  type PushConfirmation,
  type PushPlan,
} from "#app/mcp/pushConfirmation";
import { execute, tool } from "#app/mcp/shared";
import { assertWritableMode } from "#app/mcp/writableMode";
import { pushedHeadKey, type StoredPushDest } from "#app/toolState";
import { log } from "#app/utils/cli";
import { getTempDir } from "#app/utils/env";
import { gitExec, gitExecAsync } from "#app/utils/gitExec";
import { RefusalError } from "#app/utils/refusal";
import { executeLifecycleHook, type LifecycleHookFailure } from "#app/utils/run/lifecycle";

type PushDestination = {
  remoteName: string;
  remoteBranch: string;
  url: string;
};

/**
 * get where git would actually push this branch.
 * prefers the stored destination from toolState (set by checkout_pr) when it
 * matches the current branch, because git config reads can silently fail in
 * certain environments causing pushes to the wrong remote branch.
 *
 * falls back to reading branch.X.pushRemote and branch.X.merge from git config,
 * and finally to origin/<branch> for branches created without checkout_pr.
 */
function getPushDestination(
  branch: string,
  storedDest: StoredPushDest | undefined,
): PushDestination {
  // prefer stored destination from checkout_pr when it matches the current branch
  if (storedDest && storedDest.localBranch === branch) {
    log.debug(`using stored push destination: ${storedDest.remoteName}/${storedDest.remoteBranch}`);
    const url = gitExec(["remote", "get-url", "--push", storedDest.remoteName], {
      log: false,
    }).trim();
    return {
      remoteName: storedDest.remoteName,
      remoteBranch: storedDest.remoteBranch,
      url,
    };
  }

  // fall back to git config (for branches not created by checkout_pr)
  try {
    const pushRemote = gitExec(["config", `branch.${branch}.pushRemote`], {
      log: false,
    }).trim();
    const merge = gitExec(["config", `branch.${branch}.merge`], {
      log: false,
    }).trim();
    const remoteBranch = merge.replace(/^refs\/heads\//, "");
    const url = gitExec(["remote", "get-url", "--push", pushRemote], {
      log: false,
    }).trim();
    return { remoteName: pushRemote, remoteBranch, url };
  } catch {
    // no push config - branch was created locally without checkout_pr
    log.debug(`no push config for ${branch}, falling back to origin/${branch}`);
    const url = gitExec(["remote", "get-url", "--push", "origin"], {
      log: false,
    }).trim();
    return { remoteName: "origin", remoteBranch: branch, url };
  }
}

/**
 * normalize URL for comparison (handle .git suffix, case)
 */
function normalizeUrl(url: string): string {
  return url.replace(/\.git$/, "").toLowerCase();
}

// SECURITY: reject refs/branch names that begin with "-". git's parseopt
// accepts options intermixed with positional args, so a ref like
// "--upload-pack=evil" could be interpreted as a flag rather than a refspec.
export function rejectIfLeadingDash(value: string, kind: string): void {
  if (value.startsWith("-")) {
    throw new Error(`Blocked: ${kind} '${value}' starts with '-' — git could parse it as a flag.`);
  }
}

// a FULL object id only: git fetches a commit by id when the refspec source is a
// whole 40 (SHA-1) or 64 (SHA-256) hex string. A shorter hex string is never an
// object id to `git fetch` — it is looked up as a ref name — so a branch or tag
// called `deadbeef` or `20261205` is an ordinary name and stays fetchable.
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/**
 * SECURITY: a pull-request ref (`pull/N/head`, `refs/pull/N/merge`) resolves on
 * the base repository for a FORK's PR too, so fetching one puts a fork's code one
 * `git checkout FETCH_HEAD` away from the working tree without `checkout_pr`
 * ever seeing it — and `checkout_pr` is where a fork tree is marked untrusted, so
 * that terraform is never run on it. A PR is brought in through `checkout_pr`;
 * a refspec with a wildcard is refused too, because it would fetch those refs
 * along with the rest, and so is an object ID (a fork's PR commit is reachable by
 * its SHA on the base repository) or any ref outside heads/ and tags/.
 */
function rejectPullRefFetch(ref: string): void {
  for (const part of ref.split(":")) {
    const unplussed = part.replace(/^\+/, "");
    const name = unplussed.replace(/^refs\//, "");
    // GitHub serves a fork PR's commits through the base repository, so a bare
    // full object ID fetches one just as pull/N/head does; only branches and tags are
    // fetched here. A ref under refs/ must sit in heads/ or tags/.
    const outsideBranchesAndTags = unplussed.startsWith("refs/") && !/^(heads|tags)\//.test(name);
    if (
      name.startsWith("pull/") ||
      name.includes("*") ||
      OBJECT_ID.test(unplussed) ||
      outsideBranchesAndTags
    ) {
      throw new Error(
        `Blocked: git_fetch of '${ref}' — pull-request refs, object IDs, wildcard refspecs and refs outside heads/ and tags/ are not fetched here, because they can carry a fork's code into the working tree. Use checkout_pr to bring a pull request in.`,
      );
    }
  }
}

// SECURITY: branch inputs to push/delete must be bare branch names. a branch
// name like "refs/heads/main" bypasses the restricted-mode default-branch
// check below (which does exact-string compare against "main"), and symbolic
// refs (HEAD / FETCH_HEAD / ORIG_HEAD / MERGE_HEAD) would resolve to
// whatever commit those refs point at — both routes let an agent push to
// protected branches even under push: restricted. checkout_pr only ever
// stores bare names like "pr-123", so nothing legitimate relies on the
// refs/... form here.
const SYMBOLIC_REFS = new Set(["HEAD", "FETCH_HEAD", "ORIG_HEAD", "MERGE_HEAD", "@"]);
export function rejectSpecialRef(value: string, kind: string): void {
  rejectIfLeadingDash(value, kind);
  if (value.startsWith("refs/")) {
    throw new Error(
      `Blocked: ${kind} '${value}' is a fully-qualified ref path. Use a bare branch name (e.g. 'feature/foo' or 'main'), not a 'refs/heads/...' form.`,
    );
  }
  if (SYMBOLIC_REFS.has(value)) {
    throw new Error(
      `Blocked: ${kind} '${value}' is a git symbolic ref, not a branch name. Pass the resolved branch name (e.g. 'main'), or omit branchName to push the current branch.`,
    );
  }
  // SECURITY: git interprets ':' and leading '+' as refspec syntax, not as
  // part of a branch name. without this check, an agent under push:restricted
  // can smuggle a full refspec through branchName:
  //   - "evil:refs/heads/main"  → pushes local 'evil' to remote main
  //   - ":refs/heads/main"      → deletes remote main
  //   - ":other"                → deletes remote 'other' under push:restricted
  //   - "+main"                 → force-push refspec
  // the default-branch guard downstream is an exact-string compare, so any
  // character that lets git parse the value as <src>:<dst> (or as a force
  // prefix) bypasses it. git's own check-ref-format forbids ':', '+', '^',
  // '~', '?', '*', '[', '\\', and whitespace in branch names, so rejecting
  // them here cannot false-positive against a legitimate branch name.
  const BAD = /[:+^~?*[\\\s]/;
  const badMatch = value.match(BAD);
  if (badMatch) {
    throw new Error(
      `Blocked: ${kind} '${value}' contains '${badMatch[0]}', which git interprets as refspec/revision syntax, not as part of a branch name.`,
    );
  }
}

// SECURITY: validate tag names so the push_tags refspec can't be split into
// a <src>:<dst> refspec that targets a non-tag ref. without this, a tag like
// "foo:refs/heads/main" becomes "refs/tags/foo:refs/heads/main" and git
// pushes the local tag's commit to remote main — a back door around the
// branch-push rules in push_branch. keep the allow-list conservative (git's
// own check-ref-format forbids far more, but we only need enough to block
// refspec injection).
export function validateTagName(tag: string): void {
  rejectIfLeadingDash(tag, "tag");
  if (!/^[A-Za-z0-9._/-]+$/.test(tag)) {
    throw new Error(
      `Blocked: tag '${tag}' contains characters that could be parsed as a refspec or flag. Tags must match [A-Za-z0-9._/-]+.`,
    );
  }
}

/**
 * validate that the push destination matches expected URL.
 * pushUrl is set by setupGit (base repo) and updated by checkout_pr (fork repo).
 */
function validatePushDestination(ctx: GitToolContext, branch: string): PushDestination {
  const pushUrl = ctx.toolState.pushUrl;
  if (!pushUrl) throw new Error("pushUrl not set - setupGit must run before push_branch");

  const dest = getPushDestination(branch, ctx.toolState.pushDest);

  // The expected URL is per remote. `pushUrl` follows the last fork PR checked
  // out, but `origin` still names the base repository: a branch pushed to
  // origin after a fork checkout must be judged against that, not the fork.
  const expectedUrl =
    dest.remoteName === "origin" && ctx.toolState.originUrl ? ctx.toolState.originUrl : pushUrl;

  if (normalizeUrl(dest.url) !== normalizeUrl(expectedUrl)) {
    throw new Error(
      `Push blocked: destination does not match expected repository.\n` +
        `Expected: ${expectedUrl}\n` +
        `Actual: remote '${dest.remoteName}' -> ${dest.url}\n` +
        `Git configuration may have been tampered with, or a url.*.insteadOf rewrite is in effect.`,
    );
  }

  return dest;
}

/**
 * SECURITY: git_fetch authenticates to whatever `origin` names, and the askpass
 * answers a password prompt from any host with the run's token, so a repointed
 * origin would receive it. Like a push, a fetch goes ahead only while origin is
 * still the repository setupGit pointed it at; `get-url` reports the URL after
 * any `url.*.insteadOf` rewrite, so a rewrite is caught too.
 */
function validateFetchOrigin(ctx: GitToolContext): void {
  const expected = ctx.toolState.originUrl;
  if (!expected) throw new Error("originUrl not set - setupGit must run before git_fetch");
  const url = gitExec(["remote", "get-url", "origin"], { log: false }).trim();
  if (normalizeUrl(url) !== normalizeUrl(expected)) {
    throw new Error(
      `Fetch blocked: remote 'origin' -> ${url} is not the expected repository ${expected}.\n` +
        `Git configuration may have been tampered with, or a url.*.insteadOf rewrite is in effect.`,
    );
  }
}

const PushBranch = type({
  branchName: type.string
    .describe("The branch name to push (defaults to current branch)")
    .optional(),
  force: type.boolean.describe("Force push (use with caution)").default(false),
});

// classify an error from `$git("push", ...)` to decide retry vs. recovery
// vs. rethrow. exported for tests.
//
// - `concurrent-push`: server-side compare-and-swap failed because the ref
//   advanced between fetch and push. recovery is fetch + integrate + retry.
//   matches both the client-side detection (`fetch first` /
//   `non-fast-forward`) and the server-side detection (`cannot lock ref`
//   with `is at <SHA1> but expected <SHA2>`).
// - `transient`: network or upstream server hiccup (RPC failed mid-stream,
//   HTTP 5xx, early EOF, reset, timeout, dns flake). push is idempotent so
//   verbatim retry with backoff is safe.
// - `unknown`: anything else (including auth/permission/protected-branch
//   rejections). retrying these wastes time; surface to the caller.
//
// kept conservative: a misclassification of `unknown` -> `transient` would
// cause two extra round-trips on a permanently-failing push, while the
// reverse (true transient labeled `unknown`) just falls back to current
// behavior. so we only mark as transient when the error string is
// unambiguously a network/server-side fault, not a refusal.
export type PushErrorKind = "concurrent-push" | "transient" | "transient-auth" | "unknown";

const CONCURRENT_PUSH_PATTERNS = ["fetch first", "non-fast-forward", "cannot lock ref"] as const;

// network/server-side faults — the token is fine, the wire blipped. backoff-retry
// the SAME token.
const TRANSIENT_PATTERNS: RegExp[] = [
  /RPC failed/i,
  /early EOF/,
  /the remote end hung up unexpectedly/,
  /Connection reset/i,
  /Could not resolve host/i,
  /Operation timed out/i,
  /HTTP\/2 stream \d+ was not closed cleanly/i,
  /unexpected disconnect while reading sideband packet/i,
  // libcurl HTTP 5xx surfaced by git over https. matches both the
  // libcurl-style "The requested URL returned error: 502" and the more
  // recent "HTTP 502" wording. most 4xx is intentionally excluded —
  // 401/403/404 indicate auth/permission problems that are not
  // retry-safe — but 429 (rate-limited / abuse detection) IS retry-safe
  // and GitHub occasionally surfaces it on git push, so it's included
  // explicitly below.
  /HTTP 5\d\d/,
  /returned error: 5\d\d/i,
  /HTTP 429/,
  /returned error: 429/i,
];

// installation-token 401s on git push. GitHub installation tokens can 401 for
// seconds after minting while replicating; git push surfaces it as "Invalid
// username or token" (distinct from 403 permission denied). Kept as its own kind
// (separate from the network transients) so pushWithRetry can apply the re-mint
// cure (pullfrog #972) when a re-minter is available: GitHub can hand out a token
// its git edge never accepts, so the same token 401s for its whole life and
// same-token backoff can't recover — re-minting gets a fresh one. When no
// re-minter is available (off-CI / external GH_TOKEN) this still falls back to the
// same-token backoff (replication lag clears within the ~60s schedule).
const TRANSIENT_AUTH_PATTERNS: RegExp[] = [
  /Invalid username or token/,
  /Authentication failed for 'https:\/\/github\.com\//,
];

export function classifyPushError(msg: string): PushErrorKind {
  if (CONCURRENT_PUSH_PATTERNS.some((p) => msg.includes(p))) return "concurrent-push";
  if (TRANSIENT_AUTH_PATTERNS.some((p) => p.test(msg))) return "transient-auth";
  if (TRANSIENT_PATTERNS.some((p) => p.test(msg))) return "transient";
  return "unknown";
}

// exponential backoff delays before retry attempts 2-6. attempt 1 is the
// original push. total worst-case added latency: ~60s. larger than it looks
// like it needs to be, on purpose: github installation-token replication lag
// can exceed 20s, and the same token surfaces as "Invalid username or token"
// until it propagates to the push edge. re-minting does not help (a fresh
// token has the same lag), so the cure is to wait out the propagation with
// the same token. a short window reddens CI (notably the push-restricted
// e2e); ~60s rides it out while still bounding a permanently-failing push.
const TRANSIENT_RETRY_DELAYS_MS = [2000, 4000, 8000, 16000, 30000];

// spread a backoff delay over ±25% so several agents hit by the same upstream
// blip don't retry in lockstep.
const jitteredDelayMs = (baseMs: number): number =>
  Math.round(baseMs * (0.75 + Math.random() * 0.5));

/**
 * push with backoff retry on transient failures (network 5xx, connection
 * reset, and the freshly-minted-token 401 github surfaces as "Invalid
 * username or token" while the installation token replicates across edges —
 * see TRANSIENT_PATTERNS / TRANSIENT_AUTH_PATTERNS). concurrent-push and
 * permission rejections are not retried — they need caller intervention.
 *
 * shared by push_branch, push_tags, and delete_branch so all three are
 * equally resilient to github's post-mint replication lag. before this,
 * only push_branch retried, so a tag push or branch delete that happened to
 * hit an un-replicated edge failed outright even though the token was valid.
 *
 * `refreshGitToken` (when provided — CI only, pullfrog #972) re-mints a fresh
 * installation token on an auth-class 401 and retries with it on a short delay,
 * recovering from a token GitHub's git edge never accepts (which same-token
 * backoff can't fix). Without it, auth-class 401s fall back to the same-token
 * backoff used for network transients.
 */
async function pushWithRetry(
  args: string[],
  token: string,
  disableHooks: boolean,
  refreshGitToken?: (stale: string) => Promise<string>,
): Promise<string> {
  let currentToken = token;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= TRANSIENT_RETRY_DELAYS_MS.length; attempt++) {
    try {
      const result = await $git("push", args, { token: currentToken, disableHooks });
      if (attempt > 0) log.info(`push succeeded on attempt ${attempt + 1}`);
      // what git said, for a caller that reads it (a `--porcelain` push reports a new branch)
      return `${result?.stdout ?? ""}\n${result?.stderr ?? ""}`;
    } catch (err) {
      lastErr = err;
      const msg = errorMessage(err);
      const kind = classifyPushError(msg);

      // last attempt, or a non-retryable error (concurrent-push / unknown /
      // permission): surface to the caller.
      if (attempt >= TRANSIENT_RETRY_DELAYS_MS.length) throw err;

      // auth-class 401 with a re-minter available: re-acquire a fresh
      // installation token (the rejected one may be poisoned for its whole life,
      // so waiting it out can't recover) and retry with it on a short delay.
      if (kind === "transient-auth" && refreshGitToken) {
        let refreshed: string;
        try {
          refreshed = await refreshGitToken(currentToken);
        } catch (refreshErr) {
          log.warning(`push token re-mint failed: ${errorMessage(refreshErr)}`);
          throw err;
        }
        currentToken = refreshed;
        const delay = jitteredDelayMs(1000);
        log.info(
          `push attempt ${attempt + 1} failed (auth), re-minted token, retrying in ${delay}ms: ${msg.slice(0, 300)}`,
        );
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }

      // network transients (and auth-class 401s with no re-minter) ride the
      // exponential backoff with the same token. jitter avoids lockstep retries
      // when several agents are hit by the same upstream blip simultaneously.
      if (kind === "transient" || kind === "transient-auth") {
        const delay = jitteredDelayMs(TRANSIENT_RETRY_DELAYS_MS[attempt] ?? 5000);
        log.info(
          `push attempt ${attempt + 1} failed (transient), retrying in ${delay}ms: ${msg.slice(0, 300)}`,
        );
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * Whether the run may write to the remote through one of the push-side tools
 * (push_branch, push_tags, delete_branch), and the one place that decides it:
 *
 * - a write needs a chosen, committing mode (see {@link assertWritableMode});
 * - once the run has read text from somebody without write access, nothing it
 *   commits, tags or deletes leaves the machine: that text steers what the model
 *   writes, and a pushed tag can start a tag-triggered workflow on it;
 * - in a guarded mode a tag is never pushed (a mode opens a PR from a branch, it
 *   does not publish releases) and a branch is touched only inside the engine's
 *   own namespace, so a release branch, a person's branch or an existing tag is
 *   out of reach however the tool is called.
 *
 * `target` is the ref the call would write, when it is already known; push_branch
 * resolves its remote branch later and applies {@link assertEngineBranchOnly}
 * itself.
 */
export function assertRemoteWriteAllowed(
  ctx: GitToolContext,
  toolName: string,
  target?: { kind: "branch" | "tag"; name: string; pushedByRun?: boolean },
): void {
  assertWritableMode(ctx, toolName);

  if (ctx.toolState) {
    assertNoOutsiderText(
      ctx.toolState,
      toolName,
      "Nothing is pushed for the rest of this run; ask a maintainer to start a new run if the change should go out.",
    );
  }

  if (!target || !ctx.toolState || !isGuardedModeName(runMode(ctx))) return;
  if (target.kind === "tag") {
    throw new Error(
      `${toolName} blocked: tag '${target.name}' cannot be pushed in this mode. A guarded mode proposes its change as a pull request from a branch of its own; it does not create or move tags.`,
    );
  }
  assertEngineBranchOnly(toolName, target.name);
  if (target.pushedByRun === false) {
    throw new Error(
      `${toolName} blocked: '${target.name}' is a branch this run did not push. In this mode only a branch the run itself pushed can be deleted.`,
    );
  }
}

/** a guarded mode writes only to a branch of this engine's own naming. */
function assertEngineBranchOnly(toolName: string, branch: string): void {
  if (!isEngineBranch(branch)) {
    throw new Error(
      `${toolName} blocked: '${branch}' is not a branch this engine opens PRs from. In this mode ${toolName} only writes to a 'remediate/…', 'remediate-refactor/…' or 'arkwarden/…' branch${toolName === "push_branch" ? "; create one from your current commit and push that" : ""}.`,
    );
  }
}

/** Only `push: enabled` may write the default branch, by `git push` or through the API. */
export function mayNotWriteBranch(
  push: PushPermission | undefined,
  branch: string,
  defaultBranch: string,
): boolean {
  return push !== "enabled" && branch === defaultBranch;
}

export function PushBranchTool(ctx: GitToolContext) {
  const defaultBranch = ctx.repo.data.default_branch || "main";
  const pushPermission = ctx.payload.push;

  return tool({
    mutates: true,
    reach: "git",
    name: "push_branch",
    description:
      "Push the current branch to the remote repository. Omit branchName to push the current branch (recommended). " +
      'Example: `push_branch({})` to push the current branch. Example: `push_branch({ branchName: "pr-1" })` to push a specific local branch. ' +
      "If specifying branchName, use the LOCAL branch name (e.g., 'pr-1'), not the remote branch name. " +
      "The correct remote and remote branch are determined automatically from branch config set by checkout_pr. " +
      "Requires a clean working tree. Runs the repository prepush hook (if configured) — best-effort. If the hook fails, the tool returns the failure output and every subsequent call this run skips the hook. " +
      "Never force push unless explicitly requested. Pushes to the default branch are blocked in restricted mode. " +
      "If the response reports a timeout, the underlying push may have actually succeeded — verify with `git log origin/<branch>` (or this tool with command 'log') before retrying, otherwise you'll push a duplicate.",
    parameters: PushBranch,
    execute: execute(async ({ branchName, force }, context) => {
      // permission check
      if (pushPermission === "disabled") {
        throw new Error("Push is disabled. This repository is configured for read-only access.");
      }
      assertRemoteWriteAllowed(ctx, "push_branch");

      const branch = branchName || gitExec(["rev-parse", "--abbrev-ref", "HEAD"], { log: false });
      // check the resolved branch too — rev-parse could surface a weird current
      // branch name that would otherwise bypass the user-facing check. use
      // rejectSpecialRef so "refs/heads/main" and symbolic refs like HEAD
      // can't slip past the default-branch guard below.
      rejectSpecialRef(branch, "branch");

      // every guardrail below judges HEAD, so a write mode pushes the branch it
      // checked: naming another one would push commits nothing here inspected.
      if (branchName && isGuardedModeName(runMode(ctx))) {
        const current = gitExec(["rev-parse", "--abbrev-ref", "HEAD"], { log: false });
        if (current !== branchName) {
          throw new Error(
            `push blocked: '${branchName}' is not the checked-out branch ('${current}'). In this mode push_branch pushes the current branch, because that is what the guardrails check — check out '${branchName}' first, or omit branchName.`,
          );
        }
      }

      // Read what the gates need from a registry BEFORE the tree is checked and the commit is
      // resolved: from there to the last gate nothing waits, so nothing can change in between.
      await readMovedRegistryModules(ctx);

      // reject push if working tree is dirty — forces agent to commit or discard before pushing
      const status = gitExec(["status", "--porcelain"], { log: false });
      if (status) {
        throw new RefusalError(
          `push blocked: working tree is not clean (tracked changes and/or untracked files). commit, discard, or remove stray artifacts before pushing.\n\n` +
            `git status:\n${status}` +
            (ctx.toolState.prepushFailureCount > 0
              ? "\n\nnote: the prepush hook failed earlier this run — once the working tree is clean, push_branch will skip the hook."
              : ""),
          "blocked: the working tree has uncommitted changes",
        );
      }

      // resolve the commit to push ONCE, before the gates. Tool calls have no
      // mutex and subagents share the tree, so a parallel `reset --hard` or
      // `merge` could move the branch between the gates and the push: the push
      // below sends exactly this commit, and `assertTipUnmoved` refuses to go on
      // when the branch is no longer on it.
      const resolveTip = () =>
        gitExec(["rev-parse", "--verify", `refs/heads/${branch}^{commit}`], { log: false }).trim();
      const gatedSha = resolveTip();
      // The gates read the checked-out commit (`git diff base HEAD`), the push sends the
      // branch. They judge the same commit only while HEAD is on it: a parallel
      // `checkout` moves HEAD and leaves the branch where it is, and a branch that is not
      // the checked-out one was never inspected at all.
      const headIsGated = () =>
        gitExec(["rev-parse", "--verify", "HEAD^{commit}"], { log: false }).trim() === gatedSha;
      if (!headIsGated()) {
        throw new Error(
          `push blocked: '${branch}' (${gatedSha.slice(0, 12)}) is not the checked-out commit, and the checks judge the checked-out commit. Check '${branch}' out first, then call push_branch again.`,
        );
      }
      const assertTipUnmoved = (stage: string) => {
        if (!headIsGated()) {
          throw new Error(
            `push blocked: HEAD moved off '${branch}' (${gatedSha.slice(0, 12)}) ${stage}. The checks above judged the checked-out commit, so nothing was pushed. Check '${branch}' out again, then call push_branch again.`,
          );
        }
        const now = resolveTip();
        if (now !== gatedSha) {
          throw new Error(
            `push blocked: '${branch}' moved from ${gatedSha.slice(0, 12)} to ${now.slice(0, 12)} ${stage}. The checks above judged ${gatedSha.slice(0, 12)}, so nothing was pushed. Check the branch is where you expect, then call push_branch again.`,
          );
        }
      };

      // ONE `git diff` for the whole gate sequence. Each gate below derives its
      // evidence from the same changed-file list and used to ask git for it
      // itself; nothing here commits, so they can share one answer. The scope
      // ends with the sequence — see `withChangedFilesMemo`.
      withChangedFilesMemo(ctx, () => {
        // Remediate-mode guardrail: refuse to push if the run touched files
        // outside the Terraform allow-list. No-op in every other mode.
        enforceRemediationPaths(ctx);

        // every other committing mode: no workflow or agent-instruction file, unless the operator
        // named it in `allowed_paths`. No-op in a guarded mode, which has its own allow-list.
        enforceCiPathBaseline(ctx);

        // Remediate-mode guardrail: refuse to push if terraform_plan showed the
        // change would destroy/replace a stateful (data-bearing) resource, unless
        // the operator allowed it via `allow_replace`. No-op when no plan ran.
        assertNoBlockedDestroy(ctx);

        // Dependency guardrail: refuse to push if the diff moves a provider or
        // registry-module constraint across a MAJOR without the operator's
        // opt-in, or widens one so it floats across majors. Derived from git
        // rather than from a recorded tool result, so not calling
        // terraform_version_currency cannot bypass it.
        assertNoUnreviewedMajorBump(ctx);

        // an existing upper bound (`< 5.16.0`, written to keep a release out) is kept unless the
        // operator named the dependency in `allow_major_upgrade`. Derived from git, per directory.
        assertNoLoosenedUpperBound(ctx);

        // State-safety guardrail, EVERY guarded mode: refuse to push a diff that
        // renames a resource address without a `moved {}` block or an
        // `allow_replace` entry. Terraform applies a rename as a destroy and a
        // create; the destroy gate above cannot see it without a plan, and the
        // equivalence proof below covers only the two refactor modes.
        assertNoUncoveredRename(ctx);

        // not a refusal: a resource that lost `lifecycle { prevent_destroy }`, or whose
        // `ignore_changes` changed, makes the pull request carry `needs-human`, because no plan
        // or scan can see it.
        noteWeakenedLifecycleGuards(ctx);

        // Refactor-mode guardrail: refuse to push if terraform_equivalence_check
        // could not prove the refactor preserves behaviour — most critically an
        // uncovered `moved {}` block (a silent destroy/recreate). No-op when no
        // equivalence check ran (i.e. every non-refactor flow).
        assertRefactorEquivalence(ctx);

        // Remediate-mode guardrail: refuse to push a fix whose ✗→✓ re-scan
        // (terraform_verify_remediation) has not come back clean on THIS tree. No-op
        // outside the modes that fix findings.
        assertRemediationVerified(
          ctx,
          () => getPushDestination(branch, ctx.toolState.pushDest).remoteBranch,
        );

        // UpdateDependencies / ModernizeDeprecated / CostOptimization: no ✗→✓ re-scan covers them, so
        // refuse to push a change whose terraform_validate has not passed on THIS tree (and, for the
        // first two, that carries no proof). No-op in every other mode.
        assertChangeValidatedAndProven(ctx);

        // a file whose only change is formatting is churn the fix did not need: refuse it
        // (Refactor and the combined mode, which format as part of the job, are exempt)
        assertNoFormattingChurn(
          ctx,
          () => getPushDestination(branch, ctx.toolState.pushDest).remoteBranch,
        );

        // Refactor-mode guardrail: refuse to push a third-party module adoption
        // when `refactor_source` did not ask for one. Behaviour-altering by
        // construction, so it is the operator's call, not the agent's. No-op
        // when the run recorded no b.4 marker.
        assertThirdPartyAdoptionOptIn(ctx);

        // Refactor-mode guardrail: refuse to push if the run edited FETCHED
        // (vendored) module code — a b.1 cross-repo or b.4 registry module is
        // read-only; its concerns are fixed at the call site, never in the vendored
        // copy. No-op when nothing under the module cache changed.
        assertNoVendoredModuleEdits(ctx);

        // refuse to push if the run touched a path the operator marked
        // never-auto-modify via `protected_paths`. No-op when unset.
        enforceProtectedPaths(ctx);

        // Dialect guardrail: refuse to push syntax exclusive to a binary this
        // repository shows no sign of using — OpenTofu-only constructs written
        // into a Terraform repo (or Terraform 1.14-only ones into an OpenTofu
        // repo) parse here and fail at the customer's own `init`.
        //
        // Placed last among the git-derived gates on purpose. It is the only one
        // that walks the whole repository to build its evidence set, so that walk
        // is paid only by a push nothing cheaper has already refused; and it
        // deliberately fails OPEN on a missing run-start baseline, so it must sit
        // behind `enforceRemediationPaths`, which refuses that case outright —
        // ahead of it, it would only log a skip for a push that is dead anyway.
        // It stays before the secret scan so the optional gitleaks subprocess
        // remains the last thing a push pays for.
        assertNoForeignDialectIntroduced(ctx);

        // refuse to push if the diff inlines a literal secret (a fix must
        // reference a variable/secret store, never paste the value).
        assertNoSecretsInDiff(ctx);
      });
      // the modes with no ✗→✓ re-scan: the change must add no finding the gate fails on
      await assertNoNewGatingFinding(ctx);
      assertTipUnmoved("while the checks ran");

      // validate push destination matches expected URL
      const pushDest = validatePushDestination(ctx, branch);

      // backstop against subagent-induced cross-PR clobbers: a subagent
      // shares cwd + toolState with the orchestrator, so its `checkout_pr(N)`
      // moves HEAD to pr-N and persists pushDest pointing at the foreign
      // PR's remote branch. refuse pr-N → origin/<other> pushes unless this
      // run is itself scoped to PR N (zed-industries/cloud, 2026-05-18).
      const prBranchMatch = branch.match(/^pr-(\d+)$/);
      if (prBranchMatch && pushDest.remoteBranch !== branch) {
        const prNumber = Number(prBranchMatch[1]);
        const event = ctx.payload.event;
        const runScoped = event.is_pr === true && event.issue_number === prNumber;
        if (!runScoped) {
          throw new Error(
            `push blocked: local branch '${branch}' would push to '${pushDest.remoteName}/${pushDest.remoteBranch}', ` +
              `but this run is not scoped to PR #${prNumber}. ` +
              `the 'pr-${prNumber}' branch was created by a prior checkout_pr call (likely from a subagent — subagents share the working tree and toolState with the orchestrator). ` +
              `you have probably landed your commit on the wrong branch. ` +
              `switch to your own feature branch first (e.g. 'git checkout <feature-branch>') and then push. ` +
              `if the push to PR #${prNumber} is intentional, this run needs to be triggered against that PR.`,
          );
        }
      }

      // block pushes to default branch in restricted mode
      // The default branch is the BASE repository's. A fork PR's head branch is
      // often called `main` too, and pushing it updates that PR, not the base.
      const pushesToBase =
        !ctx.toolState.originUrl ||
        normalizeUrl(pushDest.url) === normalizeUrl(ctx.toolState.originUrl);
      if (pushesToBase && mayNotWriteBranch(pushPermission, pushDest.remoteBranch, defaultBranch)) {
        throw new Error(
          `Push blocked: cannot push directly to default branch '${pushDest.remoteBranch}'. ` +
            `Create a feature branch and open a PR instead.`,
        );
      }

      // `push: restricted` promises feature branches only. The default-branch check
      // above names one branch; outside a guarded mode (judged below) nothing else
      // stops a push to `release/1.x` or `develop`, or a force over either. A
      // restricted push may reach the engine's own namespace, the PR head branch
      // checkout_pr set up, or a branch this run already pushed; and a force may
      // only rewrite a branch this run pushed.
      if (pushPermission === "restricted") {
        const pushedByRun = ctx.toolState.pushedHeads?.has(
          pushedHeadKey(
            pushDest.remoteBranch,
            pushesToBase ? undefined : normalizeUrl(pushDest.url),
          ),
        );
        const isPrHead =
          ctx.toolState.pushDest?.remoteBranch === pushDest.remoteBranch &&
          ctx.toolState.pushDest.localBranch === branch;
        if (!isEngineBranch(pushDest.remoteBranch) && !isPrHead && !pushedByRun) {
          throw new Error(
            `Push blocked (push: restricted): '${pushDest.remoteBranch}' is not a feature branch of this run. ` +
              `Restricted pushes reach only a 'remediate/…', 'remediate-refactor/…' or 'arkwarden/…' branch, the branch of the pull request checked out with checkout_pr, or a branch this run already pushed. ` +
              `Create a branch such as 'arkwarden/<name>' from your current commit and push that.`,
          );
        }
        if (force && !pushedByRun) {
          throw new Error(
            `Push blocked (push: restricted): force-pushing '${pushDest.remoteBranch}' would rewrite history this run did not push. ` +
              `Restricted pushes never force over a branch the run did not create; push without force, or ask a maintainer for push: enabled.`,
          );
        }
      }

      // where this run's pushes of this branch are recorded: a fork's branch of the same
      // name is not origin's
      const pushedKey = pushedHeadKey(
        pushDest.remoteBranch,
        pushesToBase ? undefined : normalizeUrl(pushDest.url),
      );

      // a write mode proposes its change on a branch of this engine's own
      // naming, so it can neither extend nor (with force) overwrite a branch
      // that belongs to a person, such as a release branch. The default-branch
      // check above covers only one name; ownership is judged by the namespace.
      if (isGuardedModeName(runMode(ctx)))
        assertEngineBranchOnly("push_branch", pushDest.remoteBranch);

      // git never rejects a force push, so the another-change check after the
      // push never sees one: refuse up front to overwrite a branch this run
      // did not push.
      if (
        force &&
        isBranchPerChangeMode(runMode(ctx)) &&
        !ctx.toolState.pushedHeads?.has(pushedKey)
      ) {
        throw new Error(
          `push blocked: force-pushing '${pushDest.remoteBranch}' would overwrite a branch this run did not push — if it exists, it belongs to another change. Push this change to a NEW branch name, without force.`,
        );
      }

      // SECURITY: always push the fully-qualified refspec. A bare name is a
      // revision git resolves by its own rules, so "heads/main" (or a tag
      // named like a branch) would reach a ref the checks above never compared.
      // The source is the commit the gates judged, not the branch name: a
      // branch that moves during the prepush hook or the retry window cannot
      // change what is sent. The destination is fully qualified, so it only
      // reaches a branch of the name that was checked. A sha source sets no
      // upstream even with `-u`, so tracking is set explicitly after the push.
      const refspec = `${gatedSha}:refs/heads/${pushDest.remoteBranch}`;
      // `--porcelain` so the result says, in a fixed format, whether this push CREATED the branch
      const pushArgs = force
        ? ["--porcelain", "--force", pushDest.remoteName, refspec]
        : ["--porcelain", pushDest.remoteName, refspec];

      const prepushSkipped = ctx.toolState.prepushFailureCount > 0;
      if (prepushSkipped) {
        log.info(`» skipping prepush hook (failed earlier this run)`);
      } else if (ctx.prepushScript) {
        const prepushHook = await executeLifecycleHook({
          event: "prepush",
          script: ctx.prepushScript,
          shell: ctx.payload.shell,
        });
        if (prepushHook.failure) {
          ctx.toolState.prepushFailureCount += 1;
          throw new Error(buildPrepushFailureMessage(prepushHook.failure, ctx.payload.shell));
        }

        // re-verify clean working tree after prepush. a hook that writes tracked
        // files (formatter, type generator, build artifacts) would leave those
        // changes uncommitted — pushing now would silently drop them, and the
        // agent would report a "successful push" of code the hook had expected
        // to be included.
        const postHookStatus = gitExec(["status", "--porcelain"], {
          log: false,
        });
        if (postHookStatus) {
          throw new Error(
            `push blocked: the prepush hook modified the working tree. those changes are not included in the push. commit or discard them (or change the hook to not mutate tracked files) before retrying.\n\n` +
              `git status:\n${postHookStatus}`,
          );
        }
        assertTipUnmoved("while the prepush hook ran");
      }

      // Remediation modes: ask the person behind the client whether THIS change may be
      // pushed, bound to a digest of the patch and the destination. Last thing before the
      // push, so nothing that follows can change what was confirmed.
      let confirmation: PushConfirmation | undefined;
      if (confirmsPushIn(runMode(ctx))) {
        const planOf = (sha: string, withFiles: boolean, dest: PushDestination): PushPlan => {
          const base = runStartSha(ctx);
          const diff = (from: string, extra: string[]) =>
            gitExec(["diff", "--no-renames", ...extra, from, sha], {
              log: false,
              config: PLAIN_PATHS_CONFIG,
            });
          return {
            target: `${dest.remoteName} ${normalizeUrl(dest.url)} ${dest.remoteBranch}`,
            targetLabel: `${dest.remoteName}/${dest.remoteBranch}`,
            base,
            commit: sha,
            // no run-start commit to diff from: the digest then covers the commit alone
            patch: base
              ? diff(base, ["--binary", "--no-color", "--no-ext-diff", "--no-textconv"])
              : null,
            files: base && withFiles ? diff(base, ["--name-only"]).split("\n").filter(Boolean) : [],
          };
        };
        confirmation = await confirmPush({
          toolState: ctx.toolState,
          host: context,
          plan: planOf(gatedSha, true, pushDest),
          // the branch AND the destination as they are after the answer, not what was asked
          // about: the remote, its URL and the remote branch are part of the digest, so a
          // remote repointed while the question was open is refused
          recompute: () => planOf(resolveTip(), false, validatePushDestination(ctx, branch)),
        });
        assertTipUnmoved("while the confirmation was pending");
      }

      log.debug(`pushing ${branch} to ${pushDest.remoteName}/${pushDest.remoteBranch}`);
      if (force) {
        log.warning(`force pushing - this will overwrite remote history`);
      }

      // push is idempotent, so pushWithRetry rides out transient failures
      // (5xx, reset, freshly-minted-token 401). concurrent-push is not
      // transient — it surfaces here so we can render the integrate-and-retry
      // recovery the agent needs.
      let pushOutput = "";
      try {
        pushOutput = await pushWithRetry(
          pushArgs,
          ctx.gitToken,
          ctx.payload.shell !== "enabled",
          ctx.refreshGitToken,
        );
      } catch (err) {
        const msg = errorMessage(err);
        if (classifyPushError(msg) === "concurrent-push") {
          // In a mode that names a fresh branch per change, a remote branch this
          // run never pushed is another change's branch, not a concurrent push
          // of this one: integrating it would fold two changes into one PR, and
          // adopting it would propose work this run never checked. Remediate
          // names its branch after the concern group, and a re-run updates it.
          if (isBranchPerChangeMode(runMode(ctx)) && !ctx.toolState.pushedHeads?.has(pushedKey)) {
            throw new Error(
              `push rejected: a branch named '${pushDest.remoteBranch}' already exists on the remote, and this run did not push it — it belongs to another change (an earlier run's, or a person's).\n\n` +
                `do not fetch, merge, rebase onto or check out that branch. create a NEW branch name for this change from your current commit (git({ command: "checkout", args: ["-b", "${pushDest.remoteBranch}-2"] })) and push_branch again.`,
            );
          }
          // git rebase is blocked through the MCP tool when shell is disabled
          // (rebase --exec can execute arbitrary code). merge always works and
          // integrates remote changes cleanly, so suggest it as the default.
          const integrateStep =
            ctx.payload.shell === "disabled"
              ? `2. use the git tool to merge the remote branch into yours: git({ command: "merge", args: ["origin/${pushDest.remoteBranch}"] })`
              : `2. use the git tool to rebase or merge your changes on top: git({ command: "merge", args: ["origin/${pushDest.remoteBranch}"] }) (or 'rebase')`;
          throw new Error(
            `push rejected: the remote branch '${pushDest.remoteBranch}' has new commits you don't have locally (often a concurrent push to the same branch).\n\n` +
              `to resolve this:\n` +
              `1. use git_fetch to fetch the remote branch: git_fetch({ ref: "${pushDest.remoteBranch}" })\n` +
              `${integrateStep}\n` +
              `3. resolve any merge conflicts if needed\n` +
              `4. retry push_branch`,
          );
        }
        throw err;
      }

      // best-effort: the push is done, and tracking is only for `git status`.
      try {
        gitExec(
          ["branch", `--set-upstream-to=${pushDest.remoteName}/${pushDest.remoteBranch}`, branch],
          { log: false },
        );
      } catch (err) {
        log.debug(`could not set upstream for ${branch}: ${errorMessage(err)}`);
      }

      // record the commit that was pushed, not whatever HEAD is by now
      const pushedSha = gatedSha;
      ctx.toolState.pushedHeads ??= new Map();
      ctx.toolState.pushedHeads.set(pushedKey, pushedSha);
      // this run CREATED the remote branch (git said "[new branch]"): only then is it this run's to
      // take down again. An update of a branch that existed, or output git did not word that way, is
      // not recorded, and the end-of-run cleanup leaves that branch alone.
      if (/^\*\t[^\t]*\t\[new branch\]/m.test(pushOutput)) {
        ctx.toolState.createdRemoteBranches = new Set([
          ...(ctx.toolState.createdRemoteBranches ?? []),
          pushedKey,
        ]);
      }
      log.info(
        `» pushed branch ${branch} to ${pushDest.remoteName}/${pushDest.remoteBranch} (sha ${pushedSha})`,
      );

      const baseMsg = `successfully pushed ${branch} to ${pushDest.remoteName}/${pushDest.remoteBranch}`;
      const message = prepushSkipped
        ? `${baseMsg} (prepush hook skipped — failed earlier this run).`
        : baseMsg;

      return {
        success: true,
        branch,
        remoteBranch: pushDest.remoteBranch,
        remote: pushDest.remoteName,
        force,
        prepushSkipped,
        message,
        ...(confirmation
          ? { confirmation: confirmation.outcome, plan_digest: confirmation.digest }
          : {}),
      };
    }),
  });
}

/** agent-facing prepush failure message: script output + bypass guidance,
 * with no generic lifecycle retry advice (which would conflict). */
function buildPrepushFailureMessage(
  failure: LifecycleHookFailure,
  shell: GitToolContext["payload"]["shell"],
): string {
  const header =
    failure.kind === "exit"
      ? `prepush hook failed with exit code ${failure.exitCode}.\n\nscript output:\n${failure.output || "(empty)"}`
      : failure.kind === "timeout"
        ? `prepush hook timed out — the script is hung or doing too much work.`
        : `prepush hook failed to spawn: ${failure.spawnError}.`;

  const ifRealBug =
    shell === "disabled"
      ? `fix it before pushing again — shell access is disabled in this run, so you can't re-run the hook command yourself.`
      : `run the hook command yourself via the shell tool to iterate (push_branch will NOT re-run it).`;

  return (
    `${header}\n\n` +
    `this repo's prepush hook is best-effort: the next push_branch call will SKIP the hook and proceed. ` +
    `if the failure is unrelated to your changes (pre-existing breakage, flaky check), just call push_branch again. ` +
    `if it could be a real bug in your code, ${ifRealBug}`
  );
}

// commands that require authentication - redirect to dedicated tools.
// exported so tests can exercise the same table the runtime uses.
//
// note: the `pull` redirect intentionally does not mention `rebase` — under
// shell=disabled/restricted rebase is itself blocked by
// NOSHELL_BLOCKED_SUBCOMMANDS, so advertising it here would just send the
// agent into a second block. agents under shell=enabled who prefer rebase can
// invoke it directly; the redirect's job is to name the canonical alternative
// (merge), which works in all modes.
export const AUTH_REQUIRED_REDIRECT: Record<string, string> = {
  push: "use the push_branch tool instead — it handles authentication and permission checks.",
  fetch: "use the git_fetch tool instead — it handles authentication.",
  pull: "use git_fetch to fetch the remote ref, then call this git tool with command 'merge' locally.",
  clone: "the repository is already cloned. use checkout_pr for PR branches.",
};

// SECURITY: subcommands blocked unless shell is "enabled" (full operator trust).
// these subcommands are the primary escape vectors for arbitrary code execution.
// they must be blocked in RESTRICTED mode too, not just disabled: the restricted
// shell tool runs its children under `unshare --pid --fork --mount-proc` with a
// stripped env, but this git tool's `$` is a bare spawnSync in the parent node
// process's PID namespace — a `rebase --exec`/config-driver child spawned here
// can read /proc/<node-pid>/environ, which still holds live credentials
// (INPUT_TOKEN, GITHUB_TOKEN, the installation token, the model key). "the
// agent already has shell" is therefore NOT an equivalence argument in
// restricted mode; it only holds in enabled mode, where the operator granted
// unsandboxed shell anyway. blocking here also keeps `git config` from writing
// hook/filter/alias drivers into the real .git/config, which would otherwise
// fire unsandboxed in downstream workflow steps.
// exported so tests stay in sync with the runtime table.
export const NOSHELL_BLOCKED_SUBCOMMANDS: Record<string, string> = {
  config: "Blocked: git config can set up filter drivers or hooks that execute arbitrary code.",
  submodule:
    "Blocked: git submodule can reference malicious repositories and execute code on update.",
  "update-index":
    "Blocked: git update-index can modify index entries in ways that bypass file protections.",
  "filter-branch": "Blocked: git filter-branch executes arbitrary code on repository history.",
  replace: "Blocked: git replace can redirect object lookups.",
  // subcommands that accept --exec or similar flags for arbitrary code execution
  rebase:
    "Blocked: git rebase --exec can execute arbitrary shell commands. Use 'merge' instead to integrate remote changes.",
  bisect:
    "Blocked: git bisect run can execute arbitrary shell commands. Bisect by hand (bisect start/good/bad/reset) is not available through this tool either — ask the user to run the bisect if needed.",
  // difftool/mergetool exist to shell out to external diff/merge programs.
  // both accept `--extcmd` / `-x` (difftool) or configured tool commands
  // (mergetool) that run arbitrary code. NOSHELL_BLOCKED_ARGS catches the
  // long `--extcmd` form, but not the `-x` short form — and globally blocking
  // `-x` would false-positive on `git cherry-pick -x`. block the subcommands
  // wholesale instead; neither has a meaningful use in an automated agent
  // workflow (agents use `git diff` / `git show` for diffs and resolve
  // conflicts via file edits, not a TUI merge tool).
  difftool:
    "Blocked: git difftool runs an external diff program via --extcmd/-x or configured tool and can execute arbitrary shell commands. Use 'diff' (or 'show' for single commits) to inspect changes — those output directly and don't invoke an external tool.",
  mergetool:
    "Blocked: git mergetool runs an external merge program configured via mergetool.<name>.cmd and can execute arbitrary shell commands. Resolve conflicts by editing the files directly (conflict markers are written into the working tree) and then commit.",
  // --- native arbitrary-FILE-WRITE subcommands -------------------------
  // NOSHELL_BLOCKED_WRITE_ARGS only covers `--output`/`-o`. These write to a
  // caller-chosen destination by other means, and `bundle` takes the path as a
  // POSITIONAL argument — no flag-name check can ever catch that one, which is
  // why they are blocked by subcommand instead. All four were verified to write
  // outside the repository with stock git. None has a use in a Terraform
  // remediation workflow.
  "checkout-index":
    "Blocked: git checkout-index --prefix=<path> writes working-tree files to any location, bypassing the write gates. Read files with the read tool instead.",
  worktree:
    "Blocked: git worktree add <path> creates a full checkout at an arbitrary path, bypassing the write gates. Work in the existing checkout.",
  bundle:
    "Blocked: git bundle create <path> writes a repository archive to an arbitrary path, bypassing the write gates.",
  "fast-export":
    "Blocked: git fast-export --export-marks=<path> writes an arbitrary file, bypassing the write gates. Use 'log' or 'show' to inspect history.",
  "fast-import":
    "Blocked: git fast-import rewrites history from a stream and its --export-marks=<path> writes an arbitrary file.",
  // --- credential + external-program subcommands -----------------------
  // `credential fill` prints the stored credential for a host — the action
  // process holds a live installation token, so this is an exfiltration path,
  // not a write one. The rest each shell out to an external program chosen by
  // the caller (instaweb --httpd=, send-email --smtp-server=, the svn/p4
  // bridges), which is arbitrary code execution by another name.
  credential: `Blocked: git credential can print stored credentials for a host. ${PRODUCT_NAME}'s git authentication is handled by the dedicated push_branch / git_fetch tools.`,
  daemon: "Blocked: git daemon exposes the repository over the network.",
  instaweb:
    "Blocked: git instaweb --httpd=<cmd> executes an arbitrary program to serve the repository.",
  "send-email": "Blocked: git send-email --smtp-server=<path> executes an arbitrary local program.",
  svn: "Blocked: the git-svn bridge runs external programs and network operations outside the auth-handled tools.",
  p4: "Blocked: the git-p4 bridge runs external programs and network operations outside the auth-handled tools.",
  // `ls-remote --upload-pack=<cmd> .` and `archive --remote=. --exec=<cmd>`
  // both run the caller's program as the "remote" end of a local transport.
  // the flag list below catches those spellings, but each subcommand exists
  // to talk to a remote, which is git_fetch's job, so they go wholesale.
  "ls-remote":
    "Blocked: git ls-remote --upload-pack=<cmd> can execute arbitrary code. Use the git_fetch tool, then 'branch -r' or 'show-ref' to list remote refs.",
  archive:
    "Blocked: git archive --remote=<repo> --exec=<cmd> can execute arbitrary code, and its --output writes an arbitrary file. Use 'show' or 'ls-tree' to inspect a tree.",
  // `init --template=<dir> .` on the existing checkout copies <dir>/hooks/*
  // into .git/hooks, and `init <path>` creates a repository anywhere.
  init: "Blocked: the repository is already initialised. git init --template=<dir> installs hook scripts and git init <path> writes a repository to an arbitrary path.",
};

// SECURITY: outside `shell: enabled`, the ONLY subcommands this tool runs.
// The table above names the escape routes found so far, each with its own
// message, but every one of them was found by hand and git keeps adding ways to
// run a program or write a file. So the gate is an allowlist: what an agent
// needs to read the repository and change it locally, and nothing else. Leaving
// a subcommand out costs an agent a refusal that names the rest; letting an
// unknown one through can cost the run's tokens. Not here on purpose: `remote`
// (it repoints the origin the authenticated tools talk to), `config`,
// `submodule` and every subcommand that talks to a remote (the git_fetch and
// push_branch tools do that). The flag checks below still apply to these.
// exported so tests stay in sync with the runtime list.
export const NOSHELL_ALLOWED_SUBCOMMANDS: ReadonlySet<string> = new Set([
  // reading history and the tree
  "status",
  "log",
  "diff",
  "show",
  "blame",
  "grep",
  "ls-files",
  "ls-tree",
  "cat-file",
  "rev-parse",
  "rev-list",
  "merge-base",
  "show-ref",
  "for-each-ref",
  "describe",
  "name-rev",
  "shortlog",
  "reflog",
  "diff-tree",
  "range-diff",
  "check-ignore",
  "version",
  // changing the working tree and local history
  "add",
  "rm",
  "mv",
  "restore",
  "reset",
  "clean",
  "checkout",
  "switch",
  "branch",
  "commit",
  "merge",
  "cherry-pick",
  "revert",
  "stash",
  "tag",
  "apply",
  "format-patch",
]);

// SECURITY: subcommand-specific arg flags that execute code.
// blocked unless shell is "enabled" — see the rationale on
// NOSHELL_BLOCKED_SUBCOMMANDS above (the restricted shell sandbox does not
// extend to this tool's spawnSync, so these flags would run unsandboxed).
//
// NOTE: global git flags like -c and --config-env are NOT included here
// because they only work before the subcommand. in the MCP tool, the
// subcommand is always first, so -c in args is parsed as a subcommand flag
// (e.g., git log -c = combined diff format), not config injection.
// the subcommand check (rejecting "-" prefix) already blocks that attack.
//
// matched by `matchesLongFlag`: git's parse-options accepts any unambiguous
// PREFIX of a long option, so `--uplo=<cmd>` is `--upload-pack=<cmd>`. an
// argument whose option name is a prefix of a blocked flag is refused; one
// that merely starts the same way (--exclude vs --exec) is not.
// `--open-files-in-pager` is `git grep`'s: it runs the named program on the
// matching files. its short form `-O<cmd>` is checked by `opensGrepPager`.
// exported so tests stay in sync with the runtime flag set.
export const NOSHELL_BLOCKED_ARGS = [
  "--exec",
  "--extcmd",
  "--upload-pack",
  "--receive-pack",
  "--open-files-in-pager",
];

/**
 * Whether `arg` is the long option `flag`, in any spelling git accepts:
 * `--flag`, `--flag=<v>`, or an abbreviation of either (`--fl`, `--fl=<v>`).
 */
function matchesLongFlag(arg: string, flag: string): boolean {
  if (!arg.startsWith("--")) return false;
  const name = arg.slice(2).split("=", 1)[0] ?? "";
  return name !== "" && flag.slice(2).startsWith(name);
}

/** `git grep` options that take a value; in a bundle (`-eO`) the rest of the argument is that value. */
const GREP_VALUE_SHORT_OPTIONS = new Set(["e", "f", "A", "B", "C", "m"]);

/**
 * Whether `arg` is `git grep`'s `-O<cmd>`, alone or bundled after other short
 * options (`-iO<cmd>`), which opens the matching files in `<cmd>`.
 */
function opensGrepPager(command: string, arg: string): boolean {
  if (command !== "grep" || !/^-[^-]/.test(arg)) return false;
  for (const c of arg.slice(1)) {
    if (c === "O") return true;
    if (GREP_VALUE_SHORT_OPTIONS.has(c)) return false;
  }
  return false;
}

// SECURITY: arg flags that make git write an arbitrary file natively
// (`git diff --output=<path>`, `git log --output <path>`, `format-patch -o<dir>`).
// these bypass every write gate — the pretool write block and the read-only
// .git bind — so they get the same not-"enabled" gate as the code-exec flags.
// `-o` is matched as a PREFIX (git accepts the attached form `-o<path>`);
// double-dash flags like `--oneline`/`--orphan` don't match a single-dash
// prefix, so the only collateral is short-form `-o` itself (e.g. `git commit
// -o` — use the long form `--only` if genuinely needed).
// exported so tests stay in sync with the runtime flag set.
// `--export-marks`/`--import-marks` belong to fast-export/fast-import, which are
// blocked wholesale above; they are listed here too so the flag stays refused if
// either subcommand is ever unblocked, and so any other subcommand that grows
// them is covered without a second change.
// `--output-directory` is the long form of format-patch's `-o` (bugreport and
// diagnose take it too). `--unsafe-paths` lets `git apply` follow a patch's
// `../` paths out of the working tree.
const NOSHELL_BLOCKED_WRITE_ARGS = [
  "--output",
  "--output-directory",
  "--export-marks",
  "--import-marks",
  "--unsafe-paths",
];

/** true when `arg` is a native-file-write flag in any spelling `matchesLongFlag`
 * accepts, `-o`, or attached `-o<path>`. */
export function isBlockedWriteArg(arg: string): boolean {
  if (NOSHELL_BLOCKED_WRITE_ARGS.some((flag) => matchesLongFlag(arg, flag))) {
    return true;
  }
  return arg.startsWith("-o") && !arg.startsWith("--");
}

// SECURITY: this tool's git runs outside the shell sandbox, so anything it can be
// made to READ outside the repository (the agent credentials directory, a
// module-fetch SSH key, the engine's own files) leaves through its output or a
// commit. Three layers, because no list of flags is complete:
//
//   1. no path operand may leave the repository: an operand (anything that is not
//      an option, and everything after `--`) that is absolute, has a drive
//      prefix, has a `..` segment, or resolves through a symlink to outside the
//      repository root is refused. The same test applies to the value of any
//      `--option=value`, and to a short option's attached value.
//   2. the options that name a file to read are refused outright, however they
//      are spelled (abbreviated, `--opt=val`, `--opt val`).
//   3. for the subcommands that take a message, short options are read letter by
//      letter, so `-aF/etc/passwd` is the `-F` it is.
//
// exported so tests stay in sync with the runtime flag set.
const NOSHELL_BLOCKED_READ_ARGS = [
  "--no-index",
  "--contents",
  "--file",
  "--template",
  "--pathspec-from-file",
  "--exclude-from",
  "--exclude-per-directory",
  "--ignore-revs-file",
  "--signature-file",
  "--description-file",
];

// `--exclude` is a real pattern option (log, rev-list, grep) and an abbreviation
// of `--exclude-from`; git itself prefers the exact name.
const EXACT_OPTIONS_NOT_FILES = new Set(["exclude", "exclude-standard"]);

/** options whose value is free text, not a path: a message, a pattern, an author. */
const TEXT_VALUED_OPTIONS = new Set([
  "-m",
  "--message",
  "-e",
  "--grep",
  "-S",
  "-G",
  "--author",
  "--committer",
  "--since",
  "--until",
  "--format",
  "--pretty",
]);

/** single-dash letters that take a value, per subcommand: the rest of the argument is that value. */
const SHORT_VALUE_LETTERS: Record<string, ReadonlySet<string>> = {
  commit: new Set(["m", "C", "c", "F", "t", "u", "S"]),
  // `-s` is the sign flag and takes no value, so `-sF<path>` is `-s -F<path>`
  tag: new Set(["m", "F", "u", "n"]),
  merge: new Set(["m", "F", "X", "s", "S"]),
  grep: new Set(["e", "f", "A", "B", "C", "m"]),
};

/** short letters that name a file to read, per subcommand. */
const SHORT_FILE_LETTERS: Record<string, ReadonlySet<string>> = {
  commit: new Set(["F", "t"]),
  tag: new Set(["F"]),
  merge: new Set(["F"]),
  grep: new Set(["f"]),
  "ls-files": new Set(["X"]),
};

function isOutsideReadFlag(arg: string): boolean {
  if (!arg.startsWith("--")) return false;
  const name = arg.slice(2).split("=", 1)[0] ?? "";
  if (EXACT_OPTIONS_NOT_FILES.has(name)) return false;
  return NOSHELL_BLOCKED_READ_ARGS.some((flag) => matchesLongFlag(arg, flag));
}

/** whether a single-dash argument names a file to read, letter by letter like `opensGrepPager`. */
function bundlesFileReadLetter(command: string, arg: string): boolean {
  if (!/^-[^-]/.test(arg)) return false;
  const fileLetters = SHORT_FILE_LETTERS[command];
  if (!fileLetters) return false;
  const valueLetters = SHORT_VALUE_LETTERS[command] ?? new Set<string>();
  for (const letter of arg.slice(1)) {
    if (fileLetters.has(letter)) return true;
    // another value-taking letter: the rest of the argument is ITS value
    if (valueLetters.has(letter)) return false;
  }
  return false;
}

/** whether `value` is absolute, has a drive prefix or a `..` segment, or resolves outside `repoRoot`. */
export function escapesRepo(value: string, repoRoot: string): boolean {
  if (!value) return false;
  if (value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:([\\/]|$)/.test(value)) {
    return true;
  }
  if (value.split(/[\\/]/).includes("..")) return true;
  try {
    const root = realpathSync(repoRoot);
    const resolved = realpathSync(resolve(root, value));
    return resolved !== root && !resolved.startsWith(root + sep);
  } catch {
    // nothing at that path (a ref, a pattern, a file not created yet): no symlink to follow
    return false;
  }
}

/**
 * The first argument that would make this subcommand read outside the repository,
 * or undefined. See the notes above for the three layers it applies.
 */
export function findOutsideRead(
  command: string,
  args: readonly string[],
  repoRoot: string,
): string | undefined {
  let afterDashDash = false;
  let previous: string | undefined;
  for (const arg of args) {
    const exemptValue = previous !== undefined && TEXT_VALUED_OPTIONS.has(previous);
    previous = arg;
    if (!afterDashDash && arg === "--") {
      afterDashDash = true;
      continue;
    }
    if (afterDashDash || !arg.startsWith("-")) {
      if (!exemptValue && escapesRepo(arg, repoRoot)) return arg;
      continue;
    }
    if (isOutsideReadFlag(arg) || bundlesFileReadLetter(command, arg)) return arg;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (
        eq !== -1 &&
        !TEXT_VALUED_OPTIONS.has(arg.slice(0, eq)) &&
        escapesRepo(arg.slice(eq + 1), repoRoot)
      ) {
        return arg;
      }
    } else if (arg.length > 2) {
      // `-f/etc/x`, `-O../x`: an attached value that is a path out of the repository
      const attached = arg.slice(2);
      if (/^(\/|\\|[A-Za-z]:[\\/])/.test(attached) || attached.split(/[\\/]/).includes("..")) {
        return arg;
      }
    }
  }
  return undefined;
}

const COLLAPSE_THRESHOLD = 200;

/** above this, the full body is spilled to a tmp file and only a short head
 * preview is logged + returned inline. mirrors `capOutput` in `@arkwarden/sandbox/runner`
 * (which uses 5000 for shell commands; diff/log outputs need more headroom).
 * the operator log gets a single summary line instead of a 1000+ line dump. */
const MAX_GIT_OUTPUT_CHARS = 50_000;

/** read-only subcommands whose runtime grows with the history or the range they are given. */
const LONG_READ_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "diff",
  "log",
  "show",
  "blame",
  "grep",
  "range-diff",
  "rev-list",
  "shortlog",
  "diff-tree",
]);
const OVERFLOW_PREVIEW_LINES = 50;
/** absolute char cap on the inline preview, in case the first
 * `OVERFLOW_PREVIEW_LINES` lines contain a minified blob / binary diff /
 * single very long line that would blow the agent's context anyway. */
const OVERFLOW_PREVIEW_MAX_CHARS = 5_000;

/** detect refs in `git diff` args that would produce a symmetric (two-dot)
 * diff including the inverse of commits that landed on `<ref>` since the
 * branch forked. returns the offending arg + the ref that's ahead + count of
 * unmerged commits, or null if the call is safe. silently ignores args that
 * aren't refs (paths, pathspecs), three-dot ranges (those are merge-base
 * diffs, the correct shape), and any call passing `--merge-base` (git's own
 * shorthand for a merge-base diff, also safe). the failure mode this guards
 * against: a two-dot diff against a ref that has moved ahead reports the
 * OTHER branch's commits as if they were the agent's own work. */
function detectSymmetricDiffTrap(
  args: string[],
): { arg: string; aheadRef: string; ahead: number } | null {
  // git's own `--merge-base` flag (2.30+) produces a safe merge-base diff
  // regardless of the positional ref; the GHA runner has git 2.54.x.
  if (args.includes("--merge-base")) return null;
  // ignore everything after `--` (pathspec separator)
  const endIdx = args.indexOf("--");
  const positionals = (endIdx === -1 ? args : args.slice(0, endIdx)).filter(
    (a) => !a.startsWith("-"),
  );
  for (const p of positionals) {
    if (p.includes("...")) continue; // three-dot = merge-base diff, safe
    // bare ref `A`: implicit second side is HEAD; agent's intent is
    // "what my branch changed vs <ref>". fires when <ref> has commits HEAD
    // doesn't (branch behind base). diffs against an ancestor (HEAD ahead
    // of <ref>) are the legitimate "what did I add since X" case and must
    // not be blocked.
    //
    // two-dot range `A..B`: degenerate when one side is an ancestor of the
    // other (the tree diff equals the merge-base diff — safe). only the
    // truly-diverged case (BOTH sides have commits the other lacks) pulls
    // unwanted inverse-of-progress into the diff. shorthand expansions:
    // `A..` → `A..HEAD`, `..A` → `HEAD..A`.
    if (p.includes("..")) {
      const parts = p.split("..");
      if (parts.length !== 2) continue;
      const left = parts[0] || "HEAD";
      const right = parts[1] || "HEAD";
      const leftAhead = countAhead(right, left);
      const rightAhead = countAhead(left, right);
      if (leftAhead === null || rightAhead === null) continue;
      if (leftAhead > 0 && rightAhead > 0) {
        const aheadRef = leftAhead >= rightAhead ? left : right;
        return { arg: p, aheadRef, ahead: Math.max(leftAhead, rightAhead) };
      }
      continue;
    }
    const ahead = countAhead("HEAD", p);
    if (ahead === null) continue;
    if (ahead > 0) return { arg: p, aheadRef: p, ahead };
  }
  return null;
}

/** `rev-list --count head..base` = commits on `base` not on `head`. returns
 * null if either ref is unresolvable (probably a pathspec). */
function countAhead(head: string, base: string): number | null {
  try {
    const out = gitExec(["rev-list", "--count", `${head}..${base}`], {
      log: false,
    }).trim();
    const n = parseInt(out, 10);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** persist `output` to a tmp file and return an agent-facing string that
 * leads with a head preview and ends with a sentinel pointing at the path.
 * keeps the operator log to a single summary line for the overflow case. */
function spillGitOutput(params: {
  command: string;
  args: string[];
  output: string;
  lineCount: number;
}): { output: string; outputPath: string } {
  const tempDir = getTempDir();
  // the sandboxed shell can write to this directory, so the file is created exclusively
  // and never through a link planted at the name (the returned path is the one written)
  const outputPath = writeToolOutputFile(
    tempDir,
    `git-${params.command}-${randomUUID().slice(0, 8)}.txt`,
    params.output,
  );
  const previewByLines = params.output.split("\n").slice(0, OVERFLOW_PREVIEW_LINES).join("\n");
  const preview =
    previewByLines.length <= OVERFLOW_PREVIEW_MAX_CHARS
      ? previewByLines
      : `${previewByLines.slice(0, OVERFLOW_PREVIEW_MAX_CHARS)}…`;
  log.info(
    `» git ${params.command} ${params.args.join(" ")}: ${params.lineCount} lines / ${params.output.length} chars → ${outputPath}`,
  );
  return {
    output: `${preview}\n\n... [output truncated; full ${params.lineCount}-line / ${params.output.length}-char body saved to ${outputPath} — read selectively with \`read({ filePath: "${outputPath}" })\`] ...`,
    outputPath,
  };
}

// SECURITY: subcommand must match [a-z][a-z0-9-]* to reject flags passed as the subcommand.
// this blocks injection of global git options like -c, -C, --exec-path, --config-env, etc.
//
// critical attack: git -c "alias.x=!evil-command" x
//   -> sets alias "x" to a shell command via -c config injection, then runs it
//   -> achieves arbitrary code execution even with shell=disabled
const subcommandPattern = regex("^[a-z][a-z0-9-]*$");

// exported so the security tests validate against the REAL schema rather than a
// second copy of the pattern that could drift from it.
// a whole command line in `command` (`git checkout -b fix`), the way the shell
// tool takes one. Its subcommand is held to the same pattern once split.
const commandLinePattern = regex("^git\\s+[a-z][a-z0-9-]*(?:\\s.*)?$");

export const Git = type({
  command: type(subcommandPattern)
    .or(type(commandLinePattern))
    .describe("Git command (e.g., 'status', 'log', 'diff')")
    .optional(),
  args: type.string.array().describe("Additional arguments for the git command").optional(),
});

/**
 * A command line split into words the way a POSIX shell splits it, with no
 * expansion: a quote may open mid-word and is removed (`--message="a b"` is
 * the one word `--message=a b`), single quotes are literal, a backslash
 * escapes the next character outside them (inside double quotes only `"`,
 * `\`, `$` and `` ` ``), and adjacent parts join into one word. What a shell
 * would read differently — an unterminated quote, a trailing backslash, an
 * unquoted newline (a second command) — throws instead of being guessed at.
 */
function splitWords(line: string): string[] {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i);
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else word += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = undefined;
      else if (ch === "\\" && i + 1 < line.length && '"\\$`\n'.includes(line.charAt(i + 1))) {
        i += 1;
        if (line.charAt(i) !== "\n") word += line.charAt(i);
      } else word += ch;
    } else if (ch === " " || ch === "\t") {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else if (ch === "\n") {
      throw new Error(
        "command holds an unquoted newline — pass one git command per call, and quote a multi-line message",
      );
    } else if (ch === "\\") {
      if (i + 1 >= line.length) throw new Error("command ends in a backslash that escapes nothing");
      i += 1;
      if (line.charAt(i) === "\n") continue;
      word += line.charAt(i);
      inWord = true;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else {
      word += ch;
      inWord = true;
    }
  }
  if (quote) throw new Error(`command has an unterminated ${quote} quote`);
  if (inWord) words.push(word);
  return words;
}

/**
 * The subcommand and arguments of a call, however the model wrote it: the
 * subcommand alone (the documented form), a whole `git …` command line, or the
 * subcommand as the first of `args`. Models wrote the other two often enough
 * to cost a turn per run, and each is unambiguous. Leading `git` words are
 * dropped, so `{ command: "git", args: ["status"] }` is not `git git status`.
 * The subcommand is checked against the same pattern the schema uses — in
 * every form, the documented one included, so the check does not rest on the
 * schema alone — and a flag (`-c`, `-C`, `--exec-path`) can no more arrive
 * through `args[0]` or a command line than through `command`.
 */
export function normalizeGitCall(params: {
  command?: string | undefined;
  args?: string[] | undefined;
}): {
  command: string;
  args: string[];
} {
  const words =
    params.command === undefined
      ? []
      : /^git\s/.test(params.command)
        ? splitWords(params.command)
        : [params.command];
  words.push(...(params.args ?? []));
  while (words[0] === "git") words.shift();
  const [command, ...args] = words;
  if (command === undefined || !/^[a-z][a-z0-9-]*$/.test(command)) {
    throw new Error(
      `command must be a Git subcommand such as 'status' or 'checkout' (was "${command ?? ""}")`,
    );
  }
  return { command, args };
}

export function GitTool(ctx: GitToolContext) {
  return tool({
    name: "git",
    description:
      "Run a git subcommand. `command` is the subcommand ONLY — never repeat it inside `args`. " +
      "`args` is optional; omit it entirely for no-flag invocations like plain `git status`. " +
      'Example: `git({ command: "status" })` for plain `git status`. ' +
      'Example: `git({ command: "log", args: ["--oneline", "-n", "20"] })`. ' +
      'Example: `git({ command: "diff", args: ["--merge-base", "origin/main"] })` — merge-base diff including uncommitted edits (single MCP call). ' +
      'Example: `git({ command: "diff", args: ["origin/main...HEAD"] })` — three-dot, committed-only changes vs merge-base. ' +
      "For PR-scope diffs ALWAYS use `--merge-base <base>` or three-dot `<base>...HEAD`. " +
      "Bare `<base>` and two-dot `<base>..HEAD` are symmetric (working-tree-or-HEAD vs ref): when your branch is behind `<base>` they include the inverse of every commit on `<base>` you lack — pure noise, and this tool will reject those forms when the divergence is detected. " +
      "Output >50K chars is spilled to a tmp file; the tool returns a head preview + path you can `read` selectively. " +
      "For push/fetch, use the dedicated MCP tools (push_branch, git_fetch). " +
      "git pull is not available — use git_fetch then this tool with command 'merge'.",
    parameters: Git,
    execute: execute(async (params) => {
      const { command, args } = normalizeGitCall(params);

      // guard: {command:"status",args:["status"]} → `git status status`, where
      // git silently treats args[0] as a pathspec. when nothing matches the
      // path, status prints "nothing to commit, working tree clean" even on a
      // dirty tree — a real model failure mode that burned a ~$3 run before
      // self-correction. generalises to every subcommand (`diff diff`,
      // `log log`, etc.).
      if (args[0]?.toLowerCase() === command.toLowerCase()) {
        throw new Error(
          `git ${command}: '${args[0]}' duplicates the subcommand — drop args[0] ` +
            `(the subcommand only belongs in 'command'). git would otherwise parse it as ` +
            `a pathspec and silently return empty/clean output when nothing matches. ` +
            `if you really meant a pathspec named '${args[0]}', use args: ["--", "${args[0]}"].`,
        );
      }

      const redirect = AUTH_REQUIRED_REDIRECT[command];
      if (redirect) {
        throw new Error(`git ${command} is not available through this tool — ${redirect}`);
      }

      // SECURITY: block code-executing subcommands/flags unless shell is
      // "enabled". this applies in RESTRICTED mode too: the restricted shell
      // tool sandboxes its children (`unshare --pid --mount-proc`, stripped
      // env), but this tool's `$` is a bare spawnSync in the parent process's
      // PID namespace — a child spawned via `rebase --exec` or a config-driven
      // hook could read /proc/<node-pid>/environ and exfiltrate the live
      // tokens the action process still holds. see NOSHELL_BLOCKED_SUBCOMMANDS.
      if (ctx.payload.shell !== "enabled") {
        const hint =
          ctx.payload.shell === "restricted"
            ? " If you genuinely need this, run it via the sandboxed shell tool instead."
            : "";
        const blocked = NOSHELL_BLOCKED_SUBCOMMANDS[command];
        if (blocked) throw new Error(`${blocked}${hint}`);
        if (!NOSHELL_ALLOWED_SUBCOMMANDS.has(command)) {
          throw new Error(
            `Blocked: git ${command} is not one of the subcommands this tool runs without shell: enabled ` +
              `(${[...NOSHELL_ALLOWED_SUBCOMMANDS].join(", ")}). Use git_fetch or push_branch to reach the remote.${hint}`,
          );
        }

        // and anything that makes git read outside the repository
        const outside = findOutsideRead(command, args, ctx.payload.cwd ?? process.cwd());
        if (outside !== undefined) {
          throw new Error(
            `Blocked: '${outside}' makes git read a file outside the repository, which this tool's git (outside the sandbox) must not, and is not allowed.`,
          );
        }

        // block subcommand-specific flags that execute arbitrary code
        for (const arg of args) {
          const isBlocked =
            NOSHELL_BLOCKED_ARGS.some((flag) => matchesLongFlag(arg, flag)) ||
            opensGrepPager(command, arg);
          if (isBlocked) {
            throw new Error(
              `Blocked: '${arg}' flag can execute arbitrary code and is not allowed.`,
            );
          }
          // block native-file-write flags (`--output`, `-o<path>`) — they
          // bypass the write gates and the read-only .git bind.
          if (isBlockedWriteArg(arg)) {
            throw new Error(
              `Blocked: '${arg}' makes git write an arbitrary file, bypassing write protections, and is not allowed.`,
            );
          }
        }
      }

      // reject symmetric (two-dot or bare-ref) diffs whose endpoints have
      // commits each other doesn't — those include the *inverse* of every
      // commit on the diverged side, ballooning the diff and confusing
      // reviewer subagents. three-dot (`A...B`) and `--merge-base` are
      // always allowed (both produce merge-base diffs).
      if (command === "diff") {
        const trap = detectSymmetricDiffTrap(args);
        if (trap) {
          throw new Error(
            `git diff '${trap.arg}' would include the inverse of ${trap.ahead} commit(s) on '${trap.aheadRef}' that aren't on the other side — that's a symmetric tree diff full of upstream noise, not your branch's own changes.\n\n` +
              `use one of:\n` +
              `  - git diff --merge-base ${trap.aheadRef}     (one MCP call; merge-base diff, includes uncommitted edits)\n` +
              `  - git diff ${trap.aheadRef}...HEAD            (three-dot; merge-base diff of committed-only changes)\n\n` +
              `if you ALSO need the PR's pre-formatted diff, the orchestrator's checkout_pr response includes a \`diffPath\` you can \`read\` directly without invoking git at all.`,
          );
        }
      }

      // `git merge-base --is-ancestor` uses exit codes as data: 0 = ancestor,
      // 1 = not-an-ancestor, >1 = real error. Surface the binary answer
      // instead of throwing on exit 1. see #766.
      // SECURITY: in EVERY tier, run no hooks and none of the other programs the checkout can
      // name. this spawn is outside the sandbox, in the action's own PID namespace, and the
      // hooks it would run come from the checkout (a husky/lefthook install in an earlier
      // step points core.hooksPath at scripts the PR controls): under `shell: enabled` too, a
      // hook there could read /proc/<action-pid>/environ. the same goes for the user and
      // system git config, `core.fsmonitor` and the rest of GIT_PROGRAM_PINS, and any
      // non-https transport: `gitExec` closes all of them (see utils/gitExec.ts). the sandboxed
      // shell tool is where a repository's hooks run, inside the namespace.
      const argv = ["-c", "core.hooksPath=/dev/null", command, ...args];
      const run = gitExec;
      const runAsync = gitExecAsync;
      const gitOptions = { log: false };

      if (command === "merge-base" && args.includes("--is-ancestor")) {
        let isAncestor = true;
        run(argv, {
          ...gitOptions,
          onError: (r) => {
            if (r.status === 1) {
              isAncestor = false;
              return;
            }
            const detail = [r.stderr, r.stdout]
              .map((s) => s.trim())
              .filter(Boolean)
              .join("\n");
            throw new Error(
              `git merge-base --is-ancestor failed (exit ${r.status}): ${detail || "Unknown error"}`,
            );
          },
        });
        return { success: true, isAncestor };
      }

      // reads that walk history or diff a large range can run for seconds: they
      // must not hold the event loop (the other tools, the heartbeat). Anything
      // that changes the checkout stays on the blocking call, so two of those
      // never overlap.
      const output = LONG_READ_SUBCOMMANDS.has(command)
        ? await runAsync(argv, gitOptions)
        : run(argv, gitOptions);
      const lineCount = output.split("\n").length;
      if (output.length > MAX_GIT_OUTPUT_CHARS) {
        const spilled = spillGitOutput({ command, args, output, lineCount });
        return {
          success: true,
          output: spilled.output,
          outputPath: spilled.outputPath,
        };
      }
      if (lineCount > COLLAPSE_THRESHOLD) {
        log.group(`git ${command} output (${lineCount} lines)`, () => {
          log.info(output);
        });
      } else if (output) {
        log.info(output);
      }

      return { success: true, output };
    }),
  });
}

const GitFetch = type({
  ref: type.string.describe(
    "Ref to fetch: branch name or tag (a pull request is brought in with checkout_pr)",
  ),
  depth: type.number.describe("Fetch depth (for shallow clones)").optional(),
});

export function GitFetchTool(ctx: GitToolContext) {
  return tool({
    name: "git_fetch",
    description:
      "Fetch refs from remote repository. Use this instead of git fetch directly. " +
      'Example: `git_fetch({ ref: "main" })`. With depth: `git_fetch({ ref: "main", depth: 1 })`. ' +
      "Pull-request refs (`pull/N/head`) are refused: use checkout_pr to bring a pull request in.",
    parameters: GitFetch,
    execute: execute(async (params) => {
      rejectIfLeadingDash(params.ref, "ref");
      rejectPullRefFetch(params.ref);
      validateFetchOrigin(ctx);
      const fetchArgs = ["--no-tags", "origin", params.ref];
      if (params.depth !== undefined) {
        fetchArgs.push(`--depth=${params.depth}`);
      }
      await $gitFetchWithDeepen(fetchArgs, { token: ctx.gitToken }, "git_fetch");
      return { success: true, ref: params.ref };
    }),
  });
}

const DeleteBranch = type({
  branchName: type.string.describe("Remote branch to delete"),
});

export function DeleteBranchTool(ctx: GitToolContext) {
  const pushPermission = ctx.payload.push;
  const defaultBranch = ctx.repo.data.default_branch || "main";

  return tool({
    mutates: true,
    reach: "git",
    name: "delete_branch",
    description:
      "Delete a remote branch. Requires push: enabled permission. " +
      "Deletion of the repository's default branch is always blocked regardless of permission mode.",
    parameters: DeleteBranch,
    execute: execute(async (params) => {
      if (pushPermission !== "enabled") {
        throw new Error(
          "Branch deletion requires push: enabled permission. " +
            "Current mode only allows pushing to non-protected branches.",
        );
      }
      // delete_branch is already gated on push: enabled, but also block the
      // refs/heads/... and symbolic-ref forms so this tool can't be tricked
      // into deleting a protected ref that wouldn't match a bare-name check.
      rejectSpecialRef(params.branchName, "branchName");
      assertRemoteWriteAllowed(ctx, "delete_branch", {
        kind: "branch",
        name: params.branchName,
        pushedByRun: ctx.toolState?.pushedHeads?.has(pushedHeadKey(params.branchName)) ?? false,
      });

      // defense-in-depth: deleting the default branch is catastrophic and
      // unlike pushing to main it has no easy revert path (GitHub retains
      // refs for 30 days but restoring requires the reflog or a direct SHA).
      // push: enabled authorizes pushes, not wholesale removal of the
      // repository's primary branch. block it locally even if GitHub branch
      // protection would also reject — some repos disable protection on
      // default branches and we should not rely on that config for safety.
      if (params.branchName === defaultBranch) {
        throw new Error(
          `Blocked: cannot delete the default branch '${defaultBranch}'. ` +
            `If you really need to delete or rename it, do it manually via the repository settings.`,
        );
      }

      // use refs/heads/<name> explicitly so a same-named tag can't be deleted
      // by accident. `push --delete <bare-name>` resolves against both remote
      // branches and tags; a tag-only match would silently remove the tag.
      // rejectSpecialRef guarantees branchName is a bare name, so the
      // branchName construction here can't collide with user-supplied refs.
      await pushWithRetry(
        ["origin", "--delete", `refs/heads/${params.branchName}`],
        ctx.gitToken,
        ctx.payload.shell !== "enabled",
        ctx.refreshGitToken,
      );
      log.info(`» deleted branch ${params.branchName}`);
      return { success: true, deleted: params.branchName };
    }),
  });
}

const PushTags = type({
  tag: type.string.describe("Tag name to push"),
  force: type.boolean.describe("Force push the tag").default(false),
});

export function PushTagsTool(ctx: GitToolContext) {
  const pushPermission = ctx.payload.push;

  return tool({
    mutates: true,
    reach: "git",
    name: "push_tags",
    description: "Push a tag to remote. Requires push: enabled permission.",
    parameters: PushTags,
    execute: execute(async (params) => {
      if (pushPermission !== "enabled") {
        throw new Error(
          "Tag pushing requires push: enabled permission. " +
            "Current mode only allows pushing branches.",
        );
      }
      validateTagName(params.tag);
      assertRemoteWriteAllowed(ctx, "push_tags", { kind: "tag", name: params.tag });
      const pushArgs = [...(params.force ? ["-f"] : []), "origin", `refs/tags/${params.tag}`];
      await pushWithRetry(
        pushArgs,
        ctx.gitToken,
        ctx.payload.shell !== "enabled",
        ctx.refreshGitToken,
      );
      log.info(`» pushed tag ${params.tag}`);
      return { success: true, tag: params.tag };
    }),
  });
}
