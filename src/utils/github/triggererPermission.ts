import { errorMessage } from "@arkwarden/core/errors";
import type { Octokit } from "@octokit/rest";
import { log } from "#app/utils/cli";
import { needsPermissionLookup } from "#app/utils/config/triggerTrust";
import { readPrCommentEvent } from "#app/utils/github/prCommentEvent";
import { repositoryRole } from "#app/utils/github/repositoryRole";
import { readTriggerText } from "#app/utils/github/triggerEvent";

/**
 * The repository permission of the person whose comment or change started this run, when
 * their `author_association` cannot be taken for write access: MEMBER (any member of the
 * owning organisation, read-only ones too) and COLLABORATOR (any invited user, triage and
 * read roles too). `undefined` when no lookup was needed, and `undefined` when it failed —
 * which {@link triggererBelowWriteReason} reads as "not confirmed", so an API error never
 * grants write reach. One API call, made only for those two associations.
 */
export async function lookupTriggererPermission(
  octokit: Pick<Octokit, "rest">,
  repo: { owner: string; name: string },
): Promise<string | undefined> {
  const comment = readPrCommentEvent();
  const text = readTriggerText();
  const association = comment?.association ?? text?.association;
  const username = comment?.author ?? text?.author;
  if (!needsPermissionLookup(association) || !username) return undefined;
  try {
    const { data } = await octokit.rest.repos.getCollaboratorPermissionLevel({
      owner: repo.owner,
      repo: repo.name,
      username,
    });
    return repositoryRole(data) ?? data.permission ?? undefined;
  } catch (error) {
    log.warning(
      `» could not confirm ${username}'s permission on ${repo.owner}/${repo.name}: ${errorMessage(error)}`,
    );
    return undefined;
  }
}
