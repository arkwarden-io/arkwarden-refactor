/**
 * TOFU-1 — dialect tolerance for mixed Terraform / OpenTofu estates.
 *
 * The two languages have diverged, and the divergence is invisible to config
 * scanners: Checkov and Trivy answer "is this setting wrong?", while this asks
 * "can the binary your CI runs even LOAD this configuration?".
 *
 * WHAT THIS DELIBERATELY DOES NOT DO: guess which binary the customer runs. The
 * engine's own sandbox resolves `terraform`, falling back to `tofu` when it is
 * absent — that reflects OUR container image, not their pipeline, and a finding
 * built on it would be a guess wearing a verdict's clothes. So nothing here
 * reports "OpenTofu syntax" as a defect on its own. An OpenTofu-only repo is a
 * perfectly good repo.
 *
 * What IS code-verifiable is an incompatibility inside one binary's own view of
 * the tree, and that turns on a loading rule most people do not know:
 *
 *   **`.tofu` shadows `.tf`.** When `main.tf` and `main.tofu` sit in the same
 *   directory, OpenTofu loads `main.tofu` and ignores `main.tf` ENTIRELY;
 *   Terraform does the reverse, because it never reads `.tofu` at all. That is
 *   the documented mechanism module authors use to ship one module that supports
 *   both — so a shadow pair is a legitimate pattern, not a defect, and it is why
 *   a naive whole-tree "this repo mixes dialects" check would fire on exactly
 *   the people who did the compatible thing.
 *
 * So the model is per-binary VIEWS:
 *
 *   - Terraform's view  = `*.tf` (+ `*.tf.json`). Never `*.tofu`.
 *   - OpenTofu's view   = `*.tofu` plus every `*.tf` NOT shadowed by a
 *                         same-basename `*.tofu`.
 *
 * A conflict is dialect-exclusive syntax appearing inside the view of the binary
 * that cannot parse it. In a properly dual-supported module both views are
 * clean and nothing fires.
 *
 * The exclusive constructs, each verified against the upstream release notes
 * rather than recall (getting this list wrong would flag valid code as broken):
 *
 * | Construct | Exclusive to | Since |
 * | --- | --- | --- |
 * | `terraform { encryption { … } }` — client-side state encryption | OpenTofu | 1.7 |
 * | `provider "x" { for_each = … }` — provider iteration | OpenTofu | 1.9 |
 * | `source = "oci://…"` — OCI registry module source | OpenTofu | 1.10 |
 * | `lifecycle { enabled = … }` — the `enabled` meta-argument | OpenTofu | 1.11 |
 * | top-level `action "…" "…" { … }` blocks | Terraform | 1.14 |
 * | `lifecycle { action_trigger { … } }` | Terraform | 1.14 |
 *
 * DELIBERATELY EXCLUDED, and why — the same discipline the transform packs use:
 *
 *   - A bare `enabled = …` argument on a resource. OpenTofu nested its meta-
 *     argument inside `lifecycle` PRECISELY so it could not collide with the
 *     hundreds of provider arguments already called `enabled`. Matching the bare
 *     form would fire on `aws_cloudtrail`, `aws_config_configuration_recorder`
 *     and every resource with a real `enabled` argument — mass false positives
 *     on valid configuration in both dialects.
 *   - `removed { lifecycle { destroy = false } }`. Terraform 1.7 and OpenTofu
 *     both have it; it is not exclusive to either, and a rule saying otherwise
 *     would be simply wrong.
 *   - `*.tfquery.hcl`, `*.tfstack.hcl`, `*.tfdeploy.hcl`. Terraform-only, but
 *     OpenTofu does not FAIL on them — it ignores them, the same way Terraform
 *     ignores `.tofu`. Presence is dialect evidence, never a conflict.
 *   - `*.tf.json` / `*.tofu.json`. The block scanner reads HCL, not JSON syntax;
 *     these are counted for shadowing (a path fact) and never parsed for
 *     markers, rather than parsed badly.
 *
 * Pure: paths + text in, findings out. No filesystem, no subprocess.
 */
import { findActionTriggers } from "#app/mcp/terraform/governance";
import { parseBlocks, stripTrailingComment, topLevelAssignments } from "#app/mcp/terraform/hcl";
import {
  BAND_SEVERITY,
  CROSS_DIALECT_SYNTAX,
  NATIVE_SOURCE,
  SHADOWED_CONFIGURATION_FILE,
} from "#app/mcp/terraform/nativeRules";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";

