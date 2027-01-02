import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { globToRegex } from "@arkwarden/sandbox/glob";
import { gitShowManyOrNull } from "#app/mcp/gitShow";
import {
  isIgnoredByTerraform,
  isTerraformSource,
  readTerraformDirs,
  type TerraformFile,
} from "#app/mcp/guardrails/gitTrees";
import {
  BINARIES,
  type Binary,
  filesLoadedBy,
  guardsOfDir,
  guardsOfModule,
  guardWeakened,
  type IgnoreInfo,
  ignoreChange,
  ignoresOfDir,
  ignoresOfModule,
  localModuleCalls,
  moduleNames,
  NO_IGNORE,
  unreadModules,
} from "#app/mcp/guardrails/lifecycleGuard";
import {
  type MovedTarget,
  type ReadDir,
  resolveMovedTarget,
} from "#app/mcp/guardrails/movedTarget";
import {
  COST_OPTIMIZATION_MODE,
  changedFilesSinceRunStart,
  type GuardrailContext,
  isGuardedMode,
  MODERNIZE_DEPRECATED_MODE,
  REFACTOR_MODE,
  REFRESH_REMEDIATION_MODE,
  REMEDIATE_AND_REFACTOR_MODE,
  REMEDIATE_MODE,
  runMode,
  runStartSha,
  UPDATE_DEPENDENCIES_MODE,
} from "#app/mcp/guardrails/paths";
import { recordPrRefusal } from "#app/mcp/guardrails/prRefusal";
import {
  hasRecovery,
  type RecoverySettings,
  recoveryOfDir,
  recoveryOfModule,
  recoveryWeakened,
} from "#app/mcp/guardrails/recoveryGuard";
import {
  moduleCredentials,
  type RegistryModules,
  registryModulesOf,
} from "#app/mcp/guardrails/registryModules";
import { isTfJsonPath, tfJsonToHcl } from "#app/mcp/terraform/jsonConfig";
import { refactorProofForTree } from "#app/mcp/terraform/proofBinding";
import { type MovedBlock, parseMovedBlocks } from "#app/mcp/terraform/refactor/movedBlocks";
import {
  enumerateInstanceKeys,
  type Multiplicity,
  moduleCallMultiplicity,
  parseResourcesWithArgs,
} from "#app/mcp/terraform/refactor/resources";
import { planTreeFingerprint } from "#app/mcp/terraform/refactor/workspace";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { isUnfingerprintable, proofTreeFingerprint } from "#app/mcp/terraform/treeFingerprint";
import {
  type ConstraintChange,
  type DialectMarker,
  describeAfter,
  findDialectMarkers,
  foreignDialectIntroductions,
  guardVersionConstraints,
  type ModuleBlock,
  maskNonCode,
  moduleHops,
  parseModuleBlocks,
  type runTfAsync,
  type SourceFile,
  STATEFUL_RESOURCE_TYPES,
  stringEnd,
  stripIndices,
  walkFilesBySuffixDetailed,
} from "#app/scan/index";
import { log } from "#app/utils/cli";
import { gitExec } from "#app/utils/gitExec";
import { RefusalError } from "#app/utils/refusal";

/**
 * Block a push that introduces IaC syntax exclusive to a binary this repo shows
 * no sign of using (TOFU-1).
 *
 * The Terraform-dialect write allow-list already stops us CREATING a file the
 * customer's runner would ignore; this is the other half — writing OpenTofu-only
 * syntax into a repo that runs Terraform (or Terraform 1.14-only syntax into one
 * that runs OpenTofu), which parses fine here and fails at their `init`.
 *
 * The test is relative, never absolute: whatever dialect the repo already
 * demonstrates, we may keep using. A repo that demonstrates neither gets the
 * conservative answer — introduce nothing exclusive — because at that point a
 * choice is a guess about someone else's pipeline.
 *
 * Fails OPEN on a missing run-start baseline, unlike the secret gate: an inlined
 * secret is unrecoverable once pushed, whereas a dialect slip fails loudly and
 * harmlessly in the customer's own `init`, and blocking every push on a baseline
 * we could not read would trade a real fix for a hypothetical one. It fails open
 * for the same reason on a TRUNCATED evidence walk — see below.
 */
export function assertNoForeignDialectIntroduced(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  const base = runStartSha(ctx);
  if (!base) {
    log.info("» dialect guardrail skipped — no run-start baseline to compare against");
    return;
  }
  // `--no-renames` for the reason `changedFilesSinceRunStart` documents, and it
  // is load-bearing HERE in a way it is nowhere else: with detection on, git
  // reports a rename as the NEW path alone, so `git mv env/main.tf
  // envs/dev/main.tf` yields one changed file whose `before` is empty at that
  // path — and every dialect marker the file already carried reads as one this
  // run introduced. The old path is what proves the repo already used that
  // dialect, so it must be in the diff.
  // `-z`: names come back as stored, never quoted or escaped
  const names = gitExec(["diff", "--no-renames", "--name-only", "-z", base, "HEAD"], {
    log: false,
  })
    .split("\0")
    .filter((l) => l.endsWith(".tf") || l.endsWith(".tofu"));
  if (names.length === 0) return;

  const changedSet = new Set(names);
  // one read of each tree, not one `git show` per file and ref. A read that fails throws
  // and blocks the push: an unreadable tree is not an empty one.
  const readAt = (ref: string): Map<string, string> =>
    new Map([...gitShowManyOrNull(ref, names)].map(([file, text]) => [file, text ?? ""] as const));
  const beforeText = readAt(base);
  const afterText = readAt("HEAD");
  // absent at a ref — a file this run created (or deleted) — reads as empty
  const changed = names.map((file) => ({
    file,
    before: beforeText.get(file) ?? "",
    after: afterText.get(file) ?? "",
  }));

  // what the repo already demonstrated, from the files this run did NOT touch.
  //
  // The walk is BOUNDED (depth + file cap), and a partial evidence set cannot
  // carry this gate's claim. "This repository shows no sign of that dialect" read
  // off a tree we only half-walked says we did not look, not that it is not
  // there — and on a monorepo whose one OpenTofu-demonstrating file fell past the
  // cap, every subsequent OpenTofu edit would be refused as foreign. So a walk
  // that was cut short skips the gate, the same fail-open posture as the missing
  // baseline above.
  const established: DialectMarker[] = [];
  const cwd = ctx.payload.cwd ?? process.cwd();
  const walks = [walkFilesBySuffixDetailed(cwd, ".tf"), walkFilesBySuffixDetailed(cwd, ".tofu")];
  const cutShort = walks.find((w) => w.truncated !== null)?.truncated;
  if (cutShort) {
    // a WARNING, not an info line: the skip means a whole gate went dark for
    // this push, and an operator scanning the log should see that cost.
    log.warning(
      `» dialect guardrail skipped — evidence walk truncated (${
        cutShort.reason === "file-cap"
          ? `hit the ${cutShort.cap}-file cap`
          : `refused a directory past the ${cutShort.maxDepth}-level depth limit`
      }); foreign-dialect introduction is not being checked for this push`,
    );
    return;
  }
  for (const rel of walks.flatMap((w) => w.files)) {
    const file = rel.replace(/\\/g, "/");
    if (changedSet.has(file)) continue;
    try {
      established.push(...findDialectMarkers(readFileSync(join(cwd, rel), "utf8"), file));
    } catch {
      /* unreadable file — smaller evidence set, never a wrong one */
    }
  }

  const introduced = foreignDialectIntroductions(changed, established);
  if (introduced.length > 0) {
    throw new Error(
      "push blocked (dialect guardrail): the change introduces syntax exclusive to a binary this " +
        "repository shows no sign of using, so it would parse here and fail in the customer's own " +
        "`init`. Rewrite these using constructs the repo already uses:\n" +
        introduced.map((m) => `  - ${m.file}:${m.line} ${m.detail} — ${m.dialect}-only`).join("\n"),
    );
  }
  log.info("» dialect guardrail ok (no cross-dialect syntax introduced)");
}

/** resource addresses the operator has explicitly allowed to be destroyed/replaced. */
function resolveAllowReplace(ctx: GuardrailContext): string[] {
  return ctx.payload.allowReplace ?? [];
}

export function isReplaceAllowed(address: string, allowList: string[]): boolean {
  return allowList.some(
    (a) => a === "*" || a === "all" || a === address || globToRegex(a).test(address),
  );
}

/** Split a plan's stateful destroy/replace set by whether the operator's
 *  `allow_replace` list covers each address. `blocked` is what
 *  {@link assertNoBlockedDestroy} throws on at push — surfacing it at plan time
 *  lets a committing mode abandon BEFORE the wasted commit/push round-trip. */
export function partitionStatefulDestroy<T extends { address: string }>(
  stateful: T[],
  allowList: string[],
): { blocked: T[]; allowed: T[] } {
  const blocked: T[] = [];
  const allowed: T[] = [];
  for (const r of stateful) {
    (isReplaceAllowed(r.address, allowList) ? allowed : blocked).push(r);
  }
  return { blocked, allowed };
}

/**
 * G8 — block a push whose diff moves a provider or registry-module version
 * constraint across a MAJOR without a human, or widens one so it FLOATS across
 * majors.
 *
 * This existed only as prose before: `terraform_version_currency` computes
 * `majors_behind` and its tool description tells the model to apply a major bump
 * "only with a `needs-human` label". An instruction handed to a model holds
 * until the model has an off day, and a provider major renames arguments and
 * removes blocks — the failure is a repo that no longer plans.
 *
 * DERIVED FROM GIT, NOT FROM A TOOL CALL. Every other signal a push guardrail
 * reads is recorded by a tool the agent chose to run; this one re-reads the two
 * trees itself, so it cannot be sidestepped by not calling anything. The push
 * path has already refused a dirty working tree by this point, so HEAD is the
 * after-tree.
 *
 * TWO VERDICTS, DELIBERATELY UNEQUAL:
 *
 *  - **floats across majors** (`>= 4.0`, or the constraint removed entirely) is
 *    refused outright and `allow_major_upgrade` does not unlock it. The product
 *    scope says it "will not float a constraint across a major version", and
 *    this guard only fires on constraints the RUN changed — so refusing costs a
 *    customer nothing they already had, and permits nothing we promised not to
 *    do.
 *  - **crosses a major** (`~> 5.0` → `~> 6.0`) is legitimate, valuable work that
 *    is simply not autonomous. It is refused by default and unlocked per
 *    provider/module by `allow_major_upgrade`, mirroring `allow_replace`.
 *
 * No-op outside guarded modes, and no-op when no Terraform-dialect source
 * changed.
 *
 * `.tofu` counts here for the same reason it counts in `DEFAULT_ALLOWED_PATHS`,
 * and the two MUST move together: a `required_providers` block is valid in a
 * `.tofu` file, and on a shadow-file repo it is the file OpenTofu actually
 * loads. Filtering to `.tf` alone once the write surface included `.tofu` left
 * this guard bypassable by putting the floated constraint in the other dialect's
 * file — `changed.length === 0` returns early and nothing is checked.
 * `.tfvars` is still excluded: it carries values, never version constraints.
 */
export function assertNoUnreviewedMajorBump(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  const base = runStartSha(ctx);
  if (!base) return;

  const changed = changedFilesSinceRunStart(ctx).filter(isTerraformSource);
  if (changed.length === 0) return;

  const unreadable = new Set<string>();
  const readAt = (ref: string): SourceFile[] => {
    const out: SourceFile[] = [];
    for (const [path, text] of gitShowManyOrNull(ref, changed)) {
      // a file added or deleted this run has no content at one of the two refs;
      // an absent side is simply omitted, which the constraint diff already
      // treats as "no constraint there".
      if (text === null) continue;
      // a JSON configuration is read as the HCL it stands for; one that cannot be is not "no constraint"
      const hcl = isTfJsonPath(path) && text.trim() !== "" ? tfJsonToHcl(text) : text;
      if (hcl === null) unreadable.add(path);
      else out.push({ path, hcl });
    }
    return out;
  };

  const baseFiles = readAt(base);
  const headFiles = readAt("HEAD");
  if (unreadable.size > 0) {
    throw new Error(
      `push blocked (Terraform-only guardrail): ${[...unreadable].sort().join(", ")} could not be read ` +
        `as a Terraform JSON configuration, so the version constraints in it cannot be checked. Fix the ` +
        `file, or revert it.`,
    );
  }

  const verdict = judgeVersionConstraints(baseFiles, headFiles);
  if (verdict.floating.length > 0) {
    throw new Error(
      `push blocked (Terraform-only guardrail): this change makes ${verdict.floating.length} version ` +
        `constraint(s) admit MORE THAN ONE MAJOR, so a later \`terraform init\` can install a new major ` +
        `with no commit in this repo — the one thing pinning exists to prevent. Pin each to a single ` +
        `major (\`~> 5.0\`) or an exact version. This is not unlockable by \`allow_major_upgrade\`:\n` +
        verdict.floating
          .map((c) => `  - ${c.kind} ${c.name}: '${c.before ?? "(none)"}' → '${describeAfter(c)}'`)
          .join("\n"),
    );
  }

  const allow = ctx.payload.allowMajorUpgrade ?? [];
  // an operator names a dependency by what it IS — `terraform-aws-modules/s3-bucket/aws`,
  // `hashicorp/aws` — as readily as by the call or local name this repo gives it
  const allowed = (c: ConstraintChange) =>
    isReplaceAllowed(c.name, allow) || (c.source !== null && isReplaceAllowed(c.source, allow));
  const blocked = verdict.crossing.filter((c) => !allowed(c));
  if (blocked.length === 0) {
    if (verdict.crossing.length > 0) {
      log.info(
        `» major-bump guardrail ok (${verdict.crossing.length} major upgrade(s) allowed via allow_major_upgrade)`,
      );
    }
    return;
  }
  throw new Error(
    `push blocked (Terraform-only guardrail): this change moves ${blocked.length} version constraint(s) ` +
      `ACROSS A MAJOR. A provider/module major renames arguments and removes blocks, so the upgrade needs a ` +
      `human to review the interface change — it is real work, but it is not autonomous work. Either revert ` +
      `the constraint to its original major, or, if the upgrade is genuinely intended, set the ` +
      `\`allow_major_upgrade\` input to include the name or source:\n` +
      blocked
        .map(
          (c) =>
            `  - ${c.kind} ${c.name}${c.source ? ` (${c.source})` : ""}: '${c.before}' → '${c.after}'`,
        )
        .join("\n"),
  );
}

