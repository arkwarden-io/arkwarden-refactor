/**
 * The tfautomv cross-check — a second, independent implementation deriving the
 * same relocations from a DIFFERENT input.
 *
 * WHY THIS IS WORTH A THIRD-PARTY BINARY. Everything else in this harness checks
 * our answer against our own reading, or against Terraform's evaluation of the
 * same tree. `tfautomv` (Apache-2.0, busser/tfautomv) solves the same problem
 * from the opposite direction: it never looks at the HCL at all, and instead
 * matches the CREATE and DELETE pairs in a plan by comparing their attribute
 * values. Two implementations sharing no code and no input that nonetheless
 * agree on the move set is evidence neither can produce alone.
 *
 * The direction that matters is UNDER-generation. `computeEquivalence` hard-fails
 * on a single uncovered relocation, so a move we fail to derive is a move nobody
 * writes a `moved {}` block for — a silent destroy and recreate. tfautomv finding
 * a relocation we did not is exactly that failure, caught.
 *
 * THE STEP EVERYONE MISSES. Our `after/` trees already contain their `moved {}`
 * blocks, so they plan clean and tfautomv finds nothing — a green run that proves
 * precisely zero. The blocks have to be STRIPPED first, which is what
 * `removeMovedBlocks` does, and only then does the plan contain the create/delete
 * pairs tfautomv exists to match.
 *
 * `--preplanned` matters too. Left to itself, tfautomv runs `init`, **`refresh`**
 * and `plan`, and refresh talks to the cloud. Handing it a plan we produced
 * ourselves keeps the whole thing offline. (It refuses `--skip-init` /
 * `--skip-refresh` alongside `--preplanned`; there is nothing to skip.)
 *
 * SCOPE LIMIT, taken from tfautomv's own documentation: it is "designed for pure
 * refactoring only", and mixing structural with configuration change "leads to
 * bad matches". So this runs on pure-move fixtures and nothing else — never on
 * third-party module adoption, where the module forces extra configuration by
 * default and the two are no longer comparing like with like.
 *
 * Run WITHOUT file parallelism alongside `plan.test.ts` — see the note in
 * [[plan]]. Both files run `terraform init` against the same plugin cache, which
 * is not concurrency-safe.
 */

import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MovedBlock, parseMovedBlocks } from "#app/mcp/terraform/refactor/movedBlocks";
import { withoutCloudCredentials } from "./credentials.ts";
import { findRoots } from "./plan.ts";

/** the file tfautomv writes its `moved {}` blocks into with `-o blocks`. */
const MOVES_FILE = "moves.tf";

export function tfautomvAvailable(): boolean {
  return spawnSync("tfautomv", ["--version"], { encoding: "utf-8" }).status === 0;
}

/**
 * A move reduced to what BOTH implementations can actually mean.
 *
 * Ours is derived from HCL and is therefore block-level: it never evaluates a
 * `for_each`, so it says `aws_s3_bucket.data → module.data.aws_s3_bucket.this`.
 * tfautomv is derived from a plan and is therefore instance-level: it emits one
 * block per key. Comparing them at block level is the common denominator, and
 * the difference between the two is not a disagreement — it is exactly the
 * territory G15 covers, checked separately.
 */
export function blockLevel(moves: MovedBlock[]): string[] {
  const strip = (a: string) => a.replace(/\[[^\]]*\]/g, "");
  return [...new Set(moves.map((m) => `${strip(m.from)} => ${strip(m.to)}`))].sort();
}

/**
 * Remove every top-level `moved {}` block from one file's HCL.
 *
 * Brace-counted rather than regex-matched. A `moved` block cannot legally nest,
 * but it can carry a comment, and `# see module.a{}` inside one is enough to make
 * `\{[^}]*\}` cut the file in the wrong place — which would corrupt the tree we
 * are about to hand Terraform and turn a cross-check into a syntax error.
 */
