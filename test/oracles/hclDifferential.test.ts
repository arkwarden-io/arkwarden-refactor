/**
 * Differential oracle — our HCL scanners against the real `hashicorp/hcl`.
 *
 * `hcl.ts` states the risk in its own header: a mistake in the block scanner
 * *"doesn't produce a parse error — it produces a WRONG FINDING at a wrong line,
 * which is the failure mode this product can least afford."* Until this file
 * existed, that scanner — plus the separate parsing in `modules.ts`,
 * `moduleExtraction.ts` and `refactor.ts` — was checked only against HCL strings
 * we wrote ourselves. Both halves of the test were ours.
 *
 * `@cdktf/hcl2json` is the real `hashicorp/hcl` parser compiled to WASM (MPL-2.0,
 * from the now-archived CDKTF project). It is a dev dependency and never ships:
 * its entire value here is being a parser we did NOT write, which is also why it
 * must never be ported to TS — a reimplementation would agree with us by
 * construction and the oracle would prove nothing.
 *
 * WHAT IS COMPARED: block structure and top-level argument NAMES. Not values —
 * we deliberately never evaluate expressions, so `hcl2json`'s `"${var.x}"`
 * strings are outside our remit.
 *
 * WHAT DISAGREEMENT MEANS: hcl2json is strict where we are deliberately
 * tolerant, so a file it refuses is excluded (and logged) rather than failing the
 * suite. A file both parse where the argument sets DIFFER is a bug in ours.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { attributeAddresses } from "#app/mcp/terraform/refactor/attribution";
import { parseMovedBlocks } from "#app/mcp/terraform/refactor/movedBlocks";

/**
 * The oracle is loaded through a non-literal specifier ON PURPOSE.
 *
 * `@cdktf/hcl2json`'s `lib/bridge.d.ts` opens with `/// <reference lib="dom" />`,
 * which drags lib.dom into the WHOLE compilation — and lib.dom's `Response` /
 * `Headers` then conflict with undici's in `src/agents/opencode.ts`, breaking
 * `pnpm typecheck` for the entire repo. A dev-only test parser has no business
 * changing the global type environment of shipped code.
 *
 * Typing the specifier as `string` stops TypeScript resolving the package's
 * declarations, so lib.dom never enters the program. The runtime import is
 * unaffected; we declare the one function we use.
 */
const HCL2JSON_SPECIFIER: string = "@cdktf/hcl2json";
type Hcl2Json = { parse: (filename: string, hcl: string) => Promise<Record<string, unknown>> };
const { parse } = (await import(HCL2JSON_SPECIFIER)) as Hcl2Json;

const FIXTURES = join(import.meta.dirname, "..", "fixtures");

function walkTf(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walkTf(full));
    } else if (entry.endsWith(".tf")) {
      out.push(full);
    }
  }
  return out;
}

/** every `.tf` in the fixture corpus, as [repo-relative label, contents]. */
const files: [string, string][] = walkTf(FIXTURES).map((f) => [
  relative(FIXTURES, f).replace(/\\/g, "/"),
  readFileSync(f, "utf8"),
]);

/**
 * hcl2json nests a resource as `resource[type][name]` and makes the innermost
 * value an ARRAY (repeated blocks are preserved as elements). A nested block
 * appears as a key whose value is an array of bodies, so the top-level argument
 * NAME set is simply the object's keys — attributes and nested-block labels
 * alike, which is exactly what our scanners report.
 */
function argNamesFromJson(
  doc: Record<string, unknown>,
  keyword: string,
  labels: string[],
): string[] | null {
  let node: unknown = doc[keyword];
  for (const label of labels) {
    if (typeof node !== "object" || node === null) return null;
    node = (node as Record<string, unknown>)[label];
  }
  const body = Array.isArray(node) ? node[0] : node;
  if (typeof body !== "object" || body === null) return null;
  return normaliseDynamic(body as Record<string, unknown>).sort();
}

