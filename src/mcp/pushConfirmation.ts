/**
 * Confirmation of a remediation push through MCP elicitation.
 *
 * Every other gate on `push_branch` is automatic. In the remediation modes a person
 * who is attached to the client can also be asked, once, whether this exact change
 * should leave the machine. The question is bound to a digest of what will be sent,
 * so an answer cannot be carried over to a different change:
 *
 *   digest = sha256(schema, target, base commit, pushed commit, sha256(patch))
 *
 * where `patch` is `git diff --binary` from the run-start commit to the commit being
 * pushed and `target` is the destination remote URL and branch.
 *
 * Outcomes, all recorded in `ToolState.pushConfirmations` and written into the signed
 * evidence bundle:
 *
 *   - `accepted`: the person said yes. The push goes ahead only if the digest is
 *     recomputed from the branch's tip after the answer and is still the one asked
 *     about; otherwise it is refused, nothing is sent.
 *   - `declined`: the person said no (or dismissed the question). The push is refused,
 *     and so is a repeat of the same change; a different change asks again.
 *   - `refused`: nobody said no, but the push was stopped all the same: the confirmation
 *     request failed, or the change differed from the one confirmed. The reason says which.
 *   - `not_confirmed_by_elicitation`: the client cannot be asked (it did not advertise elicitation,
 *     or the run is unattended). The push proceeds as it did before this existed, and the record
 *     says it was not confirmed. A caller that cannot be told apart from other connected sessions
 *     (`sessionAmbiguous`) is not that case: it is `refused`.
 *
 * Whether a client can be asked is read from the capabilities it advertised when it
 * connected. A client that advertises elicitation and then fails the request, for whatever
 * reason, is refused: nobody said yes. So is a request
 * nobody answers within five minutes (reason `timeout`).
 *
 * An unattended run (GitHub Actions, CI) is never asked: the agent CLI may advertise
 * elicitation with nobody to answer, and the pull request review is the human gate there.
 * It is recorded as `not_confirmed_by_elicitation` with reason `unattended`.
 */
import { createHash } from "node:crypto";
import { errorMessage } from "@arkwarden/core/errors";
import type { Context } from "fastmcp";
import { REMEDIATE_AND_REFACTOR_MODE, REMEDIATE_MODE } from "#app/mcp/guardrails/paths";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import { runnerEnv } from "#app/utils/processEnv";

const PUSH_DIGEST_SCHEMA = "arkwarden/push-plan/v1";
/** the schema of the file the confirmations are written to in the signed evidence bundle */
export const PUSH_CONFIRMATIONS_SCHEMA = "arkwarden/push-confirmations/v1";

/** The modes whose push asks for confirmation. */
const CONFIRMING_MODES: ReadonlySet<string> = new Set([
  REMEDIATE_MODE,
  REMEDIATE_AND_REFACTOR_MODE,
]);

export function confirmsPushIn(mode: string | undefined): boolean {
  return mode !== undefined && CONFIRMING_MODES.has(mode);
}

/** How long a person has to answer. The SDK's own default is 60 seconds. */
const ELICIT_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Whether nobody can be asking: the GitHub Action or any CI. There the agent CLI may
 * advertise elicitation with no one to answer, and the pull request review is the human gate.
 */
export function isUnattendedRun(): boolean {
  const on = (value: string | undefined) =>
    value !== undefined && !["", "0", "false"].includes(value.trim().toLowerCase());
  return on(runnerEnv.GITHUB_ACTIONS) || on(runnerEnv.CI);
}

type PushConfirmationOutcome = "accepted" | "declined" | "refused" | "not_confirmed_by_elicitation";

export interface PushConfirmation {
  outcome: PushConfirmationOutcome;
  /** `sha256:<hex>`, see the header. */
  digest: string;
  /** the MCP client's own name, null when it did not give one */
  client: string | null;
  /** ISO time of the answer (or of the decision that it could not be asked) */
  at: string;
  /** `<remote>/<branch>` */
  target: string;
  /** the commit the digest covers */
  commit: string;
  /** what the person did: accept, decline or cancel. Absent when nobody was asked. */
  action?: "accept" | "decline" | "cancel";
  /** why the push was not confirmed, when it was not asked */
  reason?: string;
}

