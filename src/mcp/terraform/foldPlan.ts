import type { FoldGroup, FoldMove } from "#app/mcp/terraform/folder";

/**
 * Reading a plan of a folded tree: which of its changes belong to which fold.
 *
 * A fold is proven by a plan that shows MOVES AND NOTHING ELSE. When it shows
 * more, the fold is not wrong as a whole: one group can be the cause (a value the
 * engine read as the same that the provider reads as different, a default that
 * differed) while the rest are clean. So the plan's changes are traced back to
 * the group whose resources they are, that group is left as it was, and the plan
 * is read again. A change that belongs to no group is not the fold's to explain
 * (drift the repository already had, or something the fold touched that it should
 * not have), and nothing is accepted on a plan that shows it.
 */

/** `module.a["k"].aws_x.y["k"]` → `aws_x.y["k"]`: the address inside whatever module it is in. */
function withoutModulePath(address: string): string {
  return address.replace(/^(?:module\.[^.[]+(?:\[(?:"[^"]*"|[^\]]*)\])?\.)+/, "");
}

/** the resource type and name of an address, whichever instance of it it names. */
function typeAndName(address: string): { type: string; name: string } | undefined {
  const m = /^([A-Za-z0-9_]+)\.([A-Za-z0-9_-]+)(?:\[.*\])?$/.exec(withoutModulePath(address));
  return m?.[1] && m[2] ? { type: m[1], name: m[2] } : undefined;
}

/** whether `address` is one of the resources `group` folded, as it is now or as it was. */
export function belongsToGroup(address: string, group: FoldGroup): boolean {
  const at = typeAndName(address);
  if (!at || at.type !== group.type) return false;
  return at.name === group.name || group.keys.includes(at.name);
}

export interface PlanChange {
  address: string;
  action: string;
}

export interface Blame {
  /** the changes of each group, by the group's address */
  byGroup: Map<string, PlanChange[]>;
  /** changes that are none of the groups' */
  unattributed: PlanChange[];
}

/** which group each change of a plan belongs to. */
export function blame(changes: readonly PlanChange[], groups: readonly FoldGroup[]): Blame {
  const byGroup = new Map<string, PlanChange[]>();
  const unattributed: PlanChange[] = [];
  for (const change of changes) {
    const group = groups.find((g) => belongsToGroup(change.address, g));
    if (!group) {
      unattributed.push(change);
      continue;
    }
    byGroup.set(group.address, [...(byGroup.get(group.address) ?? []), change]);
  }
  return { byGroup, unattributed };
}

/** `create aws_sqs_queue.queues["a"], delete aws_sqs_queue.a`, the first few. */
export function describeChanges(changes: readonly PlanChange[], shown = 4): string {
  const parts = changes.slice(0, shown).map((c) => `${c.action} \`${c.address}\``);
  if (changes.length > shown) parts.push(`and ${changes.length - shown} more`);
  return parts.join(", ");
}

export interface FoldSummaryInput {
  accepted: readonly FoldGroup[];
  moves: readonly FoldMove[];
  rejected: readonly { address: string; reason: string }[];
  plan: { moved: number; add: number; change: number; destroy: number };
}

/**
 * The part of a PR body this fold earns: what was folded, the plan that proves it,
 * and what was left alone. Built from the tool's own results, never the agent's
 * account of them.
 */
export function foldSummary(input: FoldSummaryInput): string {
  const lines: string[] = [];
  if (input.accepted.length > 0) {
    lines.push(
      `- ✅ \`terraform plan\`: only moves (+${input.plan.add} ~${input.plan.change} -${input.plan.destroy}, ${input.plan.moved} moved)`,
    );
    for (const g of input.accepted) {
      const keys = g.keys.map((k) => `\`${k}\``).join(", ");
      lines.push(
        `- Folded ${g.keys.length} \`${g.type}\` resources into \`${g.address}\` with a \`for_each\` over ${keys}` +
          (g.fields.length > 0
            ? `; what differs between them (${g.fields.map((f) => `\`${f}\``).join(", ")}) is a local.`
            : "."),
      );
    }
  }
  for (const r of input.rejected) {
    lines.push(`- Left as separate resources: \`${r.address}\`, ${r.reason}`);
  }
  if (input.accepted.length > 0) {
    const moves = input.moves.filter((m) => input.accepted.some((g) => moveInGroup(m, g)));
    if (moves.length > 0) {
      lines.push(
        "",
        "<details><summary>Moves</summary>",
        "",
        ...moves.map((m) => `- \`${m.from}\` → \`${m.to}\``),
        "",
        "</details>",
      );
    }
  }
  return lines.join("\n");
}

/** whether a move is one of the group's: it ends at one of the group's instances. */
export function moveInGroup(move: FoldMove, group: FoldGroup): boolean {
  return move.to.startsWith(`${group.address}[`);
}