/**
 * The one place the two representations legitimately differ, normalised rather
 * than hidden — found by this oracle against the configupgrade corpus.
 *
 * hcl2json reports SYNTAX: a `dynamic "network" { … }` block surfaces under the
 * key `dynamic`. Our parser reports what the block MEANS: it records `network`,
 * because that is the argument the resource ends up with.
 *
 * Ours is the right reading for an equivalence check, and the upstream fixture
 * proves it. `valid/block-as-list-dynamic` upgrades
 *   input:  network = "${var.baz}"        (an attribute called `network`)
 *   want:   dynamic "network" { … }        (a block generating `network`)
 * Same configuration, two spellings. Reading the label keeps that upgrade
 * argument-preserving; reading `dynamic` would report it as one argument lost
 * and another gained, and decline a correct refactor.
 *
 * So we expand hcl2json's `dynamic` key into the labels it generates before
 * comparing, and compare like with like.
 */
function normaliseDynamic(body: Record<string, unknown>): string[] {
  const names: string[] = [];
  for (const [key, value] of Object.entries(body)) {
    if (key === "dynamic" && typeof value === "object" && value !== null && !Array.isArray(value)) {
      names.push(...Object.keys(value));
      continue;
    }
    names.push(key);
  }
  return names;
}

/**
 * Meta-arguments `refactor.ts` deliberately keeps out of `argNames` (mirrors its
 * private `META_ARGUMENTS`). They are excluded from the comparison because their
 * absence on our side is a decision, not a parse failure — the oracle's job is to
 * catch the parser being WRONG, not to relitigate that decision.
 *
 * `count` and `for_each` are in that list too, but they are NOT ignored — they
 * are tracked as effective multiplicity instead (G4). The pin below asserts it.
 */
const UNTRACKED_META = new Set([
  "count",
  "for_each",
  "provider",
  "depends_on",
  "lifecycle",
  "provisioner",
  "connection",
]);

/** our side, via the PRODUCTION parser — `ResourceRef.argNames` is documented as
 * "top-level argument names (attributes + nested block labels)", which is exactly
 * the key set hcl2json reports. Deliberately not reimplemented here: a test-local
 * extractor would test itself, and the first draft of this file did exactly that
 * and reported a nested `apply_server_side_encryption_by_default` as top-level. */
function ourResources(label: string, hcl: string) {
  return attributeAddresses([{ path: label, hcl }]).resources;
}

const tracked = (names: string[]) => names.filter((n) => !UNTRACKED_META.has(n)).sort();