/** the files one binary loads from each directory, keyed by directory */
function loadedByDirectory(files: SourceFile[], binary: Binary): Map<string, SourceFile[]> {
  const dirs = new Map<string, SourceFile[]>();
  for (const f of files)
    dirs.set(posix.dirname(f.path), [...(dirs.get(posix.dirname(f.path)) ?? []), f]);
  return new Map([...dirs].map(([dir, own]) => [dir, filesLoadedBy(own, binary)]));
}

/**
 * {@link guardVersionConstraints} one directory and one binary at a time. A directory is a module
 * with its own constraints, and the guard keeps the first declaration of a name it meets: judged
 * all together, `aws` in one root (or in a `.tofu` twin) would stand in for every other. A root
 * that moved is compared with what the run took away.
 */
function judgeVersionConstraints(base: SourceFile[], head: SourceFile[]) {
  const floating = new Map<string, ConstraintChange>();
  const crossing = new Map<string, ConstraintChange>();
  for (const binary of BINARIES) {
    const before = loadedByDirectory(base, binary);
    const after = loadedByDirectory(head, binary);
    const blank = (files: SourceFile[] | undefined) => !files?.some((f) => f.hcl.trim() !== "");
    const vanished = [...before].flatMap(([dir, files]) => (blank(after.get(dir)) ? files : []));
    for (const [dir, files] of after) {
      const was = before.get(dir);
      const verdict = guardVersionConstraints(blank(was) ? vanished : (was ?? []), files);
      const key = (c: ConstraintChange) => [c.kind, c.name, c.before, c.after].join("\n");
      for (const c of verdict.floating) floating.set(key(c), c);
      for (const c of verdict.crossing) crossing.set(key(c), c);
    }
  }
  return { floating: [...floating.values()], crossing: [...crossing.values()] };
}

/**
 * Block a push that `terraform_plan` showed would DELETE or REPLACE a stateful
 * (data-bearing) resource — RDS, S3, EBS, a SQL database, etc. A best-practice
 * remediation should never destroy data; if the replacement is genuinely
 * intended the operator opts in per-resource via the `allow_replace` input
 * (an address, a glob, or `*`/`all`). No-op outside guarded modes.
 *
 * The agent job runs no terraform and holds no cloud credentials, so the plan this
 * reads is one a credentials job took (`plan-bundle`) and the run read through
 * `terraform_plan`. When there is none, or it no longer describes the tree being
 * pushed, the git diff answers instead (a deleted stateful resource block with no
 * `moved {}` or `allow_replace`). What the diff cannot see is a forced replacement
 * (a force-new argument change): the verdict job (`plan-verdict`) catches it after the
 * push, and a pull request opened in a guarded mode stays a draft until that passes.
 */
export function assertNoBlockedDestroy(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  const session = scanSessionOf(ctx.toolState);
  // A plan a credentials job handed over cannot be re-run in this job, so once the tree moved on
  // from the one it described it is not evidence about what is being pushed, and the "re-run
  // terraform_plan" below could never be done. The git diff answers instead, as when no plan ran.
  const planned =
    session.lastPlanFromBundle && !planDescribesPushedTree(session)
      ? undefined
      : session.plannedDestroy;
  const allow = resolveAllowReplace(ctx);

  if (planned && planned.stateful.length > 0) {
    const { blocked } = partitionStatefulDestroy(planned.stateful, allow);
    if (blocked.length > 0) {
      throw new Error(
        `push blocked (Terraform-only guardrail): terraform plan shows this change would DESTROY or REPLACE ` +
          `${blocked.length} stateful resource(s), which would likely cause data loss — a best-practice ` +
          `remediation should not. Abandon this change, or, ONLY if the replacement is genuinely intended, ` +
          `set the \`allow_replace\` input to include the resource address(es):\n` +
          blocked.map((r) => `  - ${r.address} (${r.action}, ${r.type})`).join("\n"),
      );
    }
  }

  if (planned) {
    // A plan is evidence about the tree it read, and the agent keeps editing
    // afterwards: a clean verdict about an earlier tree says nothing about the one
    // being pushed. Same binding the refactor proof gate applies, and the same
    // fail-closed reading of a plan that recorded no fingerprint.
    if (!planDescribesPushedTree(session)) {
      throw new Error(
        "push blocked (Terraform-only guardrail): the last terraform_plan was taken of an earlier " +
          "tree than the one being pushed, so its stateful destroy/replace verdict does not describe " +
          "this change. Re-run terraform_plan on the final tree (after your last edit) and push again.",
      );
    }
    // The plan speaks for the roots it covered. A root it skipped (no backend
    // credentials, a failed init) or never discovered has no verdict, so what the
    // diff removes there is read from git exactly as when no plan ran.
    const unplanned = removedStatefulResources(
      ctx,
      allow,
      (dir, place) => !dirCoveredByPlan(dir, session.lastPlanRoots, place.prefix),
    );
    if (unplanned.length > 0) throw removalError(unplanned, "no plan of the roots they sit in");
    if (planned.stateful.length > 0) {
      log.info(
        `» destroy-block guardrail ok (${planned.stateful.length} stateful destroy/replace allowed via allow_replace)`,
      );
    }
    return;
  }

  // No plan ran (no cloud credentials): derive the answer from git instead of
  // staying silent. Deleting a stateful resource's block destroys it on the next
  // apply, and that is visible in the diff without any plan.
  const removed = removedStatefulResources(ctx, allow);
  if (removed.length === 0) return;
  throw removalError(removed, "no plan of the pushed tree");
}

function removalError(removed: string[], missing: string): Error {
  return new Error(
    `push blocked (Terraform-only guardrail): this change REMOVES ${removed.length} stateful ` +
      `(data-bearing) resource block(s) with ${missing} to show otherwise, so the next ` +
      `apply would DESTROY them and likely cause data loss. Restore the block, declare the relocation ` +
      `with a \`moved {}\` block that this change adds and whose target exists (in this repository, or ` +
      `in a registry module pinned to one exact version), or, ONLY if the ` +
      `deletion is genuinely intended, set the \`allow_replace\` input to include the ` +
      `resource address(es):\n` +
      removed.map((r) => `  - ${r}`).join("\n"),
  );
}

/**
 * Where the working directory sits in its repository. The engine runs from
 * `payload.cwd`, which may be a subdirectory (`infra/`), but git reports a changed
 * path from the repository root: `prefix` is the working directory's offset from
 * that root (`""` at the root, else `infra`) and `top` is the root itself. The plan
 * records its roots relative to the working directory, so each must be placed against the
 * root before it meets a git path.
 *
 * Throws when git cannot say, so the gate that asked fails closed.
 */
function repoPlacement(): { top: string; prefix: string } {
  const [top, prefix = ""] = gitExec(["rev-parse", "--show-toplevel", "--show-prefix"], {
    log: false,
  }).split("\n");
  if (!top) throw new Error("git could not say where the repository root is");
  return { top, prefix: prefix.trim().replace(/\/+$/, "") };
}

/** a directory the plan recorded (relative to the working directory), as a repository-relative path. */
function repoRelativeDir(prefix: string, dir: string): string {
  const joined = posix.normalize(posix.join(prefix, dir.replace(/\\/g, "/") || "."));
  return joined === "" ? "." : joined.replace(/\/+$/, "") || ".";
}

/**
 * Did the last plan cover this directory? Only when the directory IS a root that
 * planned. `dir` is repository-relative (it comes from git) and the plan's roots
 * are relative to the working directory, so they are compared once `prefix`, the
 * working directory's offset from the repository root, is applied to them. A module directory is never inferred as covered: neither the editable
 * HCL nor `.terraform/modules/modules.json` (both agent-writable) is trusted
 * evidence, and a module an unplanned root also calls would be suppressed wrongly.
 * So module dirs, a sibling `modules/` tree, a stack the plan never discovered, a
 * root discovered but not planned, and everything when the plan recorded no roots
 * all get the git removal check.
 */
function dirCoveredByPlan(
  dir: string,
  roots: { planned: string[]; all: string[] } | undefined,
  prefix: string,
): boolean {
  if (!roots) return false;
  const target = repoRelativeDir("", dir);
  return roots.planned.some((r) => repoRelativeDir(prefix, r) === target);
}

/** a `moved {}` block this run added: `from` as written, `fromAddress` with instance keys stripped */
interface CoveringMove {
  from: string;
  fromAddress: string;
  to: string;
  target: MovedTarget;
}

/** Does `move` carry the resource at `address`, which had `multi` as its `count` / `for_each`? */
function covers(move: CoveringMove, address: string, multi: Multiplicity | null): boolean {
  if (move.fromAddress !== address) return false;
  // one instance of a registry module's resource was checked, so only a single instance may land there
  return !move.target.registry || (multi === null && move.from === address);
}

/**
 * The directories a `moved {}` target is looked for in, as the commit being pushed holds them.
 * The disk is no evidence: a file git ignores, or one marked `skip-worktree`, can say something
 * else there while the tree counts as clean.
 */
function committedDirs(): ReadDir {
  const known = new Map<string, ReturnType<ReadDir>>();
  return (dir) => {
    if (dir === ".." || dir.startsWith("../") || posix.isAbsolute(dir)) return [];
    const files = known.get(dir) ?? readCommittedDir(dir);
    known.set(dir, files);
    return files;
  };
}

function readCommittedDir(dir: string): ReturnType<ReadDir> {
  const read = readTerraformDirs("HEAD", [dir], new Set(), { strict: true });
  return [
    ...(read.dirs.get(dir) ?? []),
    ...read.unreadable.map((path) => ({ path, hcl: "", unreadable: true })),
  ];
}

/**
 * The `moved {}` blocks this run ADDED in `dir` whose target resolves in the pushed tree. A block
 * the base already carried is an earlier refactor's relocation, not this run's, and one
 * pointing at a module or resource that does not exist moves nothing: the
 * resource is destroyed all the same.
 */
function coveringMoves(
  before: readonly MovedBlock[],
  after: readonly MovedBlock[],
  dir: string,
  readDir: ReadDir,
  binary: Binary,
  modules: RegistryModules,
  /** filled with why a target in a registry module could not be confirmed, by `from` address */
  refused?: Map<string, string>,
): CoveringMove[] {
  // a block credits a removal only when its `from` is the plain `<type>.<name>`
  // at THIS directory's own level: `module.x.aws_db.a` relocates a resource inside
  // a module, and says nothing about a top-level `aws_db.a` disappearing here.
  const fromOf = (m: MovedBlock): string | undefined => {
    const from = stripIndices(m.from);
    return moduleHops(from).length === 0 ? from : undefined;
  };
  const had = new Set(
    before.flatMap((m) => {
      const from = fromOf(m);
      return from === undefined ? [] : [`${m.from}=>${m.to}`];
    }),
  );
  const out: CoveringMove[] = [];
  for (const m of after) {
    const fromAddress = fromOf(m);
    if (fromAddress === undefined) continue;
    if (had.has(`${m.from}=>${m.to}`)) continue;
    const target = resolveMovedTarget(readDir, dir, m.to, binary, modules);
    if (typeof target === "string") refused?.set(fromAddress, target);
    else if (target) out.push({ from: m.from, fromAddress, to: m.to, target });
  }
  return out;
}

/**
 * Read the registry modules that this run's `moved {}` blocks lead into, so that the push gates,
 * which do not wait for anything, can judge them. A module that cannot be read leaves the
 * relocation unconfirmed, and the gates refuse it as they do any other.
 */
export async function readMovedRegistryModules(
  ctx: GuardrailContext,
  runTerraform?: typeof runTfAsync,
): Promise<void> {
  if (!isGuardedMode(ctx)) return;
  const base = runStartSha(ctx);
  if (!base) return;
  const changed = changedFilesSinceRunStart(ctx).filter(isTerraformSource);
  if (changed.length === 0) return;
  const dirs = [...new Set(changed.map((f) => posix.dirname(f)))];
  const before = readTerraformDirs(base, dirs, new Set(changed)).dirs;
  const after = readTerraformDirs("HEAD", dirs, new Set(changed)).dirs;
  const readDir = committedDirs();
  const modules = registryModulesOf(ctx);
  modules.begin();
  for (const dir of dirs) {
    for (const binary of BINARIES) {
      const movedIn = (files: readonly TerraformFile[]) =>
        filesLoadedBy(files, binary).flatMap((f) => parseMovedBlocks(f.hcl));
      coveringMoves(
        movedIn(before.get(dir) ?? []),
        movedIn(after.get(dir) ?? []),
        dir,
        readDir,
        binary,
        modules,
      );
    }
  }
  await modules.fetchWanted(moduleCredentials(ctx), runTerraform);
}

/** a `module` call of a directory, with its `count` / `for_each` */
interface ModuleCall {
  call: ModuleBlock;
  multi: Multiplicity | null;
}

