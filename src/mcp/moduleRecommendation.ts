/**
 * Which modules cover the resources a task needs, decided by comparison and not by the agent.
 *
 * `list_modules` says what the team approved; with more than a few entries the agent still had to
 * guess which one creates what. This compares the resource types asked for with the ones each module
 * declares, picks the fewest modules that cover them, and gives the comparison as the reason, so a
 * reviewer can check it. Approved modules and the repository's own come first; what they leave
 * uncovered is looked for among the registry's verified modules, and what is left after that is for
 * plain resources. A module nobody approved and the registry does not verify is never offered.
 */

import type { ModuleContract } from "#app/mcp/moduleContracts";
import { serviceKeywords } from "#app/mcp/moduleExtraction";

export interface Pick {
  module: ModuleContract;
  /** the types asked for that it creates and no module picked before it does */
  covers: string[];
  /** how many resource types it creates that nobody asked for */
  others: number;
  reason: string;
}

/** A module that creates a type no picked module covers, but is made for something else. */
export interface Passed {
  source: string;
  creates: string[];
}

const RANK: Record<ModuleContract["origin"], number> = { approved: 0, repository: 1, verified: 2 };
const ORIGIN: Record<ModuleContract["origin"], string> = {
  approved: "on the approved list",
  repository: "in this repository",
  verified: "marked verified by the registry",
};

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

interface Scored {
  module: ModuleContract;
  covers: string[];
  others: number;
}

/**
 * Types a module mostly creates for its own use: the role a network's flow logs run as is not the role
 * a task asks for. They count for a module only when it is made for them.
 */
const SUPPORTING =
  /_iam_|_kms_|_log_group$|_security_group|_role_assignment$|_identity$|_service_account$|_diagnostic_setting$|_management_lock$|_private_endpoint$/;

/**
 * The types of `left` that `module` is an answer for. Creating one is not enough: a cluster module
 * creates an IAM role, and is no answer to "an IAM role". The module's name has to say so for one of
 * the types (for each, when they are {@link SUPPORTING}), or at least half of what it creates was asked for.
 */
function answersFor(
  module: ModuleContract,
  left: readonly string[],
  needed: ReadonlySet<string>,
): string[] {
  const words = new Set(
    `${module.label} ${module.source.split("?")[0]}`.toLowerCase().split(/[^a-z0-9]+/),
  );
  const named = (type: string) => serviceKeywords(type).some((word) => words.has(word));
  const creates = left.filter((type) => module.creates.includes(type));
  const asked = module.creates.filter((type) => needed.has(type)).length;
  if (asked * 2 >= module.creates.length) return creates;
  const covers = creates.filter((type) => named(type) || !SUPPORTING.test(type));
  return covers.some(named) ? covers : [];
}

/** Best first. One order for the choice and its reason: `whyNot` walks the same tests. */
function compare(a: Scored, b: Scored): number {
  return (
    b.covers.length - a.covers.length ||
    RANK[a.module.origin] - RANK[b.module.origin] ||
    a.others - b.others ||
    a.module.source.localeCompare(b.module.source, "en")
  );
}

function whyNot(best: Scored, next: Scored): string {
  const over = `Chosen over ${next.module.source}, which `;
  if (next.covers.length !== best.covers.length) {
    return `${over}covers ${next.covers.length} of them.`;
  }
  if (next.module.origin !== best.module.origin) {
    return `${over}covers as many but is only ${ORIGIN[next.module.origin]}.`;
  }
  if (next.others !== best.others) {
    return `${over}covers as many but creates ${count(next.others, "other type")}.`;
  }
  return `${over}fits equally well: the two could not be told apart, so ask which one to use.`;
}

/** Pick the fewest `modules` that cover `needed`: the best one, then the best for what it leaves. */
export function pickModules(
  needed: readonly string[],
  modules: readonly ModuleContract[],
): { picks: Pick[]; passed: Passed[]; left: string[] } {
  const all = new Set(needed);
  const picks: Pick[] = [];
  let left = [...needed];
  while (left.length > 0) {
    const [best, ...others] = modules
      .filter((module) => !picks.some((p) => p.module === module))
      .map((module) => ({
        module,
        covers: answersFor(module, left, all),
        others: module.creates.filter((type) => !all.has(type)).length,
      }))
      .filter((s) => s.covers.length > 0)
      .sort(compare);
    if (!best) break;
    // one that covers other types is no alternative; it gets its own turn
    const next = others.find((o) => o.covers.some((type) => best.covers.includes(type)));
    const extra = best.others > 0 ? `, and ${count(best.others, "other type")}` : "";
    picks.push({
      ...best,
      reason:
        `It is ${ORIGIN[best.module.origin]} and creates ${share(best.covers.length, left.length, picks.length > 0)}${extra}.` +
        (next ? ` ${whyNot(best, next)}` : ""),
    });
    left = left.filter((type) => !best.covers.includes(type));
  }
  const passed = modules
    .filter((module) => !picks.some((p) => p.module === module))
    .map((m) => ({ source: m.source, creates: left.filter((type) => m.creates.includes(type)) }))
    .filter((m) => m.creates.length > 0);
  return { picks, passed, left };
}

/** "2 of the 4 types needed", "all 3 remaining types needed", "the type needed". */
function share(covered: number, of: number, again: boolean): string {
  const noun = `${again ? "remaining " : ""}type${of === 1 ? "" : "s"} needed`;
  if (covered < of) return `${covered} of the ${of} ${noun}`;
  return of === 1 ? `the ${noun}` : `all ${of} ${noun}`;
}

/** The registry provider a resource type belongs to; Microsoft's modules for azapi are under azurerm. */
export function providerOf(type: string): string {
  const prefix = type.split("_")[0] ?? "";
  return ["azapi", "azuread"].includes(prefix) ? "azurerm" : prefix;
}

/** What to search the registry for, most exact first: `aws_s3_bucket` gives "s3 bucket", then "s3". */
export function searchWords(types: readonly string[]): string[] {
  const words = types.flatMap((type) => {
    const service = type.split("_").slice(1);
    return [service.join(" "), service.at(-1) ?? "", service[0] ?? ""];
  });
  return [...new Set(words.filter((word) => word.length > 1))];
}
