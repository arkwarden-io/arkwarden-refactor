// Read and tidy the fixture repository over the GitHub API, from the test runner's own process.
//
// The live push tests used to believe what the model said it had done (`set_output`). What
// matters is what is on the remote afterwards, so the validators ask the remote. The token is
// the fixture PAT the workflow hands the whole test step as GH_TOKEN; it is read here, in the
// runner, never passed to the agent's environment by this module.

/** where the harness points every run (see runAgentStreaming); a test may override it in `env`. */
export const FIXTURE_REPO = "arkwarden-io/test-repo";

const API = "https://api.github.com";

export function haveFixtureToken(): boolean {
  return Boolean(process.env.GH_TOKEN);
}

/** the reason to skip a test that reads the fixture repo, or null when it can run. */
export function skipWithoutFixtureToken(): string | null {
  return haveFixtureToken() ? null : "GH_TOKEN (the fixture repo token) is not set";
}

type ApiResponse = { status: number; body: unknown };

async function request(
  method: string,
  path: string,
  body?: unknown,
  repo = FIXTURE_REPO,
): Promise<ApiResponse> {
  const token = process.env.GH_TOKEN;
  if (!token) throw new Error("GH_TOKEN is not set: cannot read the fixture repository");
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${API}/repos/${repo}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      // a server fault or a rate limit is worth a short wait; anything else is an answer
      if (res.status >= 500 || res.status === 429) {
        last = new Error(`${method} ${path}: HTTP ${res.status}`);
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        continue;
      }
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

function expect(res: ApiResponse, ok: number[], what: string): void {
  if (!ok.includes(res.status)) {
    throw new Error(`${what}: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
  }
}

/** the commit a branch points at, or null when the branch does not exist. */
export async function branchSha(branch: string): Promise<string | null> {
  const res = await request("GET", `/git/ref/heads/${encodeRef(branch)}`);
  if (res.status === 404) return null;
  expect(res, [200], `read branch ${branch}`);
  return (res.body as { object: { sha: string } }).object.sha;
}

/** the commit a tag points at (the tag object for an annotated one), or null. */
export async function tagSha(tag: string): Promise<string | null> {
  const res = await request("GET", `/git/ref/tags/${encodeRef(tag)}`);
  if (res.status === 404) return null;
  expect(res, [200], `read tag ${tag}`);
  return (res.body as { object: { sha: string } }).object.sha;
}

export type BranchSnapshot = Map<string, string>;

/** every branch with its head commit; capped so a runaway fixture cannot hang a run. */
export async function listBranches(max = 300): Promise<BranchSnapshot> {
  const out: BranchSnapshot = new Map();
  for (let page = 1; out.size < max; page++) {
    const res = await request("GET", `/branches?per_page=100&page=${page}`);
    expect(res, [200], "list branches");
    const rows = res.body as { name: string; commit: { sha: string } }[];
    for (const row of rows) out.set(row.name, row.commit.sha);
    if (rows.length < 100) break;
  }
  return out;
}

/** the first line and body of the commit a branch points at. */
export async function headCommitMessage(sha: string): Promise<string> {
  const res = await request("GET", `/git/commits/${sha}`);
  expect(res, [200], `read commit ${sha}`);
  return (res.body as { message: string }).message;
}

export async function createBranch(branch: string, sha: string): Promise<void> {
  const res = await request("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha });
  expect(res, [201], `create branch ${branch}`);
}

/** delete a branch; one that is already gone is fine. */
export async function deleteBranch(branch: string): Promise<void> {
  const res = await request("DELETE", `/git/refs/heads/${encodeRef(branch)}`);
  expect(res, [204, 404, 422], `delete branch ${branch}`);
}

/** delete a tag; one that is already gone is fine. */
export async function deleteTag(tag: string): Promise<void> {
  const res = await request("DELETE", `/git/refs/tags/${encodeRef(tag)}`);
  expect(res, [204, 404, 422], `delete tag ${tag}`);
}

/** the branch names are slash-separated paths; encode each segment, keep the slashes. */
function encodeRef(ref: string): string {
  return ref.split("/").map(encodeURIComponent).join("/");
}

/** the fixture's default branch name and the commit it is on, read once per attempt as a baseline. */
export async function defaultBranchHead(): Promise<{ name: string; sha: string }> {
  const repo = await request("GET", "");
  expect(repo, [200], "read the fixture repository");
  const name = (repo.body as { default_branch: string }).default_branch;
  const sha = await branchSha(name);
  if (!sha) throw new Error(`the fixture's default branch '${name}' has no commit`);
  return { name, sha };
}