/** The two IaC binaries whose languages have diverged. */
export type Dialect = "terraform" | "opentofu";

/** A construct only one of the two binaries can parse. */
export interface DialectMarker {
  /** the binary that supports it — the OTHER one cannot load the file. */
  dialect: Dialect;
  /** stable short id for the construct. */
  feature: string;
  /** how it reads in the configuration, for the finding's evidence. */
  detail: string;
  /** repo-relative POSIX path. */
  file: string;
  /** 1-based line. */
  line: number;
}

const OTHER: Record<Dialect, Dialect> = { terraform: "opentofu", opentofu: "terraform" };
const BINARY: Record<Dialect, string> = { terraform: "terraform", opentofu: "tofu" };

/** True for a path whose contents this module's HCL scanner can read. */
function isHcl(path: string): boolean {
  return path.endsWith(".tf") || path.endsWith(".tofu");
}

/** `main` for `dir/main.tf`, `dir/main.tofu`, `dir/main.tf.json`, … — the key a
 *  shadow pair is matched on (same directory, same base name). */
function shadowKey(path: string): string {
  return path.replace(/\.(tf|tofu)(\.json)?$/, "");
}

/**
 * Every dialect-exclusive construct in one file's HCL text.
 *
 * Each detector walks the enclosing block explicitly rather than matching the
 * keyword anywhere, so an argument or nested block that merely shares a name
 * cannot fabricate a finding — the same rule the rest of the native pack follows.
 */
export function findDialectMarkers(text: string, file: string): DialectMarker[] {
  const out: DialectMarker[] = [];
  if (!isHcl(file)) return out;

  // OpenTofu 1.7 — client-side state encryption, inside the `terraform` block.
  for (const tf of parseBlocks(text, ["terraform"])) {
    for (const enc of parseBlocks(tf.body, ["encryption"])) {
      out.push({
        dialect: "opentofu",
        feature: "state-encryption",
        detail: "terraform { encryption { … } } (client-side state encryption)",
        file,
        line: tf.bodyLine + enc.line - 1,
      });
    }
  }

  // OpenTofu 1.9 — provider iteration.
  for (const provider of parseBlocks(text, ["provider"])) {
    const forEach = topLevelAssignments(provider.body).find((a) => a.name === "for_each");
    if (!forEach) continue;
    out.push({
      dialect: "opentofu",
      feature: "provider-for-each",
      detail: `provider "${provider.labels[0] ?? ""}" { for_each = … } (provider iteration)`,
      file,
      line: provider.bodyLine + forEach.bodyLine - 1,
    });
  }

  for (const block of parseBlocks(text, ["module", "resource", "data"])) {
    const address = block.labels.join(".");

    // OpenTofu 1.10 — OCI registry module sources.
    if (block.keyword === "module") {
      const source = topLevelAssignments(block.body).find((a) => a.name === "source");
      if (source && /^"oci:\/\//.test(stripTrailingComment(source.value))) {
        out.push({
          dialect: "opentofu",
          feature: "oci-module-source",
          detail: `module "${address}" { source = ${stripTrailingComment(source.value)} } (OCI registry source)`,
          file,
          line: block.bodyLine + source.bodyLine - 1,
        });
      }
    }

    // OpenTofu 1.11 — the `enabled` meta-argument, nested inside `lifecycle`.
    for (const lifecycle of parseBlocks(block.body, ["lifecycle"])) {
      const enabled = topLevelAssignments(lifecycle.body).find((a) => a.name === "enabled");
      if (!enabled) continue;
      out.push({
        dialect: "opentofu",
        feature: "enabled-meta-argument",
        detail: `${block.keyword} ${address} lifecycle { enabled = … } (the enabled meta-argument)`,
        file,
        line: block.bodyLine + lifecycle.bodyLine + enabled.bodyLine - 2,
      });
    }
  }

  // Terraform 1.14 — provider actions, declared and triggered. A declaration
  // is `action "<type>" "<name>" { … }` — exactly two labels. The label guard
  // is load-bearing: plenty of resource bodies nest an unlabelled `action {}`
  // block (aws_wafv2_web_acl rules, for one), and counting those as dialect
  // markers would let an ordinary WAF rule block a push as "foreign dialect".
  for (const action of parseBlocks(text, ["action"])) {
    if (action.labels.length !== 2) continue;
    out.push({
      dialect: "terraform",
      feature: "provider-action",
      detail: `action "${action.labels.join('" "')}" { … } (a declared provider action)`,
      file,
      line: action.line,
    });
  }
  for (const trigger of findActionTriggers(text)) {
    out.push({
      dialect: "terraform",
      feature: "action-trigger",
      detail: `${trigger.resourceAddress} lifecycle { action_trigger { … } } (an action invocation)`,
      file,
      line: trigger.line,
    });
  }

  return out;
}

