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

/** GitHub `author_association` values that mean the author can write to the repository. */
const WRITE_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** The workflow token's identity: the engine's own comments, relayed. */
const WORKFLOW_TOKEN_BOT = "github-actions";

interface Authored {
  login?: string | null | undefined;
  /** REST `author_association` / GraphQL `authorAssociation` */
  association?: string | null | undefined;
  /** REST `user.type` / GraphQL `__typename` */
  type?: string | null | undefined;
}

/**
 * Whether the author of a piece of text is somebody the repository trusts:
 * a person with write access, or the engine's own Bot account.
 */
export function isTrustedAuthor(a: Authored): boolean {
  if (
    a.type === "Bot" &&
    (isArkwarden(a.login) || a.login?.replace("[bot]", "") === WORKFLOW_TOKEN_BOT)
  ) {
    return true;
  }
  return a.association != null && WRITE_ASSOCIATIONS.has(a.association.toUpperCase());
}

/**
 * Record that the run read text written by `author`. A run that has read text
 * from an author without write access keeps the first such reason.
 */
export function noteReadFrom(
  toolState: Pick<ToolState, "untrustedTextReason">,
  author: Authored,
  what: string,
): void {
  if (toolState.untrustedTextReason !== undefined || isTrustedAuthor(author)) return;
  const who = author.login ? `@${author.login}` : "an unknown author";
  const how = author.association ? ` (${author.association.toLowerCase()})` : "";
  toolState.untrustedTextReason = `this run read ${what} written by ${who}${how}, who has no write access to the repository`;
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