/** what the files one binary loads from a directory declare */
interface Declarations {
  /** `<type>.<name>` to its `count` / `for_each` (null: a single instance) */
  resources: Map<string, Multiplicity | null>;
  modules: Map<string, ModuleCall>;
  moved: MovedBlock[];
}

/** Merged as Terraform does: an override file changes only what it sets on a declared block. */
function declarationsOf(files: readonly TerraformFile[]): Declarations {
  const resources = new Map<string, Multiplicity | null>();
  const modules = new Map<string, ModuleCall>();
  const moved: MovedBlock[] = [];
  const name = (f: TerraformFile) => posix.basename(f.path);
  const ordered = [...files].sort(
    (a, b) =>
      Number(OVERRIDE_FILE.test(a.path)) - Number(OVERRIDE_FILE.test(b.path)) ||
      name(a).localeCompare(name(b)),
  );
  for (const { path, hcl } of ordered) {
    const override = OVERRIDE_FILE.test(path);
    for (const r of parseResourcesWithArgs(hcl)) {
      const address = `${r.type}.${r.name}`;
      if (!override || (r.multiplicity && resources.has(address))) {
        resources.set(address, r.multiplicity);
      }
    }
    const multiOfCall = moduleCallMultiplicity(hcl);
    for (const call of parseModuleBlocks(hcl)) {
      const multi = multiOfCall.get(call.name) ?? null;
      const declared = modules.get(call.name);
      if (!override) modules.set(call.name, { call, multi });
      else if (declared) {
        modules.set(call.name, {
          call: call.source ? call : declared.call,
          multi: multi ?? declared.multi,
        });
      }
    }
    // an override that sets only a call's `count` has no source, so no block is parsed above
    if (override) {
      for (const [call, multi] of multiOfCall) {
        const declared = modules.get(call);
        if (declared && multi) modules.set(call, { ...declared, multi });
      }
    }
    moved.push(...parseMovedBlocks(hcl));
  }
  return { resources, modules, moved };
}

/**
 * Stateful resource blocks this run REMOVED from a directory without an
 * `allow_replace` entry or a `moved {}` block that covers it. A same-type block
 * appearing beside the removal covers nothing: that is a rename, and a rename
 * without a relocation is a destroy and a create. A covering block must be one
 * THIS run added (a repo carrying moves from an earlier refactor is not
 * relocating now) and its target must resolve in the pushed tree
 * ({@link resolveMovedTarget}): a block pointing at a module that does not
 * exist moves nothing, and the resource is destroyed all the same. Read from git at both refs, so it cannot be skipped by not
 * calling a tool.
 *
 * Judged once for each binary, on every file it loads from a changed directory: a `.tofu` file
 * hides its `.tf` twin from OpenTofu and is never read by Terraform.
 *
 * `inScope` limits the answer to some directories: with a plan on record, only
 * the ones the plan did not cover.
 */
/**
 * A directory already holding OpenTofu-only syntax is one Terraform could never load, so it says
 * nothing about what Terraform loses.
 */
function neverLoads(binary: Binary, files: readonly TerraformFile[]): boolean {
  return (
    binary === "terraform" &&
    files.some((f) => findDialectMarkers(f.hcl, f.path).some((m) => m.dialect === "opentofu"))
  );
}

/** Which of `paths` (repository-relative) are symlinks, git mode 120000, at `ref`. */
function symlinkedAt(ref: string, paths: readonly string[]): string[] {
  if (paths.length === 0) return [];
  return gitExec(["ls-tree", "-z", "--full-tree", ref, "--", ...paths], { log: false })
    .split("\0")
    .flatMap((entry) => /^120000 \w+ [0-9a-f]+\t([\s\S]+)$/.exec(entry)?.[1] ?? []);
}

function removedStatefulResources(
  ctx: GuardrailContext,
  allow: string[],
  inScope: (dir: string, place: { top: string; prefix: string }) => boolean = () => true,
): string[] {
  const base = runStartSha(ctx);
  if (!base) return [];
  const changed = changedFilesSinceRunStart(ctx).filter(isTerraformSource);
  if (changed.length === 0) return [];
  const place = repoPlacement();
  const readDir = committedDirs();

  // A symlink at a Terraform file's place is followed by Terraform, but git hands this reader
  // the link's target path as the file's text, which declares nothing: a symlinked override or
  // a retargeted link would read as an empty file. Either side counts.
  const symlinked = new Set([...symlinkedAt(base, changed), ...symlinkedAt("HEAD", changed)]);

  // changed files that cannot be read with confidence, and the override files among them
  const unreadable = new Map<string, string>();
  const overrides = new Map<string, { dir: string; hcl: string }>();
  const readChanged = (ref: string) => {
    for (const [path, text] of gitShowManyOrNull(ref, changed)) {
      if (!text) continue;
      const dir = posix.dirname(path);
      // a JSON configuration is read as the HCL it stands for
      const hcl = isTfJsonPath(path) ? tfJsonToHcl(text) : text;
      // a file this reader cannot follow to its end hides whatever follows the break
      if (hcl === null || !bracesBalance(hcl)) unreadable.set(path, dir);
      if (hcl !== null && OVERRIDE_FILE.test(path)) overrides.set(path, { dir, hcl });
    }
  };
  readChanged(base);
  // override files count at HEAD only: one the base carried is the state the repo already applies
  overrides.clear();
  readChanged("HEAD");

  const out: string[] = [];
  const excused = (address: string, dir: string) =>
    isReplaceAllowed(address, allow) ||
    isReplaceAllowed(dir === "." ? address : `${dir}/${address}`, allow);
  // Terraform merges an override file into the declarations of its directory: a `count = 0`
  // there empties a resource the file never declares anew, and a diff of declared blocks does
  // not show it. So any resource or call an added or changed override file names may be
  // altered or emptied, and is read as possibly destroyed.
  for (const [path, { dir, hcl }] of overrides) {
    if (!inScope(dir, place)) continue;
    const names = [
      ...parseResourcesWithArgs(hcl)
        .filter((r) => STATEFUL_RESOURCE_TYPES.has(r.type))
        .map((r) => `${r.type}.${r.name}`),
      ...[...moduleCallMultiplicity(hcl).keys()].map((n) => `module.${n}`),
    ];
    for (const address of names) {
      if (excused(address, dir)) continue;
      out.push(
        `${dir === "." ? address : `${dir}/${address}`} (named in override file ${path}, which may alter or empty it)`,
      );
    }
  }
  for (const [path, dir] of unreadable) {
    if (!inScope(dir, place) || isReplaceAllowed(path, allow)) continue;
    out.push(`${path} (changed file could not be read with confidence)`);
  }
  for (const path of [...symlinked].sort()) {
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
    if (!inScope(dir, place) || isReplaceAllowed(path, allow)) continue;
    out.push(`${path} (a symlink where Terraform reads a file, which this check does not follow)`);
  }
  const dirs = [...new Set(changed.map((f) => posix.dirname(f)))]
    .filter((dir) => inScope(dir, place))
    .sort();
  const before = readTerraformDirs(base, dirs, new Set(changed)).dirs;
  const after = readTerraformDirs("HEAD", dirs, new Set(changed)).dirs;
  // by address, so that a loss both binaries see is reported once
  const resources = new Map<string, string>();
  const calls = new Map<string, string>();
  for (const dir of dirs) {
    for (const binary of BINARIES) {
      const beforeFiles = filesLoadedBy(before.get(dir) ?? [], binary);
      if (neverLoads(binary, beforeFiles)) continue;
      const was = declarationsOf(beforeFiles);
      const now = declarationsOf(filesLoadedBy(after.get(dir) ?? [], binary));
      const refused = new Map<string, string>();
      const moves = coveringMoves(
        was.moved,
        now.moved,
        dir,
        readDir,
        binary,
        registryModulesOf(ctx),
        refused,
      );
      for (const [address, multi] of [...was.resources].sort(([a], [b]) => a.localeCompare(b))) {
        if (!STATEFUL_RESOURCE_TYPES.has(address.slice(0, address.indexOf(".")))) continue;
        // the block is still there but this run added a `count` / `for_each` or changed it to
        // something not provably one or more: without a plan that may leave it no instance, and
        // the next apply destroys what it had as surely as deleting the block would
        const kept = now.resources.has(address);
        const disabled = kept && mayLeaveNoInstance(multi, now.resources.get(address) ?? null);
        if (kept && !disabled) continue;
        if (moves.some((m) => covers(m, address, multi)) || excused(address, dir)) continue;
        const qualified = dir === "." ? address : `${dir}/${address}`;
        if (resources.has(qualified)) continue;
        resources.set(
          qualified,
          disabled
            ? `${qualified} (count / for_each added or changed, not provably one or more)`
            : `${qualified}${whyUncovered(address, multi, moves, refused)}`,
        );
      }
      for (const [qualified, message] of removedModuleCalls(base, dir, was, now, allow)) {
        if (!calls.has(qualified)) calls.set(qualified, message);
      }
    }
  }
  out.push(...resources.values(), ...calls.values());
  return out;
}

/** what is wrong with a `moved {}` block that leads `address` into a registry module, or "" */
function whyUncovered(
  address: string,
  multi: Multiplicity | null,
  moves: readonly CoveringMove[],
  refused: ReadonlyMap<string, string>,
): string {
  const why = moves.some((m) => m.fromAddress === address)
    ? `the resource ${multi ? "has count or for_each" : "is named with an instance key"}, and only a single instance can be followed into a registry module without a plan`
    : refused.get(address);
  return why === undefined ? "" : ` (its moved block is not confirmed: ${why})`;
}

/**
 * Module calls this run REMOVED, or gave a `count` / `for_each` that may leave them no instance,
 * where the module may hold stateful resources: the next apply destroys what the module
 * managed as surely as deleting a resource block would, and the diff shows only the call. A
 * local module is read at the base ref ({@link moduleMayHoldState}); one whose contents cannot
 * be read here (registry, git, a computed source, a path outside the repository) is
 * unverifiable and counts as stateful. Excused like a resource: `allow_replace` naming
 * `module.<name>`, or a `moved {}` block this run added from the call to a call that is declared.
 */
function removedModuleCalls(
  base: string,
  dir: string,
  before: Declarations,
  after: Declarations,
  allow: string[],
): Map<string, string> {
  const out = new Map<string, string>();
  const hadMoves = new Set(before.moved.map((m) => `${m.from}=>${m.to}`));
  for (const [name, was] of [...before.modules].sort(([a], [b]) => a.localeCompare(b))) {
    const now = after.modules.get(name);
    // a call that stays but points at another module (`source`, a version or git ref bump of
    // the same module aside) is a replacement: what the old module managed is destroyed
    // unless the new one declares it again, which is not readable here
    const replaced = now !== undefined && moduleIdentity(now.call) !== moduleIdentity(was.call);
    const disabled = now !== undefined && mayLeaveNoInstance(was.multi, now.multi);
    if (now !== undefined && !disabled && !replaced) continue;
    const address = `module.${name}`;
    const qualified = dir === "." ? address : `${dir}/${address}`;
    if (isReplaceAllowed(address, allow) || isReplaceAllowed(qualified, allow)) continue;
    // a `moved {}` block this run added relocates the call: the same module under another name
    const relocated = after.moved.some((m) => {
      if (hadMoves.has(`${m.from}=>${m.to}`) || stripIndices(m.from) !== address) return false;
      const target = /^module\.([^.]+)$/.exec(stripIndices(m.to))?.[1];
      const landed = target === undefined ? undefined : after.modules.get(target);
      return landed !== undefined && moduleIdentity(landed.call) === moduleIdentity(was.call);
    });
    if (relocated && now === undefined) continue;
    if (!moduleMayHoldState(base, dir, was.call, 0)) continue;
    out.set(
      qualified,
      replaced
        ? `${qualified} (module call now points at another source)`
        : disabled
          ? `${qualified} (module call: count / for_each added or changed, not provably one or more)`
          : `${qualified} (module call removed)`,
    );
  }
  return out;
}

/** What a call points at, without the version a bump moves: the source with any git `?ref=`
 *  dropped, and the `//subdir`. A version or ref bump of one module is an update, not a swap. */
function moduleIdentity(call: ModuleBlock): string {
  return `${call.source.replace(/\?ref=[^&]*&?/, "?").replace(/\?$/, "")}`;
}

const MAX_MODULE_DEPTH = 5;

/**
 * May the module a call points at hold a stateful resource, judged from the BASE ref (the
 * call's files may be gone from the tree being pushed)? True unless every file of a local
 * module could be read and none holds one: a registry, git, computed or out-of-repository
 * source, a directory that lists no `.tf` file, a symlink or submodule anywhere in it, and
 * `.tf.json` files (not parsed here) all count as stateful.
 */
