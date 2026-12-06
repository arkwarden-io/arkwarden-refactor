import { fenceUntrusted } from "#app/mcp/untrustedContent";
import type { ToolState } from "#app/toolState";
import { isArkwarden } from "#app/utils/config/payload";

/**
 * Third-party text the read tools hand the model, and what reading it costs the run.
 *
 * The run-start trust model decides push, approval and learnings from the
 * triggering event alone. But an issue comment, a PR body or a review thread is
 * written by whoever could post it — on a public repository, anybody — and the
 * read tools deliver it mid-run, to a run a collaborator started. Two deterministic
 * controls follow, neither of which asks the model to resist:
 *
 *  - the text is quoted inside {@link fenceUntrusted}, so it cannot continue as
 *    the tool's own prose;
 *  - a run that read text from someone with no write relationship to the
 *    repository is marked (`toolState.untrustedTextReason`), and persists no
 *    learnings: what the model writes after such a read is served to every later
 *    run of the repository, including ones that hold write authority.
 */

/** Repository permissions that mean the account can write to the repository. */
const WRITE_PERMISSIONS = new Set(["admin", "maintain", "write"]);

/** The workflow token's identity: the engine's own comments, relayed. */
const WORKFLOW_TOKEN_BOT = "github-actions";

export interface Authored {
  login?: string | null | undefined;
  /** REST `author_association` / GraphQL `authorAssociation`: informational only, never trusted */
  association?: string | null | undefined;
  /** REST `user.type` / GraphQL `__typename` */
  type?: string | null | undefined;
}

/** What a read needs to resolve an author's real permission on the run's repository. */
export interface OutsiderRun {
  toolState: Pick<ToolState, "untrustedTextReason">;
  octokit: {
    rest: {
      repos: {
        getCollaboratorPermissionLevel: (params: {
          owner: string;
          repo: string;
          username: string;
        }) => Promise<{ data: { permission?: string | null; role_name?: string | null } }>;
      };
    };
  };
  repo: { owner: string; name: string };
}

/** login -> can write, per run (the run's toolState is its identity), so each login costs one call. */
const writeAccessByRun = new WeakMap<object, Map<string, Promise<boolean>>>();

/**
 * Whether `login` holds write, maintain or admin on the run's repository, from the
 * collaborator-permission endpoint. `author_association` is not used: MEMBER (any
 * org member) and COLLABORATOR (including read and triage) do not imply write
 * access. A failed lookup is untrusted.
 */
function hasWriteAccess(run: OutsiderRun, login: string): Promise<boolean> {
  let logins = writeAccessByRun.get(run.toolState);
  if (!logins) {
    logins = new Map();
    writeAccessByRun.set(run.toolState, logins);
  }
  const key = login.toLowerCase();
  let known = logins.get(key);
  if (!known) {
    known = (async () => {
      try {
        const { data } = await run.octokit.rest.repos.getCollaboratorPermissionLevel({
          owner: run.repo.owner,
          repo: run.repo.name,
          username: login,
        });
        const role = data.role_name?.toLowerCase();
        const permission = data.permission?.toLowerCase();
        return (
          (role != null && WRITE_PERMISSIONS.has(role)) ||
          (permission != null && WRITE_PERMISSIONS.has(permission))
        );
      } catch {
        return false;
      }
    })();
    logins.set(key, known);
  }
  return known;
}

/**
 * The author of the issue or pull request a comment sits on, resolved only when a read
 * needs it (see {@link ThreadAuthor}) and at most once per read.
 */
export type ThreadAuthor = () => Promise<Authored | undefined>;

/** `resolve` run at most once, however many comments of one thread ask for it. */
export function onceThreadAuthor(resolve: ThreadAuthor): ThreadAuthor {
  let known: ReturnType<ThreadAuthor> | undefined;
  return () => {
    known ??= resolve();
    return known;
  };
}

/**
 * Whether the author of a piece of text is somebody the repository trusts: an account with
 * write access to the repository, or the engine's own Bot account.
 *
 * A bot's comment is not trusted by its author alone: the engine and the workflow token
 * relay text (a progress comment, a summary, a workflow that echoes an issue), so a bot
 * comment on somebody else's thread can repeat what an outsider wrote. It is trusted when
 * the thread it sits on was started by somebody trusted; `thread` resolves that author,
 * and a comment whose thread is unknown or cannot be looked up is untrusted. A bot's own
 * issue, pull request or other text that is not a comment on a thread passes no `thread`.
 */
async function isTrustedAuthor(
  run: OutsiderRun,
  a: Authored,
  thread?: ThreadAuthor,
): Promise<boolean> {
  if (!a.login) return false;
  if (a.type !== "Bot") return hasWriteAccess(run, a.login);
  if (!isEngineBot(a.login)) return false;
  if (!thread) return true;
  let root: Authored | undefined;
  try {
    root = await thread();
  } catch {
    return false;
  }
  return root !== undefined && (await isTrustedAuthor(run, root));
}

function isEngineBot(login: string): boolean {
  return isArkwarden(login) || login.replace("[bot]", "") === WORKFLOW_TOKEN_BOT;
}

/**
 * Record that the run read text written by `author`. A run that has read text
 * from an author without write access keeps the first such reason. `thread` is
 * the author of the issue or pull request a comment was posted on: pass it for
 * every comment, review or review comment, so a bot's comment is judged by its thread.
 */
