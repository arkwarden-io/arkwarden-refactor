import { type } from "arktype";
import type { GitHubToolContext } from "#app/mcp/capabilityContext";
import { fenceThirdParty, noteReadFrom, onceThreadAuthor } from "#app/mcp/outsiderText";
import { execute, tool } from "#app/mcp/shared";
import { neutralizeMarkup } from "#app/mcp/untrustedContent";

const GetIssueEvents = type({
  issue_number: type.number.describe("The issue number to get events for"),
});

export function GetIssueEventsTool(ctx: GitHubToolContext) {
  return tool({
    name: "get_issue_events",
    description:
      "Get timeline events for a GitHub issue that aren't reflected in the current state. Returns cross-references to other issues/PRs and commit references. Note: current labels, assignees, state, and milestone are already available via get_issue.",
    parameters: GetIssueEvents,
    execute: execute(async ({ issue_number }) => {
      // set issue context
      ctx.toolState.issueNumber = issue_number;

      const events = await ctx.octokit.paginate(ctx.octokit.rest.issues.listEventsForTimeline, {
        owner: ctx.repo.owner,
        repo: ctx.repo.name,
        issue_number,
      });

      // Only include events not reflected in current issue state (get_issue already has labels, assignees, state, etc.)
      // Keep only relationship/reference events that show connections to other issues/PRs/commits
      const relevantEventTypes = new Set(["cross_referenced", "referenced"]);

      // whoever mentions #N from any public issue or pull request authors the title that
      // comes back, so each one is read from an account that may have no write access
      const authors: Array<{
        login?: string | undefined;
        type?: string | undefined;
        what: string;
        /** the referrer is an issue or pull request of the run's own repository */
        ours: boolean;
      }> = [];

      const parsedEvents = events.flatMap((event) => {
        // octokit's timeline-event union includes members with `event?:
        // string`, so `"event" in event` does not narrow it to defined.
        // require a string before the Set.has() check.
        if (!("event" in event) || typeof event.event !== "string") return [];
        if (!relevantEventTypes.has(event.event)) return [];

        const baseEvent: Record<string, any> = {
          event: event.event,
        };

        // Common fields
        if ("id" in event) {
          baseEvent.id = event.id;
        }
        if ("actor" in event && event.actor) {
          baseEvent.actor = event.actor.login;
        } else if ("user" in event && event.user) {
          baseEvent.actor = event.user.login;
        }
        if ("created_at" in event) {
          baseEvent.created_at = event.created_at;
        }

        // Event-specific data
        if (event.event === "cross_referenced") {
          if ("source" in event && event.source) {
            type Referrer = {
              number: number;
              title: string;
              html_url: string;
              user?: { login?: string; type?: string } | null;
              repository?: { full_name?: string } | null;
            };
            const source = event.source as {
              type?: string;
              issue?: Referrer;
              pull_request?: Referrer;
            };
            const quote = (what: string, r: Referrer) => {
              authors.push({
                login: r.user?.login,
                type: r.user?.type,
                what: `${what} #${r.number}'s title`,
                ours:
                  r.repository?.full_name?.toLowerCase() ===
                  `${ctx.repo.owner}/${ctx.repo.name}`.toLowerCase(),
              });
              return {
                number: r.number,
                title: fenceThirdParty(`${what} title`, r.user?.login, neutralizeMarkup(r.title)),
                html_url: r.html_url,
              };
            };
            baseEvent.source = {
              type: source.type,
              issue: source.issue ? quote("issue", source.issue) : null,
              pull_request: source.pull_request ? quote("pull request", source.pull_request) : null,
            };
          }
        }

        if (event.event === "referenced") {
          if ("commit_id" in event) {
            baseEvent.commit_id = event.commit_id;
          }
          if ("commit_url" in event) {
            baseEvent.commit_url = event.commit_url;
          }
        }

        return [baseEvent];
      });

      // a bot's referrer in this repository can repeat the text of the issue it mentions, so it
      // is judged by who opened that issue
      const thread = onceThreadAuthor(async () => {
        const { data } = await ctx.octokit.rest.issues.get({
          owner: ctx.repo.owner,
          repo: ctx.repo.name,
          issue_number,
        });
        return { login: data.user?.login, type: data.user?.type };
      });
      for (const a of authors) {
        // every repository has the same Actions and app bot logins, so elsewhere they say nothing
        await noteReadFrom(ctx, a.ours ? a : {}, a.what, a.ours ? thread : undefined);
      }

      return {
        issue_number,
        events: parsedEvents,
        count: parsedEvents.length,
      };
    }),
  });
}
