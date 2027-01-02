// biome-ignore-all lint/suspicious/noAssignInExpressions: each route matches and keeps its groups
// biome-ignore-all lint/correctness/noVoidTypeReturn: a route returns once it has answered
// Local stand-ins for the three services the Action talks to, so the whole Action (`src/entry.ts`,
// as `action.yml` runs it) can be driven with no GitHub, no ArkWarden Cloud and no model:
//
//   GitHub  REST calls (GITHUB_API_URL) and smart-HTTP git (GITHUB_SERVER_URL), over a bare
//           repository on disk
//   Cloud   API_URL: run-context, proxy-token and everything else the run reports
//   model   ANTHROPIC_BASE_URL: the Anthropic Messages API, answered by a script
//
// Every request is recorded, so a test reads what the run asked for and what it wrote.

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

export const OWNER = "octo";
export const REPO = "repo";

export type Recorded = {
  service: "github" | "cloud" | "model";
  method: string;
  path: string;
  query: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
};

/** one block of the scripted model's reply */
export type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; name: string; input: Record<string, unknown> };

export type ModelRequest = {
  model: string;
  system?: unknown;
  messages: { role: string; content: unknown }[];
  tools?: { name: string }[];
};

/** the text of every tool result so far, oldest first */
export function toolResults(req: ModelRequest): { text: string; isError: boolean }[] {
  const out: { text: string; isError: boolean }[] = [];
  for (const m of req.messages) {
    if (m.role !== "user" || !Array.isArray(m.content)) continue;
    for (const b of m.content as { type: string; content?: unknown; is_error?: boolean }[]) {
      if (b.type !== "tool_result") continue;
      const text =
        typeof b.content === "string"
          ? b.content
          : ((b.content as { text?: string }[] | undefined) ?? [])
              .map((c) => c.text ?? "")
              .join("\n");
      out.push({ text, isError: b.is_error === true });
    }
  }
  return out;
}

/** a step of a scripted run: one tool call, or one worked out from what came back before */
export type Step =
  Block | ((results: { text: string; isError: boolean }[], req: ModelRequest) => Block);

export const tool = (name: string, input: Record<string, unknown>): Block => ({
  type: "tool_use",
  name,
  input,
});
/** a call of one of the Action's own MCP tools */
export const ark = (name: string, input: Record<string, unknown> = {}): Block =>
  tool(`ark:${name}`, input);
export const say = (text: string): Block => ({ type: "text", text });

export type StandInOptions = {
  private?: boolean;
  /** the role the permission lookup returns, per login */
  roles?: Record<string, string>;
  /** open and new pull requests */
  pulls?: Record<string, unknown>[];
  /** the files a pull request changes, as `GET /pulls/{n}/files` returns them */
  pullFiles?: Record<string, unknown>[];
  /** the Cloud's answers, by path suffix; anything else is `200 {}` */
  cloud?: (r: Recorded) => { status: number; body: unknown } | undefined;
  /** GitHub routes a test serves itself, asked before the ones here */
  github?: (r: Recorded) => { status: number; body: unknown } | undefined;
  /** the scripted model. Called only for the agent's own turns (the request carries tools) */
  steps?: Step[];
};

export type StandIns = {
  url: string;
  root: string;
  bare: string;
  work: string;
  requests: Recorded[];
  pulls: Record<string, unknown>[];
  reviews: Record<string, unknown>[];
  comments: Record<string, unknown>[];
  issues: Record<string, unknown>[];
  /** GitHub requests no route matched, to keep the stand-in honest */
  unrouted: string[];
  modelRequests: ModelRequest[];
  inWork: (...args: string[]) => string;
  /** git in the bare repository: what somebody else does to the remote mid-run */
  inBare: (...args: string[]) => string;
  remoteBranches: () => Map<string, string>;
  /** replace the scripted model's steps, for a second run over the same repository */
  script: (steps: Step[]) => void;
  close: () => Promise<void>;
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "protocol.file.allow=always", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: cwd,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "dev",
      GIT_AUTHOR_EMAIL: "dev@example.invalid",
      GIT_COMMITTER_NAME: "dev",
      GIT_COMMITTER_EMAIL: "dev@example.invalid",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body === undefined ? "" : JSON.stringify(body));
}

