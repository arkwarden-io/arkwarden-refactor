/**
 * gate server — localhost HTTP sidecar that returns Stop-hook decisions for
 * the Claude harness. the managed Stop hook (see `src/agents/claude.ts`)
 * curls this server on every stop and writes back the resulting
 * `{decision: "block", reason}` to inject a follow-up turn inside the live
 * `queryLoop`, replacing the pre-PR-#795 `--resume <sessionId>` subprocess.
 *
 * the server captures `ctx` by closure so every request reads the latest
 * mutations from MCP tool callbacks (which run in the same process). the
 * counters live here, not on `toolState`, because the gate-retry budget is a
 * harness concern the literal `toolState` design rule (see
 * `action/toolState.ts`) explicitly excludes.
 *
 * decision policy mirrors the old `runPostRunRetryLoop`:
 *   - gates dirty + budget remaining → block with combined gate prompt
 *   - otherwise → allow stop
 * `summaryStale` is a one-shot nudge; once delivered the gate is suppressed
 * so a deliberately-unchanged file doesn't burn the retry budget. when the
 * budget is exhausted with hard-fail gates still failing, we allow the stop
 * so `finalizeAgentResult` can render the terminal `AgentResult.success =
 * false` — that state cannot be set from a stdout-only hook.
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { errorMessage } from "@arkwarden/core/errors";
import { buildPostRunPrompt, collectPostRunIssues } from "#app/agents/postRun";
import { type AgentRunContext, hasPostRunIssues, MAX_POST_RUN_RETRIES } from "#app/agents/shared";
import { log } from "#app/utils/cli";

export interface GateServerHandle {
  url: string;
  // bearer token the Stop hook must present. Passed to the agent process via a
  // `_TOKEN`-suffixed env var so filterEnv() strips it from the agent's shell
  // sandbox — only the real Stop hook (a child of the agent process, inheriting
  // its full env) can read it. Without this, any loopback caller (incl. the
  // agent) could poison the retry budget by hitting GET /gates.
  token: string;
  [Symbol.asyncDispose]: () => Promise<void>;
}

export async function startGateServer(ctx: AgentRunContext): Promise<GateServerHandle> {
  let blockCount = 0;
  let summaryStaleNudged = false;
  let missingOutputNudged = false;
  // set when a block decision was confirmed delivered; cleared when the Stop
  // hook comes back for another decision. a run that ends with this still set
  // means the hook received a block but claude never re-stopped — worth a log
  // line, since it points at a lost injection rather than a served one.
  let blockAwaitingRefetch = false;
  const token = randomUUID();

  const server = createServer((req, res) => {
    void (async () => {
      if (req.method !== "GET" || req.url !== "/gates") {
        res.writeHead(404).end();
        return;
      }
      // Authenticate before reading state or mutating counters — an unauthorized
      // request must not consume the retry budget.
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(403).end();
        return;
      }
      blockAwaitingRefetch = false;
      // send a decision and run `commit` (the state mutation that decision
      // implies — budget consumed, one-shot nudges latched) only once the response
      // has actually flushed to the hook. the Stop hook's curl has a 30s
      // timeout and an `|| {"block":false}` fallback, so mutating BEFORE
      // delivery meant one hiccup silently burned a retry with no log of the
      // mismatch. an undelivered decision now
      // leaves the state untouched and is retried on the next stop.
      const undelivered = (): void =>
        log.warning(
          "» gate-server: decision response was not delivered (connection closed early) — state not mutated, will re-decide on the next stop",
        );
      const send = (body: string, commit?: () => void): void => {
        // the hook can hang up while the decision is still being collected
        // (its curl timed out). `close` has then ALREADY fired, so a listener
        // added below would never run: say so here and commit nothing.
        if (res.destroyed) {
          undelivered();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.on("close", () => {
          if (res.writableFinished) {
            commit?.();
          } else {
            undelivered();
          }
        });
        res.end(body);
      };
      try {
        const issues = await collectPostRunIssues(ctx, {
          skipSummaryStale: summaryStaleNudged,
          skipMissingOutput: missingOutputNudged,
        });
        if (hasPostRunIssues(issues)) {
          if (blockCount >= MAX_POST_RUN_RETRIES) {
            log.info("» gate-server: retry budget exhausted, allowing stop for terminal hard-fail");
            send('{"block":false}');
            return;
          }
          const reason = buildPostRunPrompt(issues);
          const attempt = blockCount + 1;
          log.info(`» gate-server: blocking (attempt ${attempt}/${MAX_POST_RUN_RETRIES})`);
          send(JSON.stringify({ block: true, reason }), () => {
            if (issues.summaryStale) summaryStaleNudged = true;
            if (issues.missingOutput) missingOutputNudged = true;
            blockCount = attempt;
            blockAwaitingRefetch = true;
          });
          return;
        }
        send('{"block":false}');
      } catch (err) {
        log.warning(`» gate-server handler error: ${errorMessage(err)}`);
        // never block claude on a server-side fault — allow the stop and
        // let the harness's terminal hard-fail path own the decision.
        send('{"block":false}');
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("gate-server: failed to bind localhost port");
  }
  const url = `http://127.0.0.1:${addr.port}/gates`;
  log.debug(`» gate-server listening at ${url}`);

  return {
    url,
    token,
    [Symbol.asyncDispose]: async () => {
      if (blockAwaitingRefetch) {
        // the hook confirmed receipt of a block decision but claude never
        // stopped again — the injected turn was lost downstream (e.g. the
        // hook script failed after the curl). budget was already consumed;
        // surface the mismatch instead of losing it silently.
        log.warning(
          "» gate-server: a delivered block decision was never followed by another stop — the injected follow-up turn may have been lost",
        );
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