function moduleMayHoldState(base: string, dir: string, call: ModuleBlock, depth: number): boolean {
  if (call.kind !== "local" || depth >= MAX_MODULE_DEPTH) return true;
  // a Windows drive or a backslash is not a path git can resolve against the repository
  if (/^[A-Za-z]:|\\/.test(call.source)) return true;
  const target = posix.normalize(posix.join(dir === "." ? "" : dir, call.source));
  if (target === "." || target === ".." || target.startsWith("../") || posix.isAbsolute(target)) {
    return true;
  }
  const ls = (path: string) =>
    gitExec(["ls-tree", "-z", "--full-tree", base, "--", path], { log: false })
      .split("\0")
      .filter(Boolean)
      .map((entry) => /^(\d{6}) (\w+) [0-9a-f]+\t([\s\S]+)$/.exec(entry));
  // the directory itself: it must be a plain tree, not a symlink or a submodule
  const self = ls(target);
  if (self.length !== 1 || self[0]?.[1] !== "040000") return true;
  const listed: string[] = [];
  for (const entry of ls(`${target}/`)) {
    if (!entry) return true; // a line this cannot read
    const [, mode, , path] = entry;
    if (path === undefined || posix.dirname(path) !== target || isIgnoredByTerraform(path))
      continue;
    const isTf = path.endsWith(".tf") || path.endsWith(".tofu");
    const isJson = path.endsWith(".tf.json") || path.endsWith(".tofu.json");
    if (isJson) return true;
    if (!isTf) continue;
    if (mode !== "100644" && mode !== "100755") return true; // a symlink or submodule
    listed.push(path);
  }
  if (listed.length === 0) return true;
  for (const hcl of gitShowManyOrNull(base, listed).values()) {
    if (hcl === null) return true;
    if (parseResourcesWithArgs(hcl).some((r) => STATEFUL_RESOURCE_TYPES.has(r.type))) return true;
    for (const inner of parseModuleBlocks(hcl)) {
      if (moduleMayHoldState(base, target, inner, depth + 1)) return true;
    }
  }
  return false;
}

/**
 * Did this run give a block a `count` / `for_each` that may leave it with fewer instances than it
 * had, or none? A block that had none gains one only when it is PROVABLY one or more: a positive
 * integer `count` (quoted or not) or a `for_each` over a non-empty literal collection. One that
 * had one loses instances unless the new expression provably keeps every old key (a larger
 * literal `count`, a literal `for_each` holding all the old keys): `count = 3` to `1` or a key
 * swapped for another destroys instances as surely as a deleted block, and dropping the
 * repetition re-addresses them. An unchanged expression is the state the repo already applies.
 * Anything not literal (`1 - 1`, a conditional, a variable, a local) is read as possibly
 * smaller, because nothing here evaluates it.
 */
function mayLeaveNoInstance(before: Multiplicity | null, after: Multiplicity | null): boolean {
  if (before === null) return after !== null && !provablyAtLeastOne(after);
  if (after === null) return true;
  if (before.kind === after.kind && before.expression === after.expression) return false;
  return !keepsEveryInstance(before, after);
}

/** the instance keys a literal repetition makes, or null when it is not a literal */
function literalKeys(m: Multiplicity): string[] | null {
  if (m.kind === "count") {
    const n = /^"?(\d+)"?$/.exec(m.expression.trim())?.[1];
    return n === undefined ? null : enumerateInstanceKeys({ kind: "count", expression: n });
  }
  return enumerateInstanceKeys(m);
}

function keepsEveryInstance(before: Multiplicity, after: Multiplicity): boolean {
  if (before.kind !== after.kind) return false;
  const was = literalKeys(before);
  const now = literalKeys(after);
  if (was === null || now === null) return false;
  const kept = new Set(now);
  return was.every((k) => kept.has(k));
}

function provablyAtLeastOne(m: Multiplicity): boolean {
  if (m.kind === "count") {
    const literal = /^"?(\d+)"?$/.exec(m.expression.trim());
    return literal?.[1] !== undefined && Number(literal[1]) > 0;
  }
  return (enumerateInstanceKeys(m)?.length ?? 0) > 0;
}

/** Terraform's override files: `override.tf`, `*_override.tf` and the OpenTofu spellings. */
const OVERRIDE_FILE = /(?:^|[/_])override\.(?:tf|tofu)(?:\.json)?$/;

/** do the braces of a file pair up, outside strings, comments and heredocs? */
export function bracesBalance(hcl: string): boolean {
  const code = maskNonCode(hcl);
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    if (code[i] === '"') {
      i = stringEnd(code, i);
      continue;
    }
    if (code[i] === "{") depth++;
    else if (code[i] === "}" && --depth < 0) return false;
  }
  return depth === 0;
}

/**
 * `moved {}` blocks this run ADDED — the relocations it is proposing.
 *
 * Read from git at both refs rather than from the working tree, because the
 * question is what CHANGED: a repo that already carried `moved {}` blocks from
 * an earlier refactor would otherwise look like it were relocating on every
 * subsequent run. Keyed by `from → to`, so re-formatting an existing block is
 * not an addition and moving one between files is not two.
 *
 * Returns [] when the baseline can't be established, which cannot happen at the
 * push choke point: `enforceRemediationPaths` runs first and refuses outright.
 */
function addedMovedBlocks(ctx: GuardrailContext, changed: string[]): MovedBlock[] {
  const base = runStartSha(ctx);
  if (!base) return [];
  const at = (ref: string): MovedBlock[] =>
    [...gitShowManyOrNull(ref, changed).values()].flatMap((hcl) =>
      hcl === null ? [] : parseMovedBlocks(hcl),
    );
  const key = (m: MovedBlock) => `${m.from}=>${m.to}`;
  const before = new Set(at(base).map(key));
  const out: MovedBlock[] = [];
  for (const block of at("HEAD")) {
    if (!before.has(key(block))) out.push(block);
  }
  return out;
}

/** the key of an instance address: `aws_x.a[0]` is `0` (unquoted), `aws_x.a["k"]` is `k` (quoted) */
function instanceKey(address: string): { key: string; quoted: boolean } | null {
  const m = /\[(?:"([^"]*)"|(\d+))\]$/.exec(address);
  if (!m) return null;
  return m[1] !== undefined ? { key: m[1], quoted: true } : { key: m[2] ?? "", quoted: false };
}

function describeRekey(r: {
  dir: string;
  address: string;
  from: string;
  to: string;
  why?: string;
}): string {
  return `  - ${r.dir}: ${r.address} changed from \`${r.from}\` to \`${r.to}\`${r.why ? `\n      ${r.address}: ${r.why}` : ""}`;
}

/**
 * Block a push whose diff RENAMES a resource without saying so.
 *
 * The scope's state-safety promise — a refactor is a state MOVE, never a
 * destroy and recreate — was enforced only inside the two refactor modes, and
 * only through the equivalence proof. Every other guarded mode could change a
 * resource address and ship it: nothing at push time read Terraform at all
 * beyond `moved {}` blocks, version constraints and file paths. A renamed
 * address is a destroy and a create on the next apply, and the destroy gate
 * cannot see it either — that one needs a plan (cloud credentials) and acts
 * only on STATEFUL types, so a renamed security group or IAM role passes it
 * silently.
 *
 * WHAT COUNTS AS A SUSPECTED RENAME, and why the test is deliberately narrow: a
 * resource of some type disappears from a directory while another of the SAME
 * type appears in it, in the same run. Terraform's unit of configuration is the
 * directory, not the file, so moving a block between files in one directory is
 * correctly invisible here. A pure delete is not a rename (nothing replaced it —
 * that is the destroy gate's subject), and a pure add is not one either.
 * A type CHANGE is not a rename: `aws_launch_configuration` →
 * `aws_launch_template`, the S3 v4 split, and the dependency packs'
 * `resource_renamed` transforms all move to a different type, so none of them
 * pair — which is what keeps ModernizeDeprecated and UpdateDependencies clean.
 *
 * TWO WAYS PAST IT, both explicit. Write the `moved {}` block (the change was a
 * relocation — say so and it is a state move), or name the address in
 * `allow_replace` (the replacement is genuinely intended, the same input and
 * the same reasoning as the destroy gate). Neither is a flag that turns the
 * gate off; both are statements about the change.
 *
 * DERIVED FROM GIT, like the major-bump guard: it re-reads both trees rather
 * than trusting a tool the agent chose to run, so skipping a tool cannot
 * sidestep it. The push path has already refused a dirty working tree, so HEAD
 * is the after-tree. The diff it reads is `--no-renames`, without which a run
 * that renamed the FILE as well as the resource inside it reported only the new
 * path — the old file was never read, so the disappearance was invisible and the
 * rename shipped ungated.
 *
 * KNOWN, DELIBERATE GAPS. A relocation ACROSS directories forms no same-dir
 * pair and is not caught here (in the refactor modes the equivalence proof
 * covers it; elsewhere it is out of reach of a header-level read). A resource
 * that keeps its name but swaps `count` for `for_each` (or back) is read from
 * its own block, since it re-keys every instance (`[0]` becomes `["0"]`): it
 * needs a `moved {}` block from the old instance address, or `allow_replace`,
 * like a rename. Other key changes (a new `count`, a different `for_each`
 * expression) are not modelled. And the unguarded modes (Build, Task) stay
 * unguarded: they are operator-driven work, not a proposed refactor.
 */
export function assertNoUncoveredRename(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  const base = runStartSha(ctx);
  if (!base) return;

  const changed = changedFilesSinceRunStart(ctx).filter(isTerraformSource);
  if (changed.length === 0) return;
  // whole directories, not only the changed files: an unchanged `.tofu` or override file
  // decides what a changed one declares
  const dirs = [...new Set(changed.map((f) => posix.dirname(f)))];
  const before = readTerraformDirs(base, dirs, new Set(changed));
  const after = readTerraformDirs("HEAD", dirs, new Set(changed));
  const readDir = committedDirs();
  const modules = registryModulesOf(ctx);
  const allow = resolveAllowReplace(ctx);
  // what this gate cannot read (broken JSON, a symlink) hides the addresses it declares
  const unchecked = [...new Set([...before.unreadable, ...after.unreadable])]
    .filter((path) => !isReplaceAllowed(path, allow))
    .sort();
  if (unchecked.length > 0) {
    throw new Error(
      `push blocked (state-safety guardrail): ${unchecked.join(", ")} could not be read as ` +
        "Terraform configuration (broken JSON, or a symlink), so a renamed resource in it cannot be seen. Fix the file, revert it, or name it in allow_replace.",
    );
  }

  // by address, so that a loss both binaries see is reported once
  const suspected = new Map<string, { dir: string; from: string; to: string[] }>();
  // the same address, a different kind of key: `count` to `for_each` (or back) turns every
  // `aws_x.a[0]` into `aws_x.a["0"]` or some other key, which Terraform applies as a destroy and a
  // create. EVERY old instance needs its own `moved {}` block, to a key the new set has: a new set
  // that does not repeat an old key is no evidence the instance was meant to go. Keys that cannot be
  // listed from the source cannot be checked, so only `allow_replace` answers for them.
  const rekeyed = new Map<
    string,
    { dir: string; address: string; from: string; to: string; why?: string }
  >();
  // each binary on its own, as for removals: a `moved {}` block covers a loss only where loaded
  for (const binary of BINARIES) {
    for (const [dir, beforeFiles] of before.dirs) {
      const beforeView = filesLoadedBy(beforeFiles, binary);
      if (neverLoads(binary, beforeView)) continue;
      const was = declarationsOf(beforeView);
      const now = declarationsOf(filesLoadedBy(after.dirs.get(dir) ?? [], binary));
      // only blocks this RUN added declare this run's relocations, and only ones whose
      // target resolves in the pushed tree
      const moves = coveringMoves(was.moved, now.moved, dir, readDir, binary, modules);
      const typeOf = (address: string) => address.slice(0, address.indexOf("."));
      const added = [...now.resources.keys()].filter((a) => !was.resources.has(a)).sort();
      for (const [address, multi] of [...was.resources].sort(([a], [b]) => a.localeCompare(b))) {
        const qualified = dir === "." ? address : `${dir}/${address}`;
        const excused = isReplaceAllowed(address, allow) || isReplaceAllowed(qualified, allow);
        if (excused) continue;
        if (!now.resources.has(address)) {
          const to = added.filter((a) => typeOf(a) === typeOf(address));
          // instance suffixes stripped: a `for_each` migration writes one block per key
          if (to.length === 0 || moves.some((m) => covers(m, address, multi))) continue;
          const seen = suspected.get(qualified)?.to ?? [];
          suspected.set(qualified, { dir, from: address, to: [...new Set([...seen, ...to])] });
          continue;
        }
        const next = now.resources.get(address);
        if (!multi || !next || next.kind === multi.kind) continue;
        const entry = { dir, address, from: multi.kind, to: next.kind };
        const oldKeys = literalKeys(multi);
        const newKeys = literalKeys(next);
        if (oldKeys === null || newKeys === null) {
          rekeyed.set(qualified, {
            ...entry,
            why: "the instance keys cannot be listed from the source",
          });
          continue;
        }
        const own = moves
          .filter((m) => m.fromAddress === address && stripIndices(m.to) === address)
          .map((m) => ({ from: instanceKey(m.from), to: instanceKey(m.to) }));
        const newSet = new Set(newKeys);
        const missing = oldKeys.filter(
          (k) =>
            !own.some(
              (m) =>
                m.from?.key === k &&
                m.from.quoted === (multi.kind === "for_each") &&
                m.to !== null &&
                m.to.quoted === (next.kind === "for_each") &&
                newSet.has(m.to.key),
            ),
        );
        if (missing.length > 0) {
          const shown = missing.map((k) => (multi.kind === "for_each" ? `["${k}"]` : `[${k}]`));
          rekeyed.set(qualified, {
            ...entry,
            why: `no \`moved {}\` block for instance ${shown.join(", ")}`,
          });
        }
      }
    }
  }

  if (suspected.size === 0 && rekeyed.size === 0) {
    log.info("» rename guardrail ok (no uncovered resource rename in the diff)");
    return;
  }
  const swapped = [...rekeyed.values()].map(describeRekey);
  if (suspected.size === 0) {
    throw new Error(
      `push blocked (state-safety guardrail): this change swaps the repetition of ${rekeyed.size} ` +
        "resource(s) between `count` and `for_each`, which gives every instance a new address " +
        '(`[0]` becomes `["0"]`) — Terraform applies that as a DESTROY and a CREATE of each. Declare ' +
        "each old instance with a `moved {}` block from its old instance address to a new one so " +
        "state carries over, or, ONLY if the replacement is genuinely intended, name the address in " +
        "the `allow_replace` input:\n" +
        swapped.join("\n"),
    );
  }
  throw new Error(
    `push blocked (state-safety guardrail): this change REMOVES ${suspected.size} resource ` +
      "address(es) while adding another of the same type in the same directory — a rename, which " +
      "Terraform applies as a DESTROY and a CREATE, not a move. Either declare the relocation with " +
      "a `moved {}` block (write it directly, or with terraform_generate_moved where this run " +
      "offers it) so state carries over, or, ONLY if the " +
      "replacement is genuinely intended, name the address in the `allow_replace` input:\n" +
      [...suspected.values()]
        .map((s) => `  - ${s.dir}: ${s.from} disappeared; ${s.to.join(", ")} appeared`)
        .concat(swapped)
        .join("\n"),
  );
}