/** git's own smart-HTTP server, as a CGI */
function gitHttp(root: string, req: IncomingMessage, res: ServerResponse, body: Buffer): void {
  const url = new URL(req.url ?? "/", "http://x");
  const backend = join(
    execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(),
    "git-http-backend",
  );
  const input = req.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body;
  const child = spawn(backend, [], {
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname.replace(`/${OWNER}/${REPO}.git`, "/origin.git"),
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      CONTENT_LENGTH: String(input.length),
      REMOTE_USER: "x-access-token",
      ...(req.headers["git-protocol"] ? { GIT_PROTOCOL: String(req.headers["git-protocol"]) } : {}),
    },
  });
  const out: Buffer[] = [];
  child.stdout.on("data", (c: Buffer) => out.push(c));
  child.on("close", () => {
    const all = Buffer.concat(out);
    const split = all.indexOf("\r\n\r\n");
    let status = 200;
    const headers: Record<string, string> = {};
    for (const line of all.subarray(0, split).toString().split("\r\n")) {
      const at = line.indexOf(":");
      const name = line.slice(0, at).toLowerCase();
      const value = line.slice(at + 1).trim();
      if (name === "status") status = Number.parseInt(value, 10);
      else headers[name] = value;
    }
    res.writeHead(status, headers);
    res.end(all.subarray(split + 4));
  });
  // git may answer and end without reading the request: its status and output are judged above
  child.stdin.on("error", () => {});
  child.stdin.end(input);
}

function sse(res: ServerResponse, model: string, block: Block, n: number, stream: boolean): void {
  const usage = { input_tokens: 10, output_tokens: 5 };
  const stop = block.type === "tool_use" ? "tool_use" : "end_turn";
  const content =
    block.type === "tool_use"
      ? { type: "tool_use", id: `toolu_${n}`, name: block.name, input: block.input }
      : block;
  const message = {
    id: `msg_${n}`,
    type: "message",
    role: "assistant",
    model,
    stop_sequence: null,
  };
  if (!stream) {
    json(res, 200, { ...message, content: [content], stop_reason: stop, usage });
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (type: string, data: Record<string, unknown>) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send("message_start", { message: { ...message, content: [], stop_reason: null, usage } });
  send("content_block_start", {
    index: 0,
    content_block:
      block.type === "tool_use"
        ? { type: "tool_use", id: `toolu_${n}`, name: block.name, input: {} }
        : { type: "text", text: "" },
  });
  send("content_block_delta", {
    index: 0,
    delta:
      block.type === "tool_use"
        ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
        : { type: "text_delta", text: block.text },
  });
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage });
  send("message_stop", {});
  res.end();
}

