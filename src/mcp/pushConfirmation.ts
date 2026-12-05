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
 *   - `not_confirmed_by_elicitation`: the client cannot be asked. The push proceeds as
 *     it did before this existed, and the record says it was not confirmed.
 *
 * A client that advertises elicitation but then fails the request is not treated as
 * one that cannot be asked: the push is refused, because nobody said yes.
 */
import { createHash } from "node:crypto";
import { errorMessage } from "@arkwarden/core/errors";
import type { Context } from "fastmcp";
import { REMEDIATE_AND_REFACTOR_MODE, REMEDIATE_MODE } from "#app/mcp/guardrails/paths";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";

export const PUSH_DIGEST_SCHEMA = "arkwarden/push-plan/v1";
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
const ELICIT_TIMEOUT_MS = 15 * 60 * 1000;

export type PushConfirmationOutcome =
  | "accepted"
  | "declined"
  | "refused"
  | "not_confirmed_by_elicitation";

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
export type ElicitationHost = Pick<Context<any>, "client" | "elicit">;

/**
 * The SDK refuses an elicitation the client never advertised before sending anything
 * ("Client does not support form elicitation."). That, and only that, is "cannot be asked".
 */
export function isElicitationUnsupported(error: unknown): boolean {
  return /does not support (form )?elicitation/i.test(errorMessage(error));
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
  if (!host?.elicit) return notAsked("the client gave this call no way to ask");

  let answer: Awaited<ReturnType<ElicitationHost["elicit"]>>;
  try {
    answer = await host.elicit(
      { mode: "form", message: question(plan, digest), requestedSchema: REQUESTED_SCHEMA },
      { timeout: ELICIT_TIMEOUT_MS },
    );
  } catch (error) {
    if (isElicitationUnsupported(error)) return notAsked("the client does not support elicitation");
    record(toolState, {
      ...base,
      outcome: "refused",
      at: now().toISOString(),
      reason: `the confirmation request failed: ${errorMessage(error)}`,
    });
    throw new Error(
      `push blocked: the confirmation request to ${client ?? "the client"} failed (${errorMessage(error)}), so nobody confirmed this change.`,
    );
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