export function stripMovedBlocks(hcl: string): string {
  let out = "";
  let i = 0;
  const re = /(?:^|\n)[ \t]*moved[ \t]*\{/g;
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
  while ((m = re.exec(hcl)) !== null) {
    const blockStart = m.index + (hcl[m.index] === "\n" ? 1 : 0);
    let depth = 0;
    let end = -1;
    for (let j = hcl.indexOf("{", m.index); j < hcl.length; j++) {
      if (hcl[j] === "{") depth++;
      else if (hcl[j] === "}" && --depth === 0) {
        end = j;
        break;
      }
    }
    if (end === -1) break;
    out += hcl.slice(i, blockStart);
    i = end + 1;
    re.lastIndex = i;
  }
  return `${(out + hcl.slice(i)).replace(/\n{3,}/g, "\n\n").trim()}\n`;
}

/** rewrite every `.tf` file in `dir` (non-recursive) without its `moved` blocks. */
function removeMovedBlocks(dir: string): void {
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith(".tf")) continue;
    const path = join(dir, entry);
    const hcl = readFileSync(path, "utf8");
    if (parseMovedBlocks(hcl).length === 0) continue;
    const stripped = stripMovedBlocks(hcl);
    // a file that was nothing but `moved` blocks — the conventional `moved.tf` —
    // goes entirely, rather than being left as an empty stub.
    if (stripped.trim() === "") unlinkSync(path);
    else writeFileSync(path, stripped);
  }
}

export interface CrossCheck {
  root: string;
  /** what tfautomv derived from the plan, block-level. */
  theirs: string[];
}

/**
 * Strip the `moved {}` blocks from a tree, plan it against the fixture's state,
 * and ask tfautomv what relocations it sees. One result per root module.
 */
export function crossCheck(
  treeDir: string,
  stateDir: string,
  opts: { timeoutMs?: number } = {},
): CrossCheck[] {
  const scratch = mkdtempSync(join(tmpdir(), "infraweaver-tfautomv-"));
  try {
    cpSync(treeDir, scratch, { recursive: true });
    const out: CrossCheck[] = [];
    for (const root of findRoots(scratch)) {
      const cwd = root === "." ? scratch : join(scratch, root);
      const state = join(stateDir, root === "." ? "" : root, "terraform.tfstate");
      if (!existsSync(state)) throw new Error(`no state fixture for root '${root}' at ${state}`);
      cpSync(state, join(cwd, "terraform.tfstate"));
      removeMovedBlocks(cwd);

      // O4 — same credential strip as the plan oracle. See [[withoutCloudCredentials]].
      const env = {
        ...withoutCloudCredentials(process.env),
        TF_PLUGIN_CACHE_DIR: process.env.TF_PLUGIN_CACHE_DIR ?? join(tmpdir(), "tf-plugin-cache"),
        TF_IN_AUTOMATION: "1",
      };
      const opt = { cwd, encoding: "utf-8" as const, env, timeout: opts.timeoutMs ?? 300_000 };
      const step = (bin: string, args: string[]) => {
        const r = spawnSync(bin, args, { ...opt, maxBuffer: 64e6 });
        if (r.status !== 0)
          throw new Error(`${bin} ${args[0]} failed in ${root}:\n${r.stderr || r.stdout}`);
        return r.stdout ?? "";
      };

      step("terraform", ["init", "-no-color", "-input=false"]);
      step("terraform", ["plan", "-no-color", "-input=false", "-refresh=false", "-out=tfplan.bin"]);
      const planJson = step("terraform", ["show", "-json", "tfplan.bin"]);
      // tfautomv reads the JSON form, so it never runs a plan of its own — and
      // therefore never runs the refresh that would reach the cloud.
      writeFileSync(join(cwd, "tfplan.json"), planJson);
      step("tfautomv", [
        "--preplanned",
        "--preplanned-file=tfplan.json",
        "-o",
        "blocks",
        "--no-color",
      ]);

      const movesPath = join(cwd, MOVES_FILE);
      const theirs = existsSync(movesPath)
        ? blockLevel(parseMovedBlocks(readFileSync(movesPath, "utf8")))
        : [];
      out.push({ root, theirs });
    }
    return out;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