export async function noteReadFrom(
  run: OutsiderRun,
  author: Authored,
  what: string,
  thread?: ThreadAuthor,
): Promise<void> {
  if (
    run.toolState.untrustedTextReason !== undefined ||
    (await isTrustedAuthor(run, author, thread))
  ) {
    return;
  }
  // a concurrent read may have recorded its reason while this lookup was in flight
  if (run.toolState.untrustedTextReason !== undefined) return;
  const who = author.login ? `@${author.login}` : "an unknown author";
  const how = author.association ? ` (${author.association.toLowerCase()})` : "";
  run.toolState.untrustedTextReason =
    author.type === "Bot" && isEngineBot(author.login ?? "")
      ? `this run read ${what} posted by ${who} on a thread whose author is not known to have write access to the repository, so it may repeat their text`
      : `this run read ${what} written by ${who}${how}, who has no write access to the repository`;
}

/** `text` inside the untrusted-content fence, labelled with what and who; null stays null. */
export function fenceThirdParty<T extends string | null | undefined>(
  what: string,
  login: string | null | undefined,
  text: T,
): T | string {
  if (!text) return text;
  return fenceUntrusted(`${what}${login ? ` by ${login}` : ""}`, text);
}

/** What {@link noteReadRoot} also needs: to read the issues and pull requests a body points at. */
export interface RootRun extends OutsiderRun {
  octokit: OutsiderRun["octokit"] & {
    rest: {
      issues: {
        get: (params: { owner: string; repo: string; issue_number: number }) => Promise<{
          data: {
            user?: { login?: string | null; type?: string | null } | null;
            author_association?: string | null;
          };
        }>;
      };
    };
  };
}

/** the most issues or pull requests of one body whose authors are looked up */
const MAX_REFERENCES = 10;

/**
 * What a body points at: the issues and pull requests of this repository, by number, and
 * whether it points at any this cannot resolve (another repository's, or past the cap).
 * Every form GitHub links: `#N`, `GH-N`, `owner/repo#N` and issue or pull request URLs,
 * with any path or fragment after the number.
 */
function bodyReferences(
  run: OutsiderRun,
  body: string,
  self: number,
): { numbers: number[]; unresolved: boolean } {
  const slug = `${run.repo.owner}/${run.repo.name}`.toLowerCase();
  const found = new Set<number>();
  let unresolved = false;
  const add = (repo: string | undefined, n: string | undefined) => {
    if (repo !== undefined && repo.toLowerCase() !== slug) unresolved = true;
    else found.add(Number(n));
  };
  for (const m of body.matchAll(/(?<![\w/&])#(\d{1,9})(?!\d)/g)) add(undefined, m[1]);
  for (const m of body.matchAll(/(?<![\w-])GH-(\d{1,9})(?!\d)/gi)) add(undefined, m[1]);
  for (const m of body.matchAll(/(?<![\w./-])([\w.-]+\/[\w.-]+)#(\d{1,9})(?!\d)/g)) add(m[1], m[2]);
  for (const m of body.matchAll(
    /github\.com\/(?:repos\/)?([\w.-]+\/[\w.-]+)\/(?:issues|pulls?)\/(\d{1,9})(?!\d)/gi,
  )) {
    add(m[1], m[2]);
  }
  found.delete(self);
  found.delete(0);
  const numbers = [...found];
  return {
    numbers: numbers.slice(0, MAX_REFERENCES),
    unresolved: unresolved || numbers.length > MAX_REFERENCES,
  };
}

/** number -> author of that issue or pull request, per run, so each is looked up once */
const referenceAuthorsByRun = new WeakMap<object, Map<number, Promise<Authored>>>();

function referenceAuthor(run: RootRun, number: number): Promise<Authored> {
  let known = referenceAuthorsByRun.get(run.toolState);
  if (!known) {
    known = new Map();
    referenceAuthorsByRun.set(run.toolState, known);
  }
  let author = known.get(number);
  if (!author) {
    author = (async (): Promise<Authored> => {
      try {
        const { data } = await run.octokit.rest.issues.get({
          owner: run.repo.owner,
          repo: run.repo.name,
          issue_number: number,
        });
        return {
          login: data.user?.login,
          association: data.author_association,
          type: data.user?.type,
        };
      } catch {
        return {};
      }
    })();
    known.set(number, author);
  }
  return author;
}

/**
 * {@link noteReadFrom} for the root of an issue or pull request (its title and `body`).
 *
 * The engine's own bot account passes there without a thread, but a bot's pull request
 * can quote or link an outsider's issue (a workflow that echoes one, a remediation that
 * cites it), so its body can repeat what the outsider wrote. When the root is a
 * bot's, the issues and pull requests it points at in this repository (the first few)
 * are read for their authors, and the run is marked if one is not trusted or cannot
 * be looked up. A reference that cannot be checked (another repository, or past the first
 * few) marks the run too. A bot body that points at nothing marks nothing.
 */
export async function noteReadRoot(
  run: RootRun,
  author: Authored,
  what: string,
  root: { number: number; body: string | null | undefined },
): Promise<void> {
  await noteReadFrom(run, author, what);
  if (author.type !== "Bot" || run.toolState.untrustedTextReason !== undefined) return;
  const { numbers, unresolved } = root.body
    ? bodyReferences(run, root.body, root.number)
    : { numbers: [], unresolved: false };
  for (const number of numbers) {
    await noteReadFrom(
      run,
      await referenceAuthor(run, number),
      `#${number}, which ${what} refers to`,
    );
  }
  // an issue of another repository, or one past the cap, cannot be told from an outsider's
  if (unresolved) {
    await noteReadFrom(
      run,
      {},
      `an issue or pull request that ${what} refers to but cannot be checked`,
    );
  }
}