/** true when `dir`, or a directory above it, is a link or a submodule at `ref` */
function isLinkedAway(ref: string, dir: string): boolean {
  const parts = dir.split("/");
  return parts.some((_, i) => {
    const path = `:(literal)${parts.slice(0, i + 1).join("/")}`;
    const entry = gitExec(["ls-tree", "--full-tree", ref, "--", path], { log: false });
    return /^1[26]0000 /.test(entry);
  });
}

/**
 * Record, for the pull request's `needs-human` label, every resource whose `prevent_destroy`
 * guard this run took away: removed, set to `false`, made conditional or changed to another
 * expression, switched off by an override file, or the whole resource deleted or moved without the
 * guard following it. Nothing here refuses the push: a guard can be removed on purpose, but a
 * reviewer has to look before a destroy becomes possible, and no plan or scan sees it (the plan of
 * a tree without the guard is clean). Derived from git at both refs, over every Terraform file of
 * each changed directory (an override file changes a resource it never declares), like the other
 * state gates, and sticky for the run. A file that cannot be read is recorded too: its guards
 * cannot be checked.
 *
 * A change to `ignore_changes` on a resource that was already there is recorded the same way: an
 * attribute removed from it can be overwritten by the next apply, and one added hides drift. New
 * and deleted resources are not recorded.
 *
 * So is a recovery setting that got weaker (a shorter retention, a backup turned off), wherever the
 * resource is now: at its address, where a `moved {}` block took it, or in the module now called.
 */
export function noteWeakenedLifecycleGuards(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  const base = runStartSha(ctx);
  if (!base) return;
  const changedFiles = changedFilesSinceRunStart(ctx).filter(isTerraformSource);
  if (changedFiles.length === 0) return;
  const dirs = [...new Set(changedFiles.map((f) => posix.dirname(f)))].sort();
  const changed = new Set(changedFiles);

  const before = readTerraformDirs(base, dirs, changed);
  const after = readTerraformDirs("HEAD", dirs, changed);
  const readDir = committedDirs();
  const modules = registryModulesOf(ctx);

  const weakened: string[] = [];
  const cannotRead = (path: string) =>
    weakened.push(`${path} could not be read, so its lifecycle guards cannot be checked`);
  for (const path of new Set([...before.unreadable, ...after.unreadable])) cannotRead(path);
  const recovery: string[] = [];
  const noteRecovery = (
    where: string,
    leaf: string,
    was: RecoverySettings,
    now: RecoverySettings | undefined,
  ) => {
    if (now) recovery.push(...recoveryWeakened(leaf, was, now).map((said) => `${where} ${said}`));
    else if (hasRecovery(was)) recovery.push(`${where} is now where its settings cannot be read`);
  };
  const recoveryAt = (target: MovedTarget | null) =>
    target ? recoveryOfDir(target.files).get(target.leaf) : undefined;
  const ignored: string[] = [];
  const noteIgnore = (where: string, was: IgnoreInfo, now: IgnoreInfo) => {
    const said = ignoreChange(was, now);
    if (said) ignored.push(`${where} ${said}`);
  };
  // a `moved {}` target that cannot be found reads as having no list
  const ignoreAt = (target: MovedTarget | null) =>
    (target ? ignoresOfDir(target.files).get(target.leaf) : undefined) ?? NO_IGNORE;
  const guardAt = (target: MovedTarget | null) =>
    target ? guardsOfDir(target.files).get(target.leaf) : undefined;
  const targetOf = (dir: string, m: MovedBlock, binary: Binary) => {
    const target = resolveMovedTarget(readDir, dir, m.to, binary, modules);
    return typeof target === "string" ? null : target;
  };
  const unchecked: string[] = [];
  const noteUnchecked = (where: string, was: IgnoreInfo) => {
    if (was.all || was.attrs.length > 0 || was.expr !== "") unchecked.push(where);
  };
  // a called module's files did not have to change to matter: one that cannot be read is reported
  const reader = (ref: string, binary: Binary) => (dir: string) => {
    const read = readTerraformDirs(ref, [dir], new Set(), { strict: true });
    for (const path of read.unreadable) cannotRead(path);
    return filesLoadedBy(read.dirs.get(dir) ?? [], binary);
  };
  // each binary on its own: a `.tofu` file hides its `.tf` twin from OpenTofu only
  for (const binary of BINARIES) {
    for (const [dir, beforeFiles] of before.dirs) {
      const beforeView = filesLoadedBy(beforeFiles, binary);
      const afterView = filesLoadedBy(after.dirs.get(dir) ?? [], binary);
      const wasGuards = guardsOfDir(beforeView);
      const nowGuards = guardsOfDir(afterView);
      const movedBefore = beforeView.flatMap((f) => parseMovedBlocks(f.hcl));
      const movedAfter = afterView.flatMap((f) => parseMovedBlocks(f.hcl));
      const moves = coveringMoves(movedBefore, movedAfter, dir, readDir, binary, modules);
      const nowRecovery = recoveryOfDir(afterView);
      for (const [address, was] of recoveryOfDir(beforeView)) {
        const now = nowRecovery.get(address);
        if (now) {
          noteRecovery(`${dir}: ${address}`, address, was, now);
          continue;
        }
        for (const m of moves.filter((m) => m.fromAddress === address)) {
          noteRecovery(`${dir}: ${address}`, address, was, recoveryAt(m.target));
        }
      }
      const nowIgnores = ignoresOfDir(afterView);
      for (const [address, was] of ignoresOfDir(beforeView)) {
        const now = nowIgnores.get(address);
        if (now) {
          noteIgnore(`${dir}: ${address}`, was, now);
          continue;
        }
        if (afterView.length === 0 && isLinkedAway("HEAD", dir)) {
          noteUnchecked(`${dir}: ${address}`, was);
        }
        for (const m of moves.filter((m) => m.fromAddress === address)) {
          noteIgnore(`${dir}: ${address}`, was, ignoreAt(m.target));
        }
      }
      for (const [address, was] of wasGuards) {
        if (was.state === "none" || was.state === "off") continue;
        const now = nowGuards.get(address);
        if (now !== undefined) {
          if (guardWeakened(was, now)) {
            weakened.push(
              now.state === "dynamic" && was.state === "dynamic"
                ? `${dir}: ${address} prevent_destroy changed to a different expression`
                : `${dir}: ${address} no longer has prevent_destroy = true`,
            );
          }
          continue;
        }
        // gone from this directory: a `moved {}` block this run added must carry the guard with it
        const targets = moves.filter((m) => m.fromAddress === address);
        if (targets.length === 0) {
          weakened.push(`${dir}: ${address} was deleted`);
          continue;
        }
        for (const m of targets) {
          const guard = guardAt(m.target);
          if (!guard || guardWeakened(was, guard)) {
            weakened.push(
              `${dir}: ${address} was moved to ${stripIndices(m.to)} without its prevent_destroy guard`,
            );
          }
        }
      }

      // a module call that is gone, or points elsewhere, takes the guards inside it along: the
      // module's own files need not change for its resources to be destroyed
      const had = new Set(movedBefore.map((m) => `${m.from}=>${m.to}`));
      const added = movedAfter.filter((m) => !had.has(`${m.from}=>${m.to}`));
      const nowCalls = localModuleCalls(afterView, dir);
      const nowNames = moduleNames(afterView);
      for (const [name, source] of localModuleCalls(beforeView, dir)) {
        const renamed = added.find((m) => stripIndices(m.from) === `module.${name}`);
        // a `moved {}` block can put the call inside other modules, each to be followed in turn
        const path = /^module\.[^.]+(?:\.module\.[^.]+)*$/.test(stripIndices(renamed?.to ?? ""))
          ? stripIndices(renamed?.to ?? "")
              .split(".")
              .filter((_, i) => i % 2 === 1)
          : [name];
        const [outer = name, ...inside] = path;
        const landed = inside.reduce(
          (at, hop) => at && localModuleCalls(reader("HEAD", binary)(at), at).get(hop),
          nowCalls.get(outer),
        );
        // the same source still has to be there to be read
        if (landed === source && reader("HEAD", binary)(landed).length > 0) continue;
        const keptIgnores = landed ? ignoresOfModule(reader("HEAD", binary), landed) : undefined;
        // what of the call cannot be read now: nothing when the call is gone, and not merely moved
        const unread =
          !renamed && !nowNames.has(outer)
            ? []
            : landed
              ? unreadModules(reader("HEAD", binary), landed)
              : [""];
        for (const [inner, was] of ignoresOfModule(reader(base, binary), source)) {
          const address = `module.${name}.${inner}`;
          const now = keptIgnores?.get(inner);
          if (now) {
            noteIgnore(`${dir}: ${address}`, was, now);
            continue;
          }
          const movedOut = added.filter((m) => stripIndices(m.from) === address);
          if (movedOut.length === 0 && unread.some((prefix) => inner.startsWith(prefix))) {
            noteUnchecked(`${dir}: ${address}`, was);
          }
          for (const m of movedOut) {
            noteIgnore(`${dir}: ${address}`, was, ignoreAt(targetOf(dir, m, binary)));
          }
        }
        const keptRecovery = landed ? recoveryOfModule(reader("HEAD", binary), landed) : undefined;
        for (const [inner, was] of recoveryOfModule(reader(base, binary), source)) {
          const address = `module.${name}.${inner}`;
          const leaf = inner.split(".").slice(-2).join(".");
          const now = keptRecovery?.get(inner);
          const movedOut = added.filter((m) => stripIndices(m.from) === address);
          if (now || (movedOut.length === 0 && unread.some((prefix) => inner.startsWith(prefix)))) {
            noteRecovery(`${dir}: ${address}`, leaf, was, now);
          }
          if (now) continue;
          for (const m of movedOut) {
            noteRecovery(`${dir}: ${address}`, leaf, was, recoveryAt(targetOf(dir, m, binary)));
          }
        }
        const kept = landed ? guardsOfModule(reader("HEAD", binary), landed) : undefined;
        for (const [inner, was] of guardsOfModule(reader(base, binary), source)) {
          if (was.state === "none" || was.state === "off") continue;
          const now = kept?.get(inner);
          if (now && !guardWeakened(was, now)) continue;
          const address = `module.${name}.${inner}`;
          // moved out of the module by a `moved {}` block that lands on a resource with the guard
          const carried = added.some((m) => {
            if (stripIndices(m.from) !== address) return false;
            const guard = guardAt(targetOf(dir, m, binary));
            return guard !== undefined && !guardWeakened(was, guard);
          });
          if (!carried) {
            weakened.push(`${dir}: ${address} lost prevent_destroy with its module call`);
          }
        }
      }
    }
  }
  const reasons = [
    ...[...new Set(weakened)].map((w) => `a lifecycle guard was removed (${w})`),
    ...[...new Set(recovery)].map((w) => `a recovery setting changed (${w})`),
    ...[...new Set(ignored)].map((w) => `lifecycle ignore_changes changed (${w})`),
    ...[...new Set(unchecked)].map((w) => `lifecycle ignore_changes cannot be checked (${w})`),
  ];
  if (reasons.length === 0) return;
  const session = scanSessionOf(ctx.toolState);
  session.escalation = {
    ...session.escalation,
    guards: [...new Set([...(session.escalation?.guards ?? []), ...reasons])],
  };
  log.warning(`» the pull request will need a human (needs-human):\n${reasons.join("\n")}`);
}