/** `files` is the repository as found, committed on `main` */
export async function startStandIns(
  files: Record<string, string>,
  options: StandInOptions = {},
): Promise<StandIns> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ark-action-")));
  const bare = join(root, "origin.git");
  const work = join(root, "work");
  mkdirSync(bare);
  mkdirSync(work);
  git(bare, ["init", "-q", "--bare", "-b", "main"]);
  git(bare, ["config", "http.receivepack", "true"]);
  git(work, ["init", "-q", "-b", "main"]);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(work, name, ".."), { recursive: true });
    writeFileSync(join(work, name), content);
  }
  git(work, ["add", "-A"]);
  git(work, ["commit", "-q", "-m", "the repository as found"]);
  git(work, ["remote", "add", "origin", bare]);
  git(work, ["push", "-q", "origin", "main"]);
  git(work, ["config", "user.name", "dev"]);
  git(work, ["config", "user.email", "dev@example.invalid"]);

  const requests: Recorded[] = [];
  const modelRequests: ModelRequest[] = [];
  const pulls = [...(options.pulls ?? [])];
  const reviews: Record<string, unknown>[] = [];
  const comments: Record<string, unknown>[] = [];
  const issues: Record<string, unknown>[] = [];
  const unrouted: string[] = [];
  let steps = options.steps ?? [];
  let step = 0;
  let turn = 0;

  const repository = {
    id: 1,
    name: REPO,
    full_name: `${OWNER}/${REPO}`,
    owner: { login: OWNER, type: "Organization", id: 2 },
    private: options.private ?? false,
    visibility: options.private ? "private" : "public",
    default_branch: "main",
    permissions: { push: true, pull: true, admin: false },
  };

  const remoteBranches = () =>
    new Map(
      git(bare, ["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads"])
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split(" ") as [string, string]),
    );

  function github(r: Recorded, res: ServerResponse): void {
    // octokit sends a ref with its slashes encoded
    const path = decodeURIComponent(r.path.replace(`/repos/${OWNER}/${REPO}`, ""));
    const body = r.body ? (JSON.parse(r.body) as Record<string, unknown>) : {};
    const get = r.method === "GET";
    let m: RegExpExecArray | null;
    const own = options.github?.(r);
    if (own) return json(res, own.status, own.body);
    if (r.path === "/graphql") return json(res, 200, { data: {} });
    if (r.path === "/installation/token") return json(res, 204, undefined);
    if (path === "" && get) return json(res, 200, repository);
    if ((m = /^\/collaborators\/([^/]+)\/permission$/.exec(path))) {
      const role = options.roles?.[m[1]!] ?? "none";
      return json(res, 200, { permission: role, role_name: role, user: { login: m[1] } });
    }
    if (path === "/pulls" && get) {
      const head = new URLSearchParams(r.query).get("head");
      return json(
        res,
        200,
        head ? pulls.filter((p) => (p.head as { label?: string }).label === head) : pulls,
      );
    }
    if (path === "/pulls" && r.method === "POST") {
      const number = 100 + pulls.length;
      const pr = {
        number,
        node_id: `PR_${number}`,
        state: "open",
        draft: body.draft === true,
        title: body.title,
        body: body.body,
        html_url: `${url}/${OWNER}/${REPO}/pull/${number}`,
        user: { login: "arkwarden[bot]", type: "Bot" },
        labels: [],
        created_at: new Date().toISOString(),
        head: {
          ref: body.head,
          sha: remoteBranches().get(String(body.head)),
          repo: repository,
          label: `${OWNER}:${String(body.head)}`,
        },
        base: { ref: body.base, sha: remoteBranches().get("main"), repo: repository },
      };
      pulls.push(pr);
      return json(res, 201, pr);
    }
    if ((m = /^\/pulls\/(\d+)$/.exec(path))) {
      const pr = pulls.find((p) => p.number === Number(m![1]));
      if (!pr) return json(res, 404, { message: "Not Found" });
      if (r.method === "PATCH") Object.assign(pr, body);
      return json(res, 200, pr);
    }
    if (/^\/pulls\/\d+\/files$/.test(path)) return json(res, 200, options.pullFiles ?? []);
    // a review is created as a pending draft, then submitted with its event
    if ((m = /^\/pulls\/\d+\/reviews\/(\d+)\/events$/.exec(path))) {
      const review = reviews.find((v) => v.id === Number(m![1]));
      if (!review) return json(res, 404, { message: "Not Found" });
      return json(res, 200, Object.assign(review, body));
    }
    if (/^\/pulls\/\d+\/reviews$/.test(path)) {
      if (r.method === "POST") {
        const review = { id: reviews.length + 1, html_url: `${url}/review`, ...body };
        reviews.push(review);
        return json(res, 200, review);
      }
      return json(res, 200, reviews);
    }
    if (/^\/pulls\/\d+\/(comments|commits)$/.test(path) && get) return json(res, 200, []);
    if (path === "/issues" && get) return json(res, 200, issues);
    if (path === "/issues" && r.method === "POST") {
      const issue = { number: 500 + issues.length, state: "open", ...body };
      issues.push(issue);
      return json(res, 201, issue);
    }
    if (/^\/issues\/\d+\/labels$/.test(path)) return json(res, 200, []);
    if (/^\/issues\/\d+\/(comments|events|timeline)$/.test(path)) {
      if (r.method === "POST") {
        const comment = { id: 900 + comments.length, node_id: "C_1", ...body };
        comments.push(comment);
        return json(res, 201, comment);
      }
      return json(res, 200, []);
    }
    if ((m = /^\/issues\/comments\/(\d+)$/.exec(path))) {
      const comment = comments.find((c) => c.id === Number(m![1]));
      if (r.method === "DELETE") return json(res, 204, undefined);
      Object.assign(comment ?? {}, body);
      return json(res, 200, comment ?? { id: Number(m[1]), ...body });
    }
    if ((m = /^\/issues\/(\d+)$/.exec(path))) {
      const pr = pulls.find((p) => p.number === Number(m![1]));
      return pr ? json(res, 200, { ...pr, pull_request: {} }) : json(res, 404, {});
    }
    if (path === "/labels") return json(res, r.method === "POST" ? 201 : 200, get ? [] : body);
    if ((m = /^\/git\/refs\/heads\/(.+)$/.exec(path)) && r.method === "DELETE") {
      git(bare, ["update-ref", "-d", `refs/heads/${m[1]}`]);
      return json(res, 204, undefined);
    }
    if ((m = /^\/git\/ref\/heads\/(.+)$/.exec(path))) {
      const sha = remoteBranches().get(m[1]!);
      return sha
        ? json(res, 200, { ref: `refs/heads/${m[1]}`, object: { sha, type: "commit" } })
        : json(res, 404, { message: "Not Found" });
    }
    if (/^\/commits\/[^/]+\/(check-runs|status|statuses)$/.test(path)) {
      return json(res, 200, { total_count: 0, check_runs: [], statuses: [], state: "success" });
    }
    unrouted.push(`${r.method} ${r.path}`);
    json(res, 404, { message: "Not Found" });
  }

  function model(r: Recorded, res: ServerResponse): void {
    if (r.path.endsWith("/count_tokens")) return json(res, 200, { input_tokens: 10 });
    if (!r.path.endsWith("/v1/messages")) return json(res, 404, { type: "error" });
    const req = JSON.parse(r.body) as ModelRequest & { stream?: boolean };
    modelRequests.push(req);
    // a side call (a title, a summary) carries none of the Action's tools
    const agentTurn = req.tools?.some((t) => /^(mcp__)?arkwarden_/.test(t.name)) ?? false;
    let block: Block = say("ok");
    if (agentTurn) {
      const next = steps[step];
      if (next !== undefined) {
        step += 1;
        block = typeof next === "function" ? next(toolResults(req), req) : next;
        // the Action's own tools are named per harness: `mcp__arkwarden__x` or `arkwarden_x`
        if (block.type === "tool_use" && block.name.startsWith("ark:")) {
          const name = block.name.slice(4);
          const own = req.tools?.find(
            (t) => t.name.endsWith(`arkwarden_${name}`) || t.name === `mcp__arkwarden__${name}`,
          );
          block = { ...block, name: own?.name ?? name };
        }
      } else block = say("done");
    }
    turn += 1;
    sse(res, req.model, block, turn, req.stream === true);
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      const raw = await readBody(req);
      const u = new URL(req.url ?? "/", "http://x");
      if (u.pathname.startsWith(`/${OWNER}/${REPO}.git/`)) {
        requests.push({
          service: "github",
          method: req.method ?? "",
          path: u.pathname,
          query: u.search,
          headers: req.headers,
          body: "",
        });
        return gitHttp(root, req, res, raw);
      }
      // the Cloud is reached at the origin of API_URL, whatever path it names
      const [, prefix = "", rest = ""] = u.pathname.startsWith("/api/")
        ? ["", "cloud", u.pathname]
        : (/^\/(gh|cloud|model)(\/.*)?$/.exec(u.pathname) ?? []);
      const record: Recorded = {
        service: prefix === "gh" ? "github" : prefix === "cloud" ? "cloud" : "model",
        method: req.method ?? "",
        path: rest || "/",
        query: u.search,
        headers: req.headers,
        // the report is sent gzipped
        body: (req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw).toString("utf8"),
      };
      requests.push(record);
      if (prefix === "gh") return github(record, res);
      if (prefix === "cloud") {
        const answer = options.cloud?.(record) ?? { status: 200, body: {} };
        return json(res, answer.status, answer.body);
      }
      if (prefix === "model") return model(record, res);
      unrouted.push(`${req.method} ${u.pathname}`);
      json(res, 404, {});
    })().catch((error: unknown) => {
      unrouted.push(String(error));
      json(res, 500, { message: String(error) });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url,
    root,
    bare,
    work,
    requests,
    pulls,
    reviews,
    comments,
    issues,
    unrouted,
    modelRequests,
    inWork: (...args) => git(work, args),
    inBare: (...args) => git(bare, args),
    script: (next) => {
      steps = next;
      step = 0;
      modelRequests.length = 0;
    },
    remoteBranches,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export type ActionRun = { code: number | null; log: string; summary: string; outputs: string };

/**
 * Run the Action's entry point over the checkout, with the environment a runner would give it and
 * nothing else from this process's own. `inputs` are the `with:` values.
 */
export function runAction(
  s: StandIns,
  options: {
    inputs: Record<string, string>;
    env?: Record<string, string>;
    eventName?: string;
    event?: Record<string, unknown>;
    timeoutMs?: number;
  },
): Promise<ActionRun> {
  const runner = join(s.root, `runner-${Date.now()}`);
  const home = join(runner, "home");
  const temp = join(runner, "temp");
  mkdirSync(home, { recursive: true });
  mkdirSync(temp, { recursive: true });
  const file = (name: string, content = "") => {
    const path = join(runner, name);
    writeFileSync(path, content);
    return path;
  };
  // a provider mirror on disk, so `terraform init` needs no registry
  const mirror = process.env.ARKWARDEN_TF_CLI_CONFIG;
  if (mirror) writeFileSync(join(home, ".terraformrc"), readFileSync(mirror));
  const output = file("output");
  const summary = file("summary");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: temp,
    CI: "true",
    GITHUB_ACTIONS: "true",
    RUNNER_TEMP: temp,
    GITHUB_WORKSPACE: s.work,
    GITHUB_REPOSITORY: `${OWNER}/${REPO}`,
    GITHUB_REPOSITORY_OWNER: OWNER,
    GITHUB_RUN_ID: "4242",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_ACTOR: "dev",
    GITHUB_EVENT_NAME: options.eventName ?? "workflow_dispatch",
    GITHUB_EVENT_PATH: file(
      "event.json",
      JSON.stringify(
        options.event ?? {
          repository: { full_name: `${OWNER}/${REPO}`, private: false, visibility: "public" },
          sender: { login: "dev" },
          inputs: {},
        },
      ),
    ),
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
    GITHUB_STATE: file("state"),
    GITHUB_ENV: file("env"),
    GITHUB_PATH: file("path"),
    GITHUB_API_URL: `${s.url}/gh`,
    GITHUB_SERVER_URL: s.url,
    GITHUB_GRAPHQL_URL: `${s.url}/gh/graphql`,
    GH_TOKEN: "ghs_standinstandinstandinstandin0000",
    // run this checkout: otherwise the entry point runs the published package through npx
    ARKWARDEN_FORCE_LOCAL_CLI: "1",
    ...options.env,
  };
  for (const [name, value] of Object.entries(options.inputs)) {
    env[`INPUT_${name.toUpperCase()}`] = value;
  }
  const entry = join(import.meta.dirname, "..", "..", "src", "entry.ts");
  return new Promise((resolve) => {
    // its own process group, so a run that hangs takes its children with it
    const child = spawn(process.execPath, [entry], { cwd: s.work, env, detached: true });
    let log = "";
    child.stdout.on("data", (c: Buffer) => {
      log += c.toString();
    });
    child.stderr.on("data", (c: Buffer) => {
      log += c.toString();
    });
    const timer = setTimeout(() => {
      log += "\n[stand-in] timed out";
      process.kill(-child.pid!, "SIGKILL");
    }, options.timeoutMs ?? 600_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code,
        log,
        summary: readFileSync(summary, "utf8"),
        outputs: readFileSync(output, "utf8"),
      });
    });
  });
}