describe("HCL differential oracle (@cdktf/hcl2json)", () => {
  it("has a corpus to check", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it("agrees on every resource's top-level argument names", async () => {
    const rejected: string[] = [];
    const mismatches: string[] = [];

    for (const [label, hcl] of files) {
      let doc: Record<string, unknown>;
      try {
        doc = await parse(label, hcl);
      } catch (err) {
        // strict parser refused it; we are deliberately tolerant. Excluded, not
        // a failure — but recorded, because a file it cannot read while we can
        // is worth a human look.
        rejected.push(`${label}: ${String(err).slice(0, 120)}`);
        continue;
      }

      for (const ref of ourResources(label, hcl)) {
        const theirs = argNamesFromJson(doc, "resource", [ref.type, ref.name]);
        if (theirs === null) {
          mismatches.push(
            `${label}: we found resource "${ref.type}" "${ref.name}"; hcl2json did not`,
          );
          continue;
        }
        const ours = tracked([...ref.argNames]);
        const theirsTracked = tracked(theirs);
        const missing = theirsTracked.filter((a) => !ours.includes(a));
        const invented = ours.filter((a) => !theirsTracked.includes(a));
        if (missing.length > 0 || invented.length > 0) {
          mismatches.push(
            `${label}: ${ref.type}.${ref.name} — missed [${missing.join(", ")}], invented [${invented.join(", ")}]`,
          );
        }
      }
    }

    if (rejected.length > 0) {
      console.log(
        `hcl2json could not parse ${rejected.length} file(s):\n  ${rejected.join("\n  ")}`,
      );
    }
    expect(mismatches).toEqual([]);
  });

  it("agrees on every `moved {}` block — the highest-risk parse in the engine", async () => {
    const mismatches: string[] = [];
    for (const [label, hcl] of files) {
      let doc: Record<string, unknown>;
      try {
        doc = await parse(label, hcl);
      } catch {
        continue;
      }
      const raw = doc.moved;
      // hcl2json renders `from`/`to` as interpolation strings; strip to compare
      // against the bare addresses `parseMovedBlocks` reports.
      const bare = (v: unknown) =>
        typeof v === "string" ? v.replace(/^\$\{/, "").replace(/\}$/, "") : "";
      const theirs = (Array.isArray(raw) ? raw : [])
        .map((b) => {
          const rec = b as Record<string, unknown>;
          return `${bare(rec.from)}=>${bare(rec.to)}`;
        })
        .sort();
      const ours = parseMovedBlocks(hcl)
        .map((m) => `${m.from}=>${m.to}`)
        .sort();
      if (JSON.stringify(theirs) !== JSON.stringify(ours)) {
        mismatches.push(
          `${label}: hcl2json ${JSON.stringify(theirs)} vs ours ${JSON.stringify(ours)}`,
        );
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("agrees on a deliberately hostile file — braces in strings, comments, heredocs", async () => {
    const hostile = [
      'resource "aws_iam_policy" "p" {',
      "  # a comment containing a } brace",
      '  name   = "p"',
      "  policy = <<EOF",
      '{ "Version": "2012-10-17", "brace": "}" }',
      "EOF",
      '  tags = { a = "}" }',
      "  lifecycle { prevent_destroy = true }",
      "}",
      "",
      "moved {",
      "  from = aws_iam_policy.old",
      "  to   = module.p.aws_iam_policy.p",
      "}",
    ].join("\n");
    const doc = await parse("hostile.tf", hostile);
    const theirs = argNamesFromJson(doc, "resource", ["aws_iam_policy", "p"]);
    const ref = ourResources("hostile.tf", hostile)[0];
    expect(ref).toBeDefined();
    expect(tracked([...ref!.argNames])).toEqual(tracked(theirs ?? []));
    expect(parseMovedBlocks(hostile)).toEqual([
      { from: "aws_iam_policy.old", to: "module.p.aws_iam_policy.p" },
    ]);
  });

  /**
   * G4, closed — and this oracle is how it surfaced. Its first run reported
   * `ma-04-for-each-preserved: aws_s3_bucket.data — missed [for_each]`, which is
   * the defect the gap list already named but nothing in CI could see.
   *
   * The fix is NOT to fold `for_each` into `argNames`: a correct extraction moves
   * it onto the module call, so demanding the resource keep its own would reject
   * the very fixture that proves the feature works. It is tracked as effective
   * multiplicity instead — see [[Multiplicity]] in refactor.ts.
   *
   * This test pins both halves: hcl2json and we agree the argument exists in the
   * source, and our parser routes it to `multiplicity` rather than losing it.
   */
  it("G4: `for_each` is captured as multiplicity, not silently dropped", async () => {
    const hcl = [
      'resource "aws_s3_bucket" "data" {',
      '  for_each = toset(["a", "b"])',
      "  bucket   = each.key",
      "}",
    ].join("\n");
    const doc = await parse("g4.tf", hcl);
    // the independent parser sees it as a top-level argument…
    expect(argNamesFromJson(doc, "resource", ["aws_s3_bucket", "data"])).toContain("for_each");
    // …and we account for it, off the argument list but not off the books.
    const ref = ourResources("g4.tf", hcl)[0];
    expect(ref?.argNames).not.toContain("for_each");
    expect(ref?.multiplicity).toEqual([
      { kind: "for_each", expression: 'toset(["a", "b"])', at: "resource" },
    ]);
  });
});