/**
 * Refuse a **Refactor**-mode push that carries no proof AT ALL.
 *
 * {@link assertRefactorEquivalence} judges a recorded verdict, so it is silent on
 * the one case it cannot see: the check never ran. Skipping step 8 of the
 * checklist therefore left the push ungated — the mode's whole claim rested on
 * the model following its prompt, which is exactly the prompt-only weakness the
 * major-version guard was moved into code to remove.
 *
 * Four things satisfy this gate, because the mode ships that many proof shapes:
 *
 *   - a recorded `terraform_equivalence_check` verdict (b.1/b.2/b.3) — whatever
 *     it says; `assertRefactorEquivalence` then judges it;
 *   - `refactorProposedUnproven` (b.4, adopting a third-party module), the
 *     marker `terraform_emit_evidence` sets for a change that asserts NOTHING
 *     about runtime. b.4 must never run the equivalence check — equivalence is
 *     false there by construction — so the honest marker is its proof of
 *     honesty, and requiring it before the push is what stops a b.4 change
 *     reaching a reviewer with neither a proof nor a disclaimer;
 *   - `refactorReviewedPlan` (b.4's opt-in variant): where a plan bundle
 *     was supplied, the reviewed plan delta replaces the proposed-unproven
 *     marker — recorded via `terraform_emit_evidence` `reviewed_plan: true`,
 *     which refuses the claim unless a plan actually ran;
 *   - a recorded plan that was PURELY `moved` operations (`lastPlanPureMove`) —
 *     the strong corroboration of a b.1–b.3 relocation.
 *
 * What no longer satisfies it — the hole this list closes (2026-08-28) — is a
 * bare `lastPlanTotals`. Every `terraform_plan` records totals whatever they
 * say, so "any plan at all" let a Refactor run skip the equivalence check, plan
 * a destroy/recreate of non-stateful resources (which the destroy gate ignores
 * by design), and push a relocation with zero `moved {}` blocks. A plan may
 * stand in for the proof only when it is a pure move; anything else needs one
 * of the three explicit proofs above.
 *
 * BOTH plan-derived discharges are additionally bound to the tree being pushed
 * ({@link planDescribesPushedTree}). A plan is evidence about the tree it read,
 * and the agent keeps editing afterwards; without that binding, one clean
 * pure-move plan early in a run licensed every later edit — including the
 * cross-directory relocation the rename gate deliberately cannot pair. The two
 * explicit proofs need no such binding: the equivalence verdict is judged
 * against the trees it compared, and `proposed_unproven` asserts nothing about
 * runtime that a later edit could falsify.
 *
 * **RemediateAndRefactor is covered too, but on a narrower trigger.** A run of
 * that verb may legitimately do only the remediation half, which records neither
 * signal, so demanding a proof from every such run would refuse correct ones.
 * What the SESSION cannot distinguish, the DIFF can: a relocation is exactly a
 * `moved {}` block that was not there at run start. So for the combined verb the
 * gate fires only when the run ADDED one — which is the case that destroys
 * infrastructure when it is wrong, and is never something a remediation does.
 *
 * That trigger is deliberately partial, and the gap is stated rather than
 * papered over: an in-place idiomatic normalisation relocates nothing and so
 * adds no `moved {}`, meaning the combined verb can still ship one of those
 * unproven. It carries no destroy risk — no address changes — which is why the
 * narrower gate is worth having rather than holding out for a whole-design
 * answer. Refactor mode itself is covered on the broad trigger regardless.
 *
 * No-op when the run changed no Terraform-dialect file (a docs-only or empty
 * run has nothing to prove). A missing run-start baseline is not handled here:
 * `enforceRemediationPaths` runs first at the same choke point and already
 * refuses the push outright when the baseline can't be established.
 */
/**
 * Does the last plan still describe the tree about to be pushed?
 *
 * Both plan-derived discharges of the refactor proof gate are claims about a
 * SPECIFIC tree: "this plan was purely moves", "a human reviewed this plan".
 * Neither survives the agent editing afterwards, and it edits freely between
 * tools — so a run could plan a clean pure move, then relocate a resource across
 * directories (which the rename gate deliberately does not pair) with no
 * `moved {}` block, and push it on the earlier plan's authority.
 *
 * The comparison is the same fingerprint `terraform_equivalence_check` uses to
 * discard stale plan pairings, computed the same way over the same file set. The
 * push path has already refused a dirty working tree, so the tree on disk is the
 * tree being pushed.
 *
 * FAILS CLOSED. No recorded fingerprint (a plan from before this was tracked),
 * or a tree that cannot be read, means the discharge is not honoured and the
 * gate asks for a proof — refusing a push that could have been allowed costs a
 * tool call, and allowing one that should not have been costs infrastructure.
 */
/**
 * Whether the pull request this run is about to open has no plan behind it: a guarded mode
 * whose last `terraform_plan` does not describe the tree being shipped (no plan ran, or the
 * Action run only read a bundle of an earlier tree, or the agent edited after it). Such a pull
 * request opens as a draft; a verdict job judges the plan and takes it out of draft.
 * Fails closed like {@link planDescribesPushedTree}.
 */
export function planDeferred(ctx: Parameters<typeof isGuardedMode>[0]): boolean {
  return isGuardedMode(ctx) && !planDescribesPushedTree(scanSessionOf(ctx.toolState));
}

/**
 * Whether the recorded REVIEWED-plan claim stands for the tree being pushed. The marker is
 * `terraform_emit_evidence reviewed_plan: true`; on its own it was sticky for the whole run, so a
 * plan reviewed once discharged every later tree. It is bound to the fingerprint of the plan it
 * reviewed (stored when it is emitted, cleared when `terraform_plan` records a new plan) and must still
 * be the last plan, and that plan must describe the tree on disk.
 */
function reviewedPlanHolds(session: ReturnType<typeof scanSessionOf>): boolean {
  const reviewed = session.refactorReviewedPlanFingerprint;
  return (
    session.refactorReviewedPlan === true &&
    reviewed !== undefined &&
    reviewed === session.lastPlanFingerprint &&
    planDescribesPushedTree(session)
  );
}

function planDescribesPushedTree(session: ReturnType<typeof scanSessionOf>): boolean {
  const recorded = session.lastPlanFingerprint;
  if (!recorded) return false;
  try {
    return planTreeFingerprint(process.cwd()) === recorded;
  } catch {
    return false;
  }
}

/**
 * Refuse to ship a fix whose ✗→✓ re-scan has not passed on the tree being shipped.
 *
 * Remediate's whole claim is "proven fixed": the scanners, not the agent, say the
 * concerns are gone and nothing new appeared. That proof is `terraform_verify_remediation`,
 * a tool the agent calls — so without this gate it was a prompt instruction, and an
 * agent (or one steered by text in the repo) could push and open the PR without ever
 * running it, with a model-written "Validation" section standing in for the proof.
 *
 * Applies to the modes that FIX findings (Remediate, RefreshRemediation and the
 * combined RemediateAndRefactor) and runs at `push_branch` and `create_pull_request`.
 * The recorded result must (a) describe the tree on disk — any edit, or lock file
 * change, after the re-scan makes it stale — (b) cover EVERY concern of the remediation
 * group (or batch) whose recorded branch EXACTLY equals the branch the push writes to (or the
 * PR is opened from), as the run's scans recorded it, so a re-scan of some other or made-up id
 * cannot pass — and every concern of the run's groups that sits in a file the branch changed,
 * so one group's re-scan cannot vouch for another group's file riding in the same diff, and (c) leave nothing `remaining` or
 * `unverifiable` and introduce no regression. Ingested cloud findings only a plan can
 * prove (`unproven`) do not block: the PR is told to say so.
 *
 * Triggered by ANY file changed since the run started, not only Terraform sources: a
 * fix that changes something the fingerprint does not read is still a fix. No-op when
 * nothing changed, and — for the combined verb only — when terraform_scan RAN over the
 * full workspace and no scan of the run ever reported a concern (a clean scan is a pure refactor, which the equivalence
 * gate covers instead). A combined run that never scanned is not exempt: it fails closed.
 */
const VERIFIED_FIX_MODES: ReadonlySet<string> = new Set([
  REMEDIATE_MODE,
  REFRESH_REMEDIATION_MODE,
  REMEDIATE_AND_REFACTOR_MODE,
]);

/**
 * A combined run with nothing to fix. Fail closed: only terraform_scan itself, run over the full
 * workspace, finding nothing makes it one. A baseline alone (`hasBaseline`) is not enough: a
 * diff-scoped or agent-supplied findings source sets one without having looked at the whole tree.
 */
function isPureRefactorRun(session: ReturnType<typeof scanSessionOf>): boolean {
  return session.fullScanRan === true && !session.scanReportedConcerns;
}