/** What the push is about to send. */
export interface PushPlan {
  /** `<remote>/<branch>` plus the destination URL, as the digest binds it */
  target: string;
  /** the destination as shown to the person */
  targetLabel: string;
  base: string | null;
  commit: string;
  /** `git diff --binary base commit`; null when the run has no start commit to diff from */
  patch: string | null;
  files: string[];
}

export function pushDigest(plan: Pick<PushPlan, "target" | "base" | "commit" | "patch">): string {
  const patchHash =
    plan.patch === null ? "" : createHash("sha256").update(plan.patch).digest("hex");
  const hash = createHash("sha256");
  for (const part of [PUSH_DIGEST_SCHEMA, plan.target, plan.base ?? "", plan.commit, patchHash]) {
    // length-prefixed, so no value can run into its neighbour
    hash
      .update(`${Buffer.byteLength(part)}:`)
      .update(part)
      .update("\n");
  }
  return `sha256:${hash.digest("hex")}`;
}

/** The part of FastMCP's tool context this needs. A call with none cannot be asked. */
export type ElicitationHost = Pick<Context<any>, "client" | "elicit"> & {
  /**
   * What the connected client advertised at initialisation (`getClientCapabilities()`), added
   * to the context by `addTools`. Absent or without `elicitation.form`: the client cannot be asked.
   */
  clientCapabilities?: { elicitation?: { form?: unknown } | undefined } | null | undefined;
  /**
   * Several sessions are connected and the call does not say which one made it, so what
   * this client advertised is unknown, which is not the same as "it cannot be asked".
   */
  sessionAmbiguous?: boolean | undefined;
};

/** Whether the client said, when it connected, that it answers form elicitation. */
function clientCanBeAsked(host: ElicitationHost | undefined): boolean {
  return host?.clientCapabilities?.elicitation?.form !== undefined;
}

function question(plan: PushPlan, digest: string): string {
  const shown = plan.files.slice(0, 15);
  const more = plan.files.length - shown.length;
  return [
    `Push this remediation to ${plan.targetLabel}?`,
    "",
    plan.files.length === 0
      ? "Files changed: (none listed)"
      : `Files changed (${plan.files.length}):\n${shown.map((f) => `  ${f}`).join("\n")}${more > 0 ? `\n  ... and ${more} more` : ""}`,
    "",
    `Commit: ${plan.commit}`,
    `Plan digest: ${digest}`,
    "",
    "The answer applies to exactly this change. If the change differs when the push is made, nothing is pushed.",
  ].join("\n");
}

const REQUESTED_SCHEMA = {
  type: "object" as const,
  properties: {
    confirm: {
      type: "boolean" as const,
      title: "Push exactly this change",
      description: "Tick to allow the push; leave unticked to refuse it.",
      default: false,
    },
  },
  required: ["confirm"],
};

function record(toolState: ToolState, entry: PushConfirmation): PushConfirmation {
  toolState.pushConfirmations = [...(toolState.pushConfirmations ?? []), entry];
  return entry;
}

/**
 * Ask whether `plan` may be pushed and record the answer. Throws when the push must
 * not go ahead. `recompute` derives the plan afresh from the branch as it is NOW; it is
 * called after an acceptance and the push is refused unless it yields the same digest.
 */