/** The dialects a set of files demonstrates through exclusive syntax. A tree
 *  that uses neither dialect's exclusive constructs demonstrates NOTHING — which
 *  is the common case, and why callers must treat the empty set as "unknown"
 *  rather than "compatible with both". */
export function dialectsDemonstrated(files: readonly (readonly [string, string])[]): Set<Dialect> {
  const out = new Set<Dialect>();
  for (const [path, text] of files) {
    for (const m of findDialectMarkers(text, path)) out.add(m.dialect);
  }
  return out;
}

/** One file as this run changed it. `before` is its run-start content ("" for a
 *  file the run created). */
export interface ChangedFile {
  file: string;
  before: string;
  after: string;
}

/**
 * Dialect-exclusive constructs THIS RUN introduced into a repo that did not
 * already use that dialect — the "never emit OpenTofu-only syntax into a
 * Terraform repo" half of TOFU-1, expressed without guessing which binary the
 * customer runs.
 *
 * The rule is relative, not absolute: writing `lifecycle { enabled = … }` into a
 * repo whose `terraform` block already carries an `encryption` block is fine —
 * that repo is demonstrably OpenTofu. Writing it into a repo that shows no sign
 * of OpenTofu is us picking a side on the customer's behalf, and their pipeline
 * finds out at `terraform init`.
 *
 * `established` is the marker set from files this run did NOT touch; the
 * `before` texts supply the rest. Anything the repo already did is permission to
 * keep doing it.
 */
export function foreignDialectIntroductions(
  changed: readonly ChangedFile[],
  established: readonly DialectMarker[],
): DialectMarker[] {
  const known = new Set<Dialect>(established.map((m) => m.dialect));
  for (const c of changed) {
    for (const m of findDialectMarkers(c.before, c.file)) known.add(m.dialect);
  }
  const out: DialectMarker[] = [];
  for (const c of changed) {
    const before = new Set(
      findDialectMarkers(c.before, c.file).map((m) => `${m.feature}|${m.detail}`),
    );
    for (const m of findDialectMarkers(c.after, c.file)) {
      if (known.has(m.dialect)) continue;
      // a construct that merely MOVED lines is not an introduction.
      if (before.has(`${m.feature}|${m.detail}`)) continue;
      out.push(m);
    }
  }
  return out;
}

/** A `.tf`/`.tofu` pair one of the two binaries ignores wholesale. */
export interface ShadowPair {
  /** the `*.tofu` file — invisible to Terraform. */
  tofu: string;
  /** the same-basename `*.tf` file — ignored by OpenTofu, which prefers `.tofu`. */
  tf: string;
}

/**
 * Same-directory, same-basename `.tf`/`.tofu` pairs. Whichever binary runs, one
 * of the two is dead — so an edit to the wrong one changes nothing and still
 * passes review. JSON variants pair on the same key, since the loading rule is
 * about the base name, not the syntax.
 */
export function findShadowPairs(paths: readonly string[]): ShadowPair[] {
  const tofuByKey = new Map<string, string>();
  for (const p of paths) {
    if (p.endsWith(".tofu") || p.endsWith(".tofu.json")) tofuByKey.set(shadowKey(p), p);
  }
  const out: ShadowPair[] = [];
  for (const p of paths) {
    if (!p.endsWith(".tf") && !p.endsWith(".tf.json")) continue;
    const tofu = tofuByKey.get(shadowKey(p));
    if (tofu) out.push({ tofu, tf: p });
  }
  return out.sort((a, b) => (a.tf < b.tf ? -1 : 1));
}

/** Whether `binary` loads `path` at all, given the tree's shadow pairs. */
function loadedBy(binary: Dialect, path: string, shadowedTf: ReadonlySet<string>): boolean {
  if (path.endsWith(".tofu") || path.endsWith(".tofu.json")) return binary === "opentofu";
  if (path.endsWith(".tf") || path.endsWith(".tf.json")) {
    return binary === "terraform" || !shadowedTf.has(path);
  }
  return false;
}