/** a repo-relative POSIX path, so a scanner's `location.file` and git's changed-file list compare */
function relativeFile(file: string, cwd: string): string {
  let f = file.replace(/\\/g, "/");
  const root = `${cwd.replace(/\\/g, "/").replace(/\/+$/, "")}/`;
  if (f.startsWith(root)) f = f.slice(root.length);
  return posix.normalize(f).replace(/^\.\//, "");
}

/**
 * The branch names a remediation group may ship from: the `branch` its scan recorded, and —
 * for the combined verb only, whose prompt names `remediate-refactor/<group-id>` — that branch
 * under the combined namespace. Exact strings built from the recorded group, never parsed out
 * of the branch being pushed.
 */
function groupBranches(g: { id: string; branch: string }, combined: boolean): string[] {
  if (!combined) return [g.branch];
  const own = "remediate/";
  return [
    g.branch,
    `remediate-refactor/${g.id}`,
    ...(g.branch.startsWith(own) ? [`remediate-refactor/${g.branch.slice(own.length)}`] : []),
  ];
}

/** The remediation group (or batch) a scan of this run recorded for `branch`, if any. */
export function remediationGroupFor(
  session: ReturnType<typeof scanSessionOf>,
  branch: string,
  combined: boolean,
): { id: string; branch: string; concern_ids: string[] } | undefined {
  return session.remediationGroups?.find((g) => groupBranches(g, combined).includes(branch));
}

/** The concerns in changed files that stopped firing without being the group's, or sitting on the
 *  resource of one of the group's (another scanner's report of the same defect, or what its fix
 *  clears with it). A concern with no known resource counts only outside the group's files. */
function fixedBeyondGroup(
  session: ReturnType<typeof scanSessionOf>,
  groupIds: readonly string[],
  changed: ReadonlySet<string>,
  cwd: string,
): string[] {
  const firing = new Set(session.remediationVerification?.firing_ids);
  const own = new Set(groupIds);
  const files = new Set<string>();
  const sites = new Set<string>();
  for (const id of groupIds) {
    const c = session.concernsById?.get(id);
    if (!c) continue;
    const file = relativeFile(c.location.file, cwd);
    files.add(file);
    const site = session.siteById?.get(id);
    if (site) sites.add(`${file} ${site}`);
  }
  return [...(session.concernsById?.values() ?? [])]
    .filter((c) => {
      const file = relativeFile(c.location.file, cwd);
      if (own.has(c.id) || firing.has(c.id) || !changed.has(file)) return false;
      const site = session.siteById?.get(c.id);
      return site ? !sites.has(`${file} ${site}`) : !files.has(file);
    })
    .map((c) => c.id);
}

/** why the recorded re-scan does not license shipping the tree at `cwd`, or null when it does.
 *  `branch` is the branch the push writes to (or the PR is opened from) and `changed` the files
 *  changed since the run started. */
function remediationRefusal(
  session: ReturnType<typeof scanSessionOf>,
  cwd: string,
  branch: string,
  changed: readonly string[],
  combined: boolean,
  dispatched: boolean,
): { why: string; logReason: string } | null {
  const v = session.remediationVerification;
  if (!v)
    return {
      why: "this run changed files but never ran terraform_verify_remediation.",
      logReason: "the fix was never re-scanned",
    };
  let current: string | undefined;
  try {
    current = proofTreeFingerprint(cwd);
  } catch {
    current = undefined;
  }
  if (
    !v.tree_fingerprint ||
    isUnfingerprintable(v.tree_fingerprint) ||
    current === undefined ||
    isUnfingerprintable(current) ||
    v.tree_fingerprint !== current
  )
    return {
      why: "the tree (or a lock file) changed since terraform_verify_remediation last ran, so that re-scan does not describe what would ship.",
      logReason: "the files changed after the last re-scan",
    };
  // the ids this branch must clear: its group (or batch), as the run's scans recorded it
  const group = remediationGroupFor(session, branch, combined);
  if (!group)
    return {
      why: `'${branch}' is not the branch of any remediation group a scan of this run reported (use the group's \`branch\`), so no re-scan can be tied to it.`,
      logReason: "the branch is not one a scan of this run named",
    };
  const covered = new Set(v.known_ids);
  const uncovered = group.concern_ids.filter((id) => !covered.has(id));
  if (uncovered.length > 0)
    return {
      why: `the last terraform_verify_remediation did not cover ${uncovered.length} of the ${group.concern_ids.length} concern(s) of this group (${uncovered.slice(0, 5).join(", ")}): pass the group's concern_ids.`,
      logReason: `the re-scan did not cover ${uncovered.length} of the group's ${group.concern_ids.length} finding(s)`,
    };
  // and every concern the run saw in a file this branch changed: a re-scan of one group's ids says
  // nothing about the fix to another group's file the same branch carries
  // (only concerns some group of the run's scans carries: a below-threshold or suppressed one is no fix to ship).
  // One the re-scan saw STILL firing was not fixed by this change, so its file riding along carries no
  // unverified fix of it: adding a variable to a variables.tf that holds an unrelated finding, or fixing
  // one rule across files that each hold others, is the ordinary shape of a fix, not a second one.
  const firing = new Set(v.firing_ids);
  const changedSet = new Set(changed.map((f) => relativeFile(f, cwd)));
  const reportable = new Set((session.remediationGroups ?? []).flatMap((g) => g.concern_ids));
  const inChanged = [...(session.concernsById?.values() ?? [])].filter(
    (c) =>
      reportable.has(c.id) &&
      !covered.has(c.id) &&
      !firing.has(c.id) &&
      changedSet.has(relativeFile(c.location.file, cwd)),
  );
  if (inChanged.length > 0)
    return {
      why: `the branch changes file(s) holding ${inChanged.length} concern(s) the last terraform_verify_remediation did not cover (${inChanged
        .slice(0, 5)
        .map((c) => c.id)
        .join(", ")}): verify them too, or leave those files out of this change.`,
      logReason: `the changed files hold ${inChanged.length} finding(s) the re-scan did not cover`,
    };
  // a run dispatched for named concerns ships those alone, one PR each, and the PR's marker names
  // them alone: verifying a fix nobody asked for does not let it ride along
  const extra = dispatched ? fixedBeyondGroup(session, group.concern_ids, changedSet, cwd) : [];
  if (extra.length > 0)
    return {
      why: `this run was asked for named concerns only, and the change to this branch also clears ${extra.length} concern(s) it did not ask for (${extra.slice(0, 5).join(", ")}): keep this branch to the group's concerns and their resources.`,
      logReason: `the change also clears ${extra.length} finding(s) this run was not asked for`,
    };
  const open = [...v.remaining, ...v.unverifiable];
  if (open.length > 0)
    return {
      why: `the re-scan did not clear ${open.length} concern(s): ${open.slice(0, 5).join(", ")} (still present, or a scanner that reads them did not run).`,
      logReason: `the re-scan did not clear ${open.length} finding(s)`,
    };
  if (v.regressions.length > 0)
    return {
      why: `the fix introduced ${v.regressions.length} new concern(s) (${v.regressions.slice(0, 5).join(", ")}) that the pre-fix scan did not have — rework it.`,
      logReason: `the fix introduced ${v.regressions.length} new finding(s)`,
    };
  if (v.suppressions_unchecked)
    return {
      why: "whether the change hides a new finding behind a skip comment or scanner config could not be checked: see the scanner error, then run terraform_verify_remediation again.",
      logReason: "new skip comments or scanner settings could not be checked",
    };
  return null;
}

/**
 * @param pushBranch the branch the push writes to (`push_branch`: the resolved push destination)
 *   or the PR's head (`create_pull_request`), as a thunk so a run in a mode that needs no
 *   re-scan resolves nothing. Defaults to the checked-out branch.
 */
export function assertRemediationVerified(ctx: GuardrailContext, pushBranch?: () => string): void {
  const mode = runMode(ctx);
  if (!mode || !VERIFIED_FIX_MODES.has(mode)) return;
  const session = scanSessionOf(ctx.toolState);
  // fail closed: only terraform_scan itself, run over the full workspace, finding nothing makes a
  // combined run a pure refactor. A baseline alone (`hasBaseline`) is not enough: a diff-scoped or
  // agent-supplied findings source sets one without having looked at the whole tree.
  if (mode === REMEDIATE_AND_REFACTOR_MODE && isPureRefactorRun(session)) return;
  const changed = changedFilesSinceRunStart(ctx);
  if (changed.length === 0) return;
  const branch = (
    pushBranch?.() ?? gitExec(["rev-parse", "--abbrev-ref", "HEAD"], { log: false })
  ).trim();
  const refusal = remediationRefusal(
    session,
    ctx.payload.cwd ?? process.cwd(),
    branch,
    changed,
    mode === REMEDIATE_AND_REFACTOR_MODE,
    Boolean(ctx.payload.concernIds?.length),
  );
  if (refusal !== null)
    throw new RefusalError(
      `push/PR blocked (remediation verification guardrail): ${refusal.why} A fix ships only after ` +
        "terraform_verify_remediation (the ✗→✓ re-scan) comes back clean on the exact tree being " +
        "shipped: commit the fix, call it with the group's concern_ids, and only then push and open the PR. " +
        `Changed:\n${changed.map((f) => `  - ${f}`).join("\n")}`,
      `blocked by the remediation verification guardrail: ${refusal.logReason}`,
    );
  log.info("» remediation verification guardrail ok (✗→✓ re-scan clean on the shipped tree)");
}

/**
 * Refuse to ship a change of the modes that have no ✗→✓ re-scan unless its own checks ran.
 *
 * UpdateDependencies, ModernizeDeprecated and CostOptimization change Terraform without fixing a
 * scanned finding, so `assertRemediationVerified` does not apply to them, and their prompts told the
 * agent "never push a change whose validate didn't pass" and (UpdateDependencies) "the push
 * hard-fails an unproven one" — with nothing in code behind either. The agent could skip
 * `terraform_validate` and the proof and push anyway; only the customer's own plan-verdict job (when
 * they run one) stood behind the draft. Two conditions, checked at `push_branch` and
 * `create_pull_request` when the run changed a Terraform or lock file:
 *
 *  1. the last `terraform_validate` PASSED on the exact tree being shipped (an edit, or a lock file
 *     refresh, after it makes it stale) — all three modes;
 *  2. a proof exists for the change — UpdateDependencies and ModernizeDeprecated, which claim that
 *     the change is safe: an equivalence verdict (judged by {@link assertRefactorEquivalence}, which
 *     refuses a failed or stale one), the proposed-unproven marker, or a reviewed plan of this tree.
 *     A module bump or a migration cannot claim equivalence, so those ship by the second or third.
 *     CostOptimization claims a saving, not safety: validate is its gate, the plan is optional.
 *
 * No-op outside those three modes and when the run changed no Terraform or lock file (a `cost.md`-only
 * change has nothing to validate).
 */
const VALIDATED_CHANGE_MODES: ReadonlySet<string> = new Set([
  UPDATE_DEPENDENCIES_MODE,
  MODERNIZE_DEPRECATED_MODE,
  COST_OPTIMIZATION_MODE,
]);
const PROVEN_CHANGE_MODES: ReadonlySet<string> = new Set([
  UPDATE_DEPENDENCIES_MODE,
  MODERNIZE_DEPRECATED_MODE,
]);
const TERRAFORM_OR_LOCK_FILE = /\.(?:tf|tofu|tfvars)(?:\.json)?$|(?:^|\/)\.terraform\.lock\.hcl$/;

export function assertChangeValidatedAndProven(ctx: GuardrailContext): void {
  const mode = runMode(ctx);
  if (!mode || !VALIDATED_CHANGE_MODES.has(mode)) return;
  const changed = changedFilesSinceRunStart(ctx).filter((f) => TERRAFORM_OR_LOCK_FILE.test(f));
  if (changed.length === 0) return;
  const session = scanSessionOf(ctx.toolState);
  const files = `Changed:\n${changed.map((f) => `  - ${f}`).join("\n")}`;

  const v = session.validation;
  if (!v)
    throw new Error(
      `push/PR blocked (change verification guardrail): this ${mode} run changed Terraform but never ran terraform_validate. ` +
        `Run it on the tree you are shipping and fix what it reports before pushing. ${files}`,
    );
  let current: string | undefined;
  try {
    current = proofTreeFingerprint(ctx.payload.cwd ?? process.cwd());
  } catch {
    current = undefined;
  }
  if (
    !v.tree_fingerprint ||
    isUnfingerprintable(v.tree_fingerprint) ||
    current === undefined ||
    isUnfingerprintable(current) ||
    v.tree_fingerprint !== current
  )
    throw new Error(
      `push/PR blocked (change verification guardrail): the tree (or a lock file) changed since terraform_validate last ran, so that result does not describe what would ship. Run terraform_validate again. ${files}`,
    );
  if (!v.passed)
    throw new Error(
      `push/PR blocked (change verification guardrail): the last terraform_validate did not pass on this tree (see its remaining_issues, init_failed and validate_incomplete). A change ships only after validate is clean. ${files}`,
    );

  if (!PROVEN_CHANGE_MODES.has(mode)) {
    log.info("» change verification guardrail ok (terraform_validate passed on the shipped tree)");
    return;
  }
  const planDerived =
    reviewedPlanHolds(session) ||
    (Boolean(session.lastPlanTotals && session.lastPlanPureMove) &&
      planDescribesPushedTree(session));
  if (!session.refactorEquivalence && !session.refactorProposedUnproven && !planDerived)
    throw new Error(
      `push/PR blocked (change verification guardrail): this ${mode} run changed Terraform but recorded NO proof. ` +
        "A config-preserving provider bump is proven by terraform_equivalence_check (equivalent: true); a major provider bump, " +
        "a module version change or a migration alters behaviour, so call terraform_plan on this tree and record the reviewed " +
        "plan with terraform_emit_evidence (reviewed_plan: true), or — when no plan can run — call terraform_emit_evidence with " +
        "proposed_unproven: true and ship it labelled proposed-unproven. A plan alone only counts when it describes the tree " +
        `you are pushing: plan again after editing. ${files}`,
    );
  log.info("» change verification guardrail ok (validate passed and the change carries a proof)");
}

/**
 * Refuse a push or PR that carries a file whose only change is formatting.
 *
 * The path allow-list admits any `.tf`, and `assertRemediationVerified` objects to a changed file
 * only when it holds ANOTHER concern, so a `terraform fmt -recursive` that rewrote clean, unrelated
 * files passed every gate: a one-line fix arrived as a many-file diff the reviewer has to read to
 * find the line. The prompts say not to ("do NOT `terraform fmt` pre-existing drift"); this is the
 * code that makes it so. A changed Terraform file whose old and new text are the same once each
 * line is trimmed and runs of blanks collapsed (the whole of what `fmt` does: indentation, `=`
 * alignment, blank lines) is formatting churn and is refused, naming the files so the run can
 * restore them (`git checkout <run start> -- <file>`).
 *
 * The comparison does NOT drop whitespace altogether: `"a b"` → `"ab"` inside a string is a real
 * change and stays one. Refactor and RemediateAndRefactor are exempt: formatting is part of the
 * refactor's hygiene step (fmt-clean is part of its proof). A file added or deleted is not churn.
 */
const REFORMATTING_EXEMPT_MODES: ReadonlySet<string> = new Set([
  REFACTOR_MODE,
  REMEDIATE_AND_REFACTOR_MODE,
]);

// the operators `terraform fmt` puts single spaces around
const SPACED_OPERATOR = /\s*(==|=>|!=|<=|>=|=)\s*/g;

/** the index just past the string literal opening at `open`, its `${...}` / `%{...}` templates and the strings in them included */
function quotedEnd(line: string, open: number): number {
  // the brace depth of each open template; 0 entries mean "inside a string"
  const stack: number[] = [0];
  for (let i = open + 1; i < line.length; i++) {
    const c = line[i];
    const depth = stack[stack.length - 1] as number;
    if (depth === 0) {
      if (c === "\\") i++;
      else if (c === '"') {
        stack.pop();
        if (stack.length === 0) return i + 1;
      } else if ((c === "$" || c === "%") && line[i + 1] === "{" && line[i - 1] !== c) {
        stack.push(1);
        i++;
      }
    } else if (c === '"') stack.push(0);
    else if (c === "{") stack[stack.length - 1] = depth + 1;
    else if (c === "}") {
      if (depth === 1) stack.pop();
      else stack[stack.length - 1] = depth - 1;
    }
  }
  return line.length;
}

/** a line of code with one space per run of blanks and spaces around `=`; string literals as written */
function normaliseCode(line: string): string {
  let out = "";
  let code = "";
  let i = 0;
  const flush = () => {
    out += code.replace(/[ \t]+/g, " ").replace(SPACED_OPERATOR, " $1 ");
    code = "";
  };
  while (i < line.length) {
    const c = line[i] as string;
    if (c === '"') {
      flush();
      const end = quotedEnd(line, i);
      out += line.slice(i, end);
      i = end;
    } else {
      code += c;
      i++;
    }
  }
  flush();
  return out.trim();
}

/** a Terraform source with `terraform fmt`'s freedoms removed: trimmed lines, one space per run of blanks, spaces around `=`, no empty lines; strings and heredoc bodies untouched */
function withoutFormatting(text: string): string {
  let heredocEnd: string | null = null;
  const out: string[] = [];
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const l = raw.trim();
    // a heredoc body is a string: every blank and empty line in it is content
    if (heredocEnd !== null) {
      if (l === heredocEnd) {
        heredocEnd = null;
        out.push(l);
      } else out.push(raw);
      continue;
    }
    if (l === "") continue;
    // a comment is text: only its blanks are formatting
    if (l.startsWith("#") || l.startsWith("//") || l.startsWith("/*") || l.startsWith("*")) {
      out.push(l.replace(/[ \t]+/g, " "));
      continue;
    }
    const start = /<<-?\s*(["']?)([A-Za-z_]\w*)\1$/.exec(l);
    if (start?.[2]) heredocEnd = start[2];
    out.push(normaliseCode(l));
  }
  return out.join("\n");
}

/**
 * The top-level blocks of a normalised source in a fixed order, each with the comments above it,
 * so that two files holding the same blocks in another order compare equal. Terraform reads them
 * in any order. A source whose braces do not pair up is returned as it is.
 */
function inBlockOrder(text: string): string {
  const code = maskNonCode(text).split("\n");
  const blocks: string[] = [];
  let open: string[] = [];
  let depth = 0;
  for (const [i, line] of text.split("\n").entries()) {
    open.push(line);
    const bare = (code[i] ?? "").replace(/"(?:\\.|[^"\\])*"/g, "");
    depth += (bare.match(/[{[(]/g)?.length ?? 0) - (bare.match(/[}\])]/g)?.length ?? 0);
    if (depth === 0 && bare.trim() !== "") {
      blocks.push(open.join("\n"));
      open = [];
    }
  }
  return depth === 0 ? [...blocks.sort(), ...open].join("\n") : text;
}

/** whether `after` differs from `before` in formatting alone (indentation, `=` alignment, blank lines, the order of top-level blocks) */
export function isFormattingOnlyChange(before: string, after: string): boolean {
  if (before === after) return false;
  return inBlockOrder(withoutFormatting(before)) === inBlockOrder(withoutFormatting(after));
}

/** how a formatting refusal is titled in the run summary, one per branch */
const FORMATTING_REFUSAL = "Formatting-only changes were refused";

/**
 * The files whose reformatting IS the fix this branch ships: they had formatting drift at the
 * baseline scan, and the branch's remediation group holds that `terraform-fmt` concern (a run
 * dispatched for it, or asked to `fix rule terraform-fmt`).
 */
function requestedFormatting(ctx: GuardrailContext, branch: () => string): Set<string> {
  const session = scanSessionOf(ctx.toolState);
  const drifted = session.baselineFmtDriftFiles;
  if (!drifted?.length) return new Set();
  const group = remediationGroupFor(session, branch(), false);
  if (!group) return new Set();
  const cwd = ctx.payload.cwd ?? process.cwd();
  const { prefix } = repoPlacement();
  const fromRoot = (file: string) => posix.join(prefix, relativeFile(file, cwd));
  const flagged = new Set(drifted.map(fromRoot));
  return new Set(
    group.concern_ids.flatMap((id) => {
      const concern = session.concernsById?.get(id);
      if (concern?.source !== "terraform-fmt") return [];
      const file = fromRoot(concern.location.file);
      return flagged.has(file) ? [file] : [];
    }),
  );
}

/** @param pushBranch as for {@link assertRemediationVerified}; defaults to the checked-out branch */
export function assertNoFormattingChurn(ctx: GuardrailContext, pushBranch?: () => string): void {
  const mode = runMode(ctx);
  if (!isGuardedMode(ctx) || !mode || REFORMATTING_EXEMPT_MODES.has(mode)) return;
  const base = runStartSha(ctx);
  if (!base) return;
  const changed = changedFilesSinceRunStart(ctx).filter((f) => /\.(?:tf|tofu|tfvars)$/.test(f));
  const branch = () =>
    (pushBranch?.() ?? gitExec(["rev-parse", "--abbrev-ref", "HEAD"], { log: false })).trim();
  // a branch that now passes is no longer refused: the summary must not say it was
  const withdraw = () => {
    if (!ctx.toolState.prRefusals?.some((r) => r.what.startsWith(FORMATTING_REFUSAL))) return;
    const what = `${FORMATTING_REFUSAL} on \`${branch()}\``;
    ctx.toolState.prRefusals = ctx.toolState.prRefusals.filter((r) => r.what !== what);
  };
  if (changed.length === 0) {
    withdraw();
    return;
  }
  const before = gitShowManyOrNull(base, changed);
  const after = gitShowManyOrNull("HEAD", changed);
  const reformatted = changed.filter((file) => {
    const was = before.get(file);
    const now = after.get(file);
    if (typeof was !== "string" || typeof now !== "string") return false;
    return isFormattingOnlyChange(was, now);
  });
  if (reformatted.length === 0) {
    withdraw();
    return;
  }
  const requested = requestedFormatting(ctx, branch);
  const churn = reformatted.filter((file) => !requested.has(file));
  if (churn.length === 0) {
    withdraw();
    return;
  }
  withdraw();
  recordPrRefusal(ctx, {
    what: `${FORMATTING_REFUSAL} on \`${branch()}\``,
    detail: `${churn.join(", ")}: nothing but layout or block order changed.`,
    fix: "Nothing, unless no later push succeeded: then run again, or fix the layout in its own `fix rule terraform-fmt` run.",
  });
  throw new Error(
    `push/PR blocked (formatting guardrail): ${churn.length} changed file(s) differ from the run's starting point in layout only (indentation, alignment, blank lines, the order of top-level blocks) — ` +
      "reformatting unrelated files buries the fix in noise and widens what the reviewer has to read. " +
      "Restore them (`git checkout <starting commit> -- <file>`), commit, and push again; leave pre-existing formatting drift to its own `fix rule terraform-fmt` run.\n" +
      churn.map((f) => `  - ${f}`).join("\n"),
  );
}

/**
 * Refuse a behaviour-ALTERING third-party adoption the operator did not ask for.
 *
 * `refactor_source` narrows the Refactor task to one variant, and every variant
 * but `third-party` — `auto` included, which is what an unset input means — tells
 * the engine not to adopt a registry module at all, because doing so alters
 * behaviour by construction. Until now that was a directive in the prompt and
 * nothing else: a run pinned to `same-repo` that adopted a community module
 * still pushed, correctly labelled `proposed-unproven` and entirely outside what
 * the operator selected. The prompt describes the opt-in as required, so this is
 * the code that makes "required" true.
 *
 * Keyed on the b.4 markers rather than on the diff. `proposed_unproven` and the
 * reviewed-plan marker are exactly the two ways an adoption can land, both are
 * set by `terraform_emit_evidence`, and neither is set by any other flow — so a
 * relocation or an in-place normalisation never reaches the throw.
 *
 * No-op outside the two modes `refactor_source` applies to (Refactor and
 * RemediateAndRefactor), and no-op when the operator DID opt in. Update
 * Dependencies and Modernize Deprecated set the same markers for a behaviour-
 * affecting bump or migration they are told to make, and `refactor_source` does
 * not reach them — refusing there would block the proof those playbooks ask for.
 */
export function assertThirdPartyAdoptionOptIn(ctx: GuardrailContext): void {
  const mode = runMode(ctx);
  if (mode !== REFACTOR_MODE && mode !== REMEDIATE_AND_REFACTOR_MODE) return;
  const selected = ctx.payload.refactorSource;
  if (selected === "third-party") return;
  const session = scanSessionOf(ctx.toolState);
  if (!session.refactorProposedUnproven && !session.refactorReviewedPlan) return;
  throw new Error(
    "push blocked (refactor scope guardrail): this run recorded a THIRD-PARTY module adoption " +
      `(b.4), which alters behaviour by construction — but \`refactor_source\` is ` +
      `\`${selected ?? "auto"}\`, which does not permit one. Adopting a community module creates ` +
      "resources at the module's own defaults, so it is only ever done when an operator asks for " +
      "it. Either refactor against a module this repo or the org already owns (b.1/b.2/b.3) and " +
      "prove equivalence, or re-run with `refactor_source: third-party` if that adoption is what " +
      "was wanted.",
  );
}

export function assertRefactorProofExists(ctx: GuardrailContext): void {
  const mode = runMode(ctx);
  const combined = mode === REMEDIATE_AND_REFACTOR_MODE;
  if (mode !== REFACTOR_MODE && !combined) return;
  const session = scanSessionOf(ctx.toolState);
  if (
    session.refactorEquivalence ||
    session.refactorProposedUnproven ||
    reviewedPlanHolds(session) ||
    (Boolean(session.lastPlanTotals && session.lastPlanPureMove) &&
      planDescribesPushedTree(session))
  )
    return;

  const changed = changedFilesSinceRunStart(ctx).filter(
    (f) => f.endsWith(".tf") || f.endsWith(".tofu") || f.endsWith(".tfvars"),
  );
  if (changed.length === 0) return;

  // The combined verb fires on the RELOCATION, not on the edit — see above: a fix legitimately changes
  // behaviour, so an edit alone owes no equivalence. Except in a run with nothing to fix: the
  // ✗→✓ gate waves it through as a pure refactor on the strength of that, so every edit is the
  // refactor, and a refactor with no proof is exactly what this gate refuses in Refactor mode.
  const relocated = combined ? addedMovedBlocks(ctx, changed) : [];
  if (combined && relocated.length === 0 && !isPureRefactorRun(session)) return;

  const subject =
    combined && relocated.length > 0
      ? `relocated ${relocated.length} resource address(es) — ${relocated
          .map((m) => `${m.from} → ${m.to}`)
          .join(", ")} — but recorded NO proof, so nothing establishes that the move is a move ` +
        "rather than a destroy and recreate"
      : `${changed.length} Terraform file(s) but recorded NO proof, so there is nothing to ` +
        "back the equivalence claim a refactor PR makes";

  throw new Error(
    `push blocked (refactor equivalence guardrail): this run changed ${subject}. ` +
      "Run the proof this refactor is:\n" +
      "  - a relocation or an in-place normalisation (b.1/b.2/b.3) → call " +
      "terraform_equivalence_check and reach `equivalent: true` before pushing;\n" +
      "  - a third-party module adoption (b.4) → equivalence is false by construction, so " +
      "call terraform_emit_evidence with `proposed_unproven: true` (and label + banner the PR) " +
      "before pushing, so the change asserts nothing about runtime — or, where a plan " +
      "bundle of this tree was supplied, call terraform_plan AND record the reviewed-plan outcome via " +
      "terraform_emit_evidence `reviewed_plan: true` before pushing.\n" +
      "A plan alone no longer discharges this gate unless it was PURELY `moved` operations " +
      "(refactor_safe: true) — a plan that adds, changes or destroys anything proves the " +
      "opposite of what a refactor claims — and it must describe the tree you are pushing: " +
      "if you edited after planning, plan again.\n" +
      `Changed:\n${changed.map((f) => `  - ${f}`).join("\n")}`,
  );
}

/**
 * Block a push whose `refactor` did not PROVE behaviour-equivalence. Acts on the
 * `terraform_equivalence_check` verdict recorded in tool state — most critically
 * an UNCOVERED `moved {}` block, which would silently destroy and recreate live
 * resources on apply (the single highest-risk refactor defect, a sin of
 * commission far worse than a missed finding). Like the destroy-block gate, it
 * engages only on evidence the proof tool actually produced: no equivalence check
 * recorded → nothing to act on → no-op (so a remediation, which never runs the
 * check, is unaffected). No-op outside a guarded mode. When the recorded verdict
 * is `equivalent: false`, the push is refused with the proof's own reasons —
 * with one narrow exception, an `unverifiable` whose only open question is a
 * repetition that changed level, which a pure-move plan of the same tree
 * discharges without upgrading the verdict. See the comment on that branch.
 *
 * In **Refactor** mode the absence of evidence is itself refused — see
 * {@link assertRefactorProofExists}, which runs first.
 */
export function assertRefactorEquivalence(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  assertRefactorProofExists(ctx);
  const session = scanSessionOf(ctx.toolState);
  // the proof as it stands against the tree on disk: a proof recorded before later edits
  // comes back as `unverifiable` (with the reason), never as the verdict it once held
  const proof = refactorProofForTree(session, ctx.payload.cwd ?? process.cwd());

  // A proof computed BLIND to a changed file is not a proof of that file.
  //
  // `readTreeAtRef` / `readWorkingTree` build the before/after states from
  // `.tf`/`.tfvars` only, while `DEFAULT_ALLOWED_PATHS` lets a guarded run write
  // `.tofu`. An edit confined to a `.tofu` is therefore invisible on BOTH sides:
  // the checker compares two trees that never contained it, finds them equal,
  // and reports `equivalent: true` for a tree whose behaviour may have changed.
  // That is the one thing an equivalence claim may never do.
  //
  // Refusing here rather than widening the readers is deliberate: on a
  // shadow-file repo `main.tf` and `main.tofu` declare the SAME addresses, so
  // feeding both into the comparison would introduce duplicate blocks and make
  // the move detection mean something new. Narrowing the CLAIM is safe;
  // widening the COMPARISON is a change to what equivalence means.
  if (proof?.equivalent) {
    const tofu = changedFilesSinceRunStart(ctx).filter((f) => f.endsWith(".tofu"));
    if (tofu.length > 0) {
      throw new Error(
        "push blocked (refactor equivalence guardrail): this run changed " +
          `${tofu.length} \`.tofu\` file(s), which terraform_equivalence_check does not read — ` +
          'so its "behaviour-preserving" result was reached without them and must not be ' +
          "presented as one. Revert the .tofu edits and refactor the .tf sources, or land this " +
          `as an unproven change rather than an equivalence claim:\n${tofu.map((f) => `  - ${f}`).join("\n")}`,
      );
    }
  }

  if (!proof || proof.equivalent) {
    if (proof?.equivalent)
      log.info("» refactor equivalence guardrail ok (behaviour-preserving proven)");
    return;
  }

  // The one `unverifiable` a plan can settle, and it is settled by the plan
  // rather than waved through.
  //
  // A repetition that moves onto the module call wrapping it keeps every instance
  // and re-addresses all of them. Where the collection is written out in the
  // configuration the static proof reads the keys and settles it outright; where
  // it is `local.buckets`, settling it means EVALUATING that expression, which
  // this proof does not do at any severity. Without this the correct refactor —
  // per-key `moved {}` blocks, every instance covered — was refused for being
  // correct in a way the keys-free floor cannot see, which is a worse failure
  // than the one the gate exists to prevent.
  //
  // The discharge is deliberately narrow. A pure-move plan is Terraform's own
  // answer to the exact question left open: it read the real state, matched every
  // instance through the `moved` blocks, and found nothing to create or destroy.
  // It stands in for THIS doubt only — `unsettled_only_keyed_relevel` is false
  // the moment anything else is unsettled, and an established violation never
  // reaches here. And it is bound to the pushed tree, for the same reason the
  // proof-exists gate binds its own plan discharge: a plan is evidence about the
  // tree it read, and the agent keeps editing afterwards.
  //
  // The VERDICT is not upgraded. The evidence bundle and the Cloud still say
  // `unverifiable`, because that is what a keys-free proof plus a plan
  // establishes — the push is allowed, the claim is not inflated.
  if (
    proof.verdict === "unverifiable" &&
    proof.unsettled_only_keyed_relevel === true &&
    session.lastPlanTotals &&
    session.lastPlanPureMove === true &&
    planDescribesPushedTree(session)
  ) {
    log.info(
      "» refactor equivalence guardrail ok (unverifiable: a repetition changed level over a " +
        "collection this proof does not evaluate, and a pure-move plan of this tree corroborates " +
        "the per-key `moved` blocks — the verdict stays `unverifiable`)",
    );
    return;
  }

  const uncovered =
    proof.uncovered_moves.length > 0
      ? `\nUNCOVERED moves (these would be DESTROYED and RECREATED on apply — add a \`moved {}\` block for each):\n` +
        proof.uncovered_moves.map((m) => `  - ${m.from} → ${m.to}`).join("\n")
      : "";
  throw new Error(
    `push blocked (refactor equivalence guardrail): terraform_equivalence_check could NOT prove this ` +
      `refactor preserves behaviour, so it must not reach a human as an equivalence claim. Resolve these and ` +
      `re-prove before pushing:\n` +
      proof.reasons.map((r) => `  - ${r}`).join("\n") +
      uncovered,
  );
}
