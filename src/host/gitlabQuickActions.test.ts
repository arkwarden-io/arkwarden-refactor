// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { GitLabClient } from "#app/scan/index";

/**
 * GitLab runs a quick action written in a comment or a merge request description, with the rights
 * of the token that posts it. Text from a merge request reaches both, so what the client SENDS
 * must hold no line GitLab would run. The check here is stricter than GitLab's own extractor,
 * which only takes a `/` in the first column and skips code and quote blocks: no line may start
 * with a command, whatever stands before the slash as whitespace or whatever block it is in.
 */
function liveCommands(body: string): string[] {
  return body.split(/\r\n|[\r\n\u2028\u2029]/).filter((line) => /^\s*\/[a-z_]+(\s|$)/i.test(line));
}

const HOSTILE: Record<string, string> = {
  "first line": "/merge",
  "later line with arguments": "Looks good.\n\n/assign @someone",
  indented: "  /approve",
  tab: "\t/merge",
  "non-breaking space": "\u00a0/merge",
  "byte order mark": "\ufeff/merge",
  CRLF: "text\r\n/merge\r\n/approve\r\n",
  "bare carriage return": "text\r/merge",
  "line separator": "text\u2028/merge",
  "fenced block": "```\n/merge\n```",
  "unclosed fence": "```suggestion\n/merge",
  "quote then command": "> quoted\n/merge",
  "nested quote then command": ">>>\n> > /close\n>>>\n/merge",
  "inside an HTML block": "<details>\n/merge\n</details>",
  "after an HTML comment": "<!--\n/merge\n-->",
  "upper case": "/MERGE",
  substitution: "/shrug",
};

/** Not commands to GitLab: they must not turn into one on the way out. */
const HARMLESS = ["\uff0fmerge", "\u2215merge", "\u2044merge", "&#47;merge", "&sol;merge"];

async function sentBodies(text: string): Promise<string[]> {
  const sent: string[] = [];
  const client = new GitLabClient({
    apiUrl: "https://gitlab.com/api/v4",
    projectId: "1",
    token: "test-token",
    fetch: (async (_url: URL, init?: RequestInit) => {
      if (typeof init?.body === "string") {
        const payload = JSON.parse(init.body) as { body?: string; description?: string };
        sent.push(payload.body ?? payload.description ?? "");
      }
      return new Response(JSON.stringify({ id: "d1", iid: 1, notes: [{ id: 2 }] }));
    }) as typeof fetch,
  });
  const threadId = await client.createThread(1, { body: text });
  await client.replyToThread(1, threadId, text);
  await client.createPullRequest({ head: "a", base: "main", title: "t", body: text });
  await client.updatePullRequest(1, { body: text });
  return sent;
}

describe("GitLab quick actions in posted text", () => {
  it.each(Object.entries(HOSTILE))("sends no runnable line: %s", async (_name, text) => {
    expect(liveCommands(text), "the input must be a live command").not.toEqual([]);
    const sent = await sentBodies(text);
    expect(sent).toHaveLength(4);
    for (const body of sent) expect(liveCommands(body)).toEqual([]);
  });

  it.each(HARMLESS)("does not turn a look-alike into a command: %j", async (text) => {
    for (const body of await sentBodies(text)) expect(liveCommands(body)).toEqual([]);
  });
});