export interface DialectReport {
  markers: DialectMarker[];
  shadowPairs: ShadowPair[];
  /** markers a binary cannot parse, sitting inside the files it actually loads. */
  conflicts: { binary: Dialect; marker: DialectMarker }[];
}

/** Cap on emitted conflict findings. A repo mid-migration can carry hundreds of
 *  the same marker; the first few make the point and the rest are a wall. */
const MAX_CONFLICTS = 20;

/** Analyse a whole tree: `[repo-relative POSIX path, text]` pairs. Pure. */
export function analyseDialect(files: readonly SourceFile[]): DialectReport {
  const paths = files.map((f) => f.path);
  const shadowPairs = findShadowPairs(paths);
  const shadowedTf = new Set(shadowPairs.map((s) => s.tf));

  const markers: DialectMarker[] = [];
  for (const { path, hcl } of files) markers.push(...findDialectMarkers(hcl, path));

  const conflicts: { binary: Dialect; marker: DialectMarker }[] = [];
  for (const marker of markers) {
    const cannotParse = OTHER[marker.dialect];
    if (loadedBy(cannotParse, marker.file, shadowedTf))
      conflicts.push({ binary: cannotParse, marker });
  }
  return { markers, shadowPairs, conflicts };
}

/**
 * The native concerns for a tree.
 *
 * `cross-dialect-syntax` fires ONLY when both binaries are excluded — when the
 * Terraform-visible files use OpenTofu-exclusive syntax *and* the
 * OpenTofu-visible files use Terraform-exclusive syntax. Nothing can apply that
 * tree, whoever runs it, which is why the rule can claim a verdict at all.
 *
 * One-sided exclusion is deliberately silent, and this is the whole judgement
 * call of the rule. A repo full of `.tf` files using `terraform { encryption }`
 * excludes Terraform — and is simply a normal OpenTofu repo, since OpenTofu
 * reads `.tf` natively and `.tofu` is optional. Reporting it would tell a happy
 * OpenTofu user that the binary they do not use cannot parse the code they
 * meant to write. The symmetric case (Terraform 1.14 actions in a plain
 * Terraform repo) is the same. Both are the runner guess this module refuses to
 * make; the introduction guard in {@link foreignDialectIntroductions} covers
 * what we would otherwise emit into them.
 */
export function scanDialect(files: readonly SourceFile[]): Concern[] {
  const { shadowPairs, conflicts } = analyseDialect(files);
  const concerns: Concern[] = [];

  const excluded = new Set(conflicts.map((c) => c.binary));
  const bothExcluded = excluded.has("terraform") && excluded.has("opentofu");

  for (const { binary, marker } of bothExcluded ? conflicts.slice(0, MAX_CONFLICTS) : []) {
    concerns.push(
      buildConcern({
        source: NATIVE_SOURCE,
        rule: CROSS_DIALECT_SYNTAX,
        file: marker.file,
        line: marker.line,
        severity: BAND_SEVERITY.verified,
        category: "correctness",
        evidence:
          `${marker.detail} is exclusive to ${marker.dialect === "opentofu" ? "OpenTofu" : "Terraform"}, ` +
          `and this file is loaded by ${BINARY[binary]}. This tree also contains syntax the other ` +
          "binary cannot parse, so NEITHER `terraform` nor `tofu` can apply it as written",
        remediation_hint:
          "Commit to one binary, or shadow the files: a same-basename `.tofu` beside a `.tf` is loaded " +
          "by OpenTofu instead of the `.tf`, and is invisible to Terraform — the documented way to ship " +
          "one module both can apply. Do NOT simply delete the construct: " +
          `${marker.feature} exists because someone needed it.`,
      }),
    );
  }

  for (const pair of shadowPairs) {
    concerns.push(
      buildConcern({
        source: NATIVE_SOURCE,
        rule: SHADOWED_CONFIGURATION_FILE,
        file: pair.tf,
        line: null,
        severity: BAND_SEVERITY.advisory,
        category: "correctness",
        evidence:
          `\`${pair.tf}\` and \`${pair.tofu}\` share a base name. OpenTofu loads the \`.tofu\` and ` +
          `ignores the \`.tf\` entirely; Terraform never reads \`.tofu\` at all. Whichever binary runs, ` +
          "one of these two files contributes nothing",
        remediation_hint:
          "If this pair is intentional — the documented way to ship a module both binaries can apply — " +
          "nothing needs fixing, but keep the two in step: a change made in only one of them silently " +
          "applies to only one binary. If it is not intentional, delete the file the runner ignores.",
      }),
    );
  }

  return concerns;
}