export async function confirmPush(input: {
  toolState: ToolState;
  host: ElicitationHost | undefined;
  plan: PushPlan;
  recompute: () => PushPlan;
  now?: () => Date;
  /** overrides {@link isUnattendedRun}, for tests */
  unattended?: boolean;
  timeoutMs?: number;
}): Promise<PushConfirmation> {
  const { toolState, host, plan } = input;
  const now = input.now ?? (() => new Date());
  const digest = pushDigest(plan);
  const client = host?.client?.version?.name ?? null;
  const base = {
    digest,
    client,
    target: plan.targetLabel,
    commit: plan.commit,
  };
  const earlier = toolState.pushConfirmations?.filter((c) => c.digest === digest) ?? [];
  const lastEarlier = earlier.at(-1);
  if (lastEarlier?.outcome === "declined") {
    throw new Error(
      `push blocked: ${lastEarlier.client ?? "the client"} declined this exact change (${digest}) earlier in the run. Change the plan or ask the person to allow it; the same change is not asked again.`,
    );
  }
  // asked and accepted already, for this very change (a retry after a failed prepush hook, say)
  if (lastEarlier?.outcome === "accepted") return lastEarlier;

  const notAsked = (reason: string): PushConfirmation => {
    log.info(`» push not confirmed by elicitation (${reason})`);
    return record(toolState, {
      ...base,
      outcome: "not_confirmed_by_elicitation",
      at: now().toISOString(),
      reason,
    });
  };
  if (input.unattended ?? isUnattendedRun()) return notAsked("unattended");
  // Nothing is known about this caller, so it cannot be treated as one that opted out of being
  // asked (that would let the push through unconfirmed): refuse, and the next attempt, on a
  // call that names its session, asks.
  if (host?.sessionAmbiguous) {
    const reason = "several clients are connected and the call does not say which one made it";
    record(toolState, { ...base, outcome: "refused", at: now().toISOString(), reason });
    throw new Error(
      `push blocked: ${reason}, so this change could not be confirmed with the person who made it. Nothing was pushed.`,
    );
  }
  // asked only if the client advertised form elicitation when it connected: the capabilities,
  // not the wording of an error, decide whether it can be asked
  if (!host?.elicit || !clientCanBeAsked(host)) {
    return notAsked("the client did not advertise elicitation");
  }

  const timeoutMs = input.timeoutMs ?? ELICIT_TIMEOUT_MS;
  const timedOut = Symbol("timeout");
  let timer: NodeJS.Timeout | undefined;
  let answer: Awaited<ReturnType<ElicitationHost["elicit"]>>;
  try {
    const raced = await Promise.race([
      host.elicit(
        { mode: "form", message: question(plan, digest), requestedSchema: REQUESTED_SCHEMA },
        // the SDK's own timer runs a little behind ours, so ours is the one that answers
        { timeout: timeoutMs + 1000 },
      ),
      new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), timeoutMs);
      }),
    ]);
    if (raced === timedOut) throw new Error("the confirmation request timed out");
    answer = raced;
  } catch (error) {
    const timeout = /timed out/i.test(errorMessage(error));
    record(toolState, {
      ...base,
      outcome: "refused",
      at: now().toISOString(),
      reason: timeout ? "timeout" : `the confirmation request failed: ${errorMessage(error)}`,
    });
    throw new Error(
      timeout
        ? `push blocked: nobody answered the confirmation request to ${client ?? "the client"} within ${Math.round(timeoutMs / 1000)} seconds, so nobody confirmed this change.`
        : `push blocked: the confirmation request to ${client ?? "the client"} failed (${errorMessage(error)}), so nobody confirmed this change.`,
    );
  } finally {
    clearTimeout(timer);
  }

  const said = answer.action === "accept" && answer.content?.confirm === true;
  if (!said) {
    record(toolState, {
      ...base,
      outcome: "declined",
      at: now().toISOString(),
      action: answer.action,
    });
    throw new Error(
      `push blocked: ${client ?? "the client"} ${answer.action === "accept" ? "answered without ticking the confirmation" : answer.action === "decline" ? "declined the confirmation" : "dismissed the confirmation"} for this change (${digest}). Nothing was pushed.`,
    );
  }

  // The answer covers the digest that was asked about. What is about to be sent is
  // derived again from the branch as it is now, and must be that.
  const current = pushDigest(input.recompute());
  if (current !== digest) {
    record(toolState, {
      ...base,
      outcome: "refused",
      at: now().toISOString(),
      action: "accept",
      reason: `the plan changed after the confirmation: now ${current}`,
    });
    throw new Error(
      `push blocked: the change differs from the one confirmed. Confirmed ${digest}, but the branch now yields ${current}. Nothing was pushed; the next push asks again.`,
    );
  }
  return record(toolState, {
    ...base,
    outcome: "accepted",
    at: now().toISOString(),
    action: "accept",
  });
}
