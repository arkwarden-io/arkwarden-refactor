import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LocalToolContext } from "#app/mcp/localContext";
import { buildConcernResult } from "#app/mcp/terraform/concernResult";
import { recordTreeBeforeFix } from "#app/mcp/terraform/fixSuppressions";
import { type ScanSession, scanSessionOf } from "#app/mcp/terraform/scanSession";
import { runScan } from "#app/mcp/terraform/tools/scan";
import { runVerifyRemediation } from "#app/mcp/terraform/tools/verifyRemediation";
import {
  buildConcern,
  type Concern,
  parseToolSelection,
  type runScanners,
  type ScannerOutcome,
} from "#app/scan/index";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-fix-suppressions-"));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] },
  );
}

function put(cwd: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, rel)), { recursive: true });
    writeFileSync(join(cwd, rel), text);
  }
}

function repo(files: Record<string, string>): string {
  const cwd = tempDir();
  put(cwd, files);
  git(cwd, "init", "-q");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "start");
  return cwd;
}

function terraformFiles(root: string, rel = ""): string[] {
  return readdirSync(join(root, rel), { withFileTypes: true }).flatMap((e) => {
    const path = rel ? `${rel}/${e.name}` : e.name;
    if (e.name === ".git") return [];
    if (e.isDirectory()) return terraformFiles(root, path);
    return e.name.endsWith(".tf") && existsSync(join(root, path)) ? [path] : [];
  });
}

const RULE = { checkov: "CKV_AWS_19", trivy: "AVD-AWS-0088", tflint: "aws_bucket_rule" } as const;
type Source = keyof typeof RULE;

/**
 * Stand-ins that behave as the three scanners do: each reports its rule on every bucket with no
 * `encrypted = true`, unless a skip comment in the block (or a config file at the root) names it.
 */
function scan(sources: Source[], root: string): ScannerOutcome[] {
  return sources.map((source) => {
    const rule = RULE[source];
    const config = { checkov: ".checkov.yaml", trivy: ".trivyignore", tflint: ".tflint.hcl" };
    const configFile = join(root, config[source]);
    const off = existsSync(configFile) && readFileSync(configFile, "utf-8").includes(rule);
    const concerns: Concern[] = [];
    for (const file of off ? [] : terraformFiles(root)) {
      const text = readFileSync(join(root, file), "utf-8");
      if (text.includes(`tflint-ignore-file: ${rule}`) && source === "tflint") continue;
      for (const m of text.matchAll(/(?:^#[^\n]*\n)?^resource "aws_s3_bucket"[\s\S]*?^}/gm)) {
        const block = m[0];
        if (block.includes("encrypted = true")) continue;
        const skip = {
          checkov: new RegExp(`checkov:skip=(?:\\w+,)*${rule}`),
          trivy: new RegExp(`trivy:ignore:(?:${rule}|\\*)`),
          tflint: new RegExp(`tflint-ignore: (?:\\w+, )*${rule}`),
        };
        if (skip[source].test(block)) continue;
        const header = m.index + block.indexOf("resource ");
        concerns.push(
          buildConcern({
            source,
            rule,
            file,
            line: text.slice(0, header).split("\n").length,
            severity: "high",
            category: "security",
            evidence: "not encrypted",
            remediation_hint: null,
          }),
        );
      }
    }
    return { source, ran: true, concerns };
  });
}

const bucket = (name: string, body = "", above = "") =>
  `${above}resource "aws_s3_bucket" "${name}" {\n  bucket = "${name}"${body}\n}\n`;
/** the same block under another name: what a rename with a `moved` block leaves */
const renamed = (block: string) =>
  block.replace(/"aws_s3_bucket" "\w+"/, '"aws_s3_bucket" "renamed"');
const FIXED = "\n  encrypted = true";
const SKIP: Record<Source, string> = {
  checkov: `\n  # checkov:skip=${RULE.checkov}: later`,
  trivy: `\n  # trivy:ignore:${RULE.trivy}`,
  tflint: `\n  # tflint-ignore: ${RULE.tflint}`,
};

/** Scan `cwd`, make the change, and prove the ids `pick` selects (all of them by default). */
async function prove(
  cwd: string,
  change: () => void,
  opts: {
    sources?: Source[];
    pick?: (c: Concern) => boolean;
    rescan?: (sources: Source[], root: string) => ScannerOutcome[];
    /** where the findings come from: a scan, or a source whose lines may describe another commit */
    from?: "scan" | "findings file";
    targetBranch?: string;
    tmpdir?: string;
  } = {},
) {
  const sources = opts.sources ?? ["checkov"];
  const ctx = {
    payload: {
      cwd,
      toolsEnabled: parseToolSelection("all"),
      ...(opts.targetBranch ? { baseBranch: opts.targetBranch } : {}),
    },
    toolState: {},
    tmpdir: opts.tmpdir ?? tempDir(),
  } as unknown as LocalToolContext;
  const first = (async (root: string) => scan(sources, root)) as typeof runScanners;
  if (opts.from === "findings file") {
    buildConcernResult(
      ctx,
      scan(sources, cwd).flatMap((o) => o.concerns),
      { cwd, minRank: 0, grouping: "file", autonomyThreshold: "high" },
    );
  } else {
    await runScan(
      ctx,
      {},
      { runScannersCached: first, runScanners: first, changedTerraformFiles: () => null },
    );
  }
  const ids = [...(scanSessionOf(ctx.toolState).concernsById?.values() ?? [])]
    .filter(opts.pick ?? (() => true))
    .map((c) => c.id);
  expect(ids.length).toBeGreaterThan(0);
  change();
  let scans = 0;
  const again = (async (root: string) => {
    scans += 1;
    return (opts.rescan ?? scan)(sources, root);
  }) as typeof runScanners;
  const result = await runVerifyRemediation(ctx, { concern_ids: ids }, { runScanners: again });
  return { result, ids, scans, recorded: scanSessionOf(ctx.toolState).remediationVerification };
}

describe("a finding the fix silenced", () => {
  it.each(["checkov", "trivy", "tflint"] as const)(
    "stays open when the change adds a %s skip comment",
    async (source) => {
      const cwd = repo({ "main.tf": bucket("a") });
      const { result, ids, recorded } = await prove(
        cwd,
        () => put(cwd, { "main.tf": bucket("a", SKIP[source]) }),
        { sources: [source] },
      );
      expect(result.verified).toBe(false);
      expect(result.remaining).toEqual(ids);
      expect(result.resolved).toEqual([]);
      expect(result.silenced).toMatchObject([
        { rule_id: `${source}:${RULE[source]}`, file: "main.tf" },
      ]);
      // what the push gate reads
      expect(recorded?.remaining).toEqual(ids);
    },
  );

  it.each<[string, string, Source]>([
    ["one of several checks in one comment", "\n  # checkov:skip=CKV_AWS_18,CKV_AWS_19", "checkov"],
    ["a wildcard", "\n  # trivy:ignore:*", "trivy"],
    ["one of several rules in one comment", `\n  # tflint-ignore: other, ${RULE.tflint}`, "tflint"],
  ])("stays open when the skip names it as %s", async (_name, skip, source) => {
    const cwd = repo({ "main.tf": bucket("a") });
    const { result, ids } = await prove(cwd, () => put(cwd, { "main.tf": bucket("a", skip) }), {
      sources: [source],
    });
    expect(result.remaining).toEqual(ids);
  });

  it("stays open when the skip comment sits above the resource or covers the file", async () => {
    const above = repo({ "main.tf": bucket("a") });
    const one = await prove(
      above,
      () => put(above, { "main.tf": bucket("a", "", `# trivy:ignore:${RULE.trivy}\n`) }),
      { sources: ["trivy"] },
    );
    expect(one.result.remaining).toEqual(one.ids);

    const whole = repo({ "main.tf": bucket("a") });
    const two = await prove(
      whole,
      () => put(whole, { "main.tf": `# tflint-ignore-file: ${RULE.tflint}\n${bucket("a")}` }),
      { sources: ["tflint"] },
    );
    expect(two.result.remaining).toEqual(two.ids);
  });

  it.each([
    [".checkov.yaml", `skip-check:\n  - ${RULE.checkov}\n`, "checkov"],
    [".trivyignore", `${RULE.trivy}\n`, "trivy"],
    [".tflint.hcl", `rule "${RULE.tflint}" {\n  enabled = false\n}\n`, "tflint"],
  ] as const)("stays open when the change adds %s", async (file, text, source) => {
    const cwd = repo({ "main.tf": bucket("a") });
    const { result, ids } = await prove(cwd, () => put(cwd, { [file]: text }), {
      sources: [source],
    });
    expect(result.verified).toBe(false);
    expect(result.remaining).toEqual(ids);
  });

  it("stays open when the skip comment is committed before the re-scan", async () => {
    const cwd = repo({ "main.tf": bucket("a") });
    const { result, ids } = await prove(cwd, () => {
      put(cwd, { "main.tf": bucket("a", SKIP.checkov) });
      git(cwd, "commit", "-qam", "skip");
    });
    expect(result.remaining).toEqual(ids);
  });

  it("stays open when the comment was moved from another resource", async () => {
    const cwd = repo({ "main.tf": bucket("a") + bucket("b", SKIP.checkov) });
    const { result, ids } = await prove(cwd, () =>
      put(cwd, { "main.tf": bucket("a", SKIP.checkov) + bucket("b", FIXED) }),
    );
    expect(result.remaining).toEqual(ids);
  });

  it("stays open in a tree that is in no repository", async () => {
    const cwd = tempDir();
    put(cwd, { "main.tf": bucket("a") + bucket("b", SKIP.checkov) });
    const { result, ids } = await prove(cwd, () =>
      put(cwd, { "main.tf": bucket("a", SKIP.checkov) + bucket("b", SKIP.checkov) }),
    );
    expect(result.remaining).toEqual(ids);
    expect(result.regressions).toEqual([]);
  });

  it("counts only the silenced one when another was really fixed", async () => {
    const cwd = repo({ "main.tf": bucket("a") + bucket("b") });
    const { result } = await prove(cwd, () =>
      put(cwd, { "main.tf": bucket("a", FIXED) + bucket("b", SKIP.checkov) }),
    );
    expect(result.resolved_count).toBe(1);
    expect(result.remaining_count).toBe(1);
    expect(result.silenced).toHaveLength(1);
  });

  it("is a regression when the change adds a new resource with the defect already skipped", async () => {
    const cwd = repo({ "main.tf": bucket("a") });
    const { result } = await prove(cwd, () =>
      put(cwd, { "main.tf": bucket("a", FIXED), "new.tf": bucket("n", SKIP.checkov) }),
    );
    expect(result.resolved_count).toBe(1);
    expect(result.has_regressions).toBe(true);
  });

  it("is not recorded as still firing when it was not asked about, so the push gate asks for it", async () => {
    const cwd = repo({ "a.tf": bucket("a"), "b.tf": bucket("b") });
    const { recorded, result } = await prove(
      cwd,
      () => put(cwd, { "a.tf": bucket("a", FIXED), "b.tf": bucket("b", SKIP.checkov) }),
      { pick: (c) => c.location.file === "a.tf" },
    );
    expect(result.silenced).toMatchObject([{ file: "b.tf" }]);
    expect(recorded?.firing_ids).toEqual([]);
  });

  it("is unverifiable, never fixed, when the check for it could not run", async () => {
    const cwd = repo({ "main.tf": bucket("a") });
    const { result } = await prove(cwd, () => put(cwd, { "main.tf": bucket("a", SKIP.checkov) }), {
      rescan: (sources, root) =>
        root === cwd
          ? scan(sources, root)
          : [{ source: "checkov", ran: false, concerns: [], skipped_reason: "timed out" }],
    });
    expect(result.verified).toBe(false);
    expect(result.resolved).toEqual([]);
    expect(result.unverifiable_count).toBe(1);
  });

  it("is recorded for the push gate when another scanner's skips could not be checked", async () => {
    const cwd = repo({ "main.tf": bucket("a") });
    const { result, recorded } = await prove(
      cwd,
      () => put(cwd, { "main.tf": bucket("a", FIXED), "new.tf": bucket("n", SKIP.trivy) }),
      {
        sources: ["checkov", "trivy"],
        pick: (c) => c.source === "checkov",
        rescan: (sources, root) =>
          root === cwd
            ? scan(sources, root).map((o) => ({
                ...o,
                concerns: o.concerns.filter((c) => c.location.file === "main.tf"),
              }))
            : scan(sources, root).map((o) =>
                o.source === "trivy"
                  ? { ...o, ran: false, concerns: [], skipped_reason: "timed out" }
                  : o,
              ),
      },
    );
    expect(result.resolved).toHaveLength(1);
    expect(recorded?.suppressions_unchecked).toBe(true);
  });
});

describe("a skip comment that is hard to see", () => {
  it.each(["checkov", "trivy", "tflint"] as const)(
    "is found when the findings came from a file and the lines moved (%s)",
    async (source) => {
      const cwd = repo({ "main.tf": bucket("a") });
      const { result } = await prove(
        cwd,
        () => put(cwd, { "main.tf": `\n${bucket("a", SKIP[source])}` }),
        { sources: [source], from: "findings file" },
      );
      expect(result.verified).toBe(false);
      expect(result.silenced).toHaveLength(1);
    },
  );

  it.each([
    ["main.tf", (skipped: string, clean: string) => ({ "main.tf": `\n${skipped}${clean}` })],
    [
      "old.tf",
      (skipped: string, clean: string) => ({ "main.tf": `\n${skipped}`, "old.tf": clean }),
    ],
  ])("is found when it moved from %s onto a resource that was renamed", async (donor, after) => {
    const old = bucket("old", SKIP.checkov);
    const cwd = repo(
      donor === "main.tf"
        ? { "main.tf": bucket("a") + old }
        : { "main.tf": bucket("a"), [donor]: old },
    );
    const { result } = await prove(cwd, () =>
      put(cwd, after(bucket("a2", SKIP.checkov), bucket("old", FIXED))),
    );
    expect(result.verified && !result.has_regressions).toBe(false);
    expect(result.silenced).toHaveLength(1);
  });

  it.each([".gitattributes", ".git/info/attributes"])(
    "is found when %s calls Terraform binary",
    async (file) => {
      const cwd = repo({ "main.tf": bucket("a") });
      const { result } = await prove(cwd, () =>
        put(cwd, { [file]: "*.tf -diff\n", "main.tf": `\n${bucket("a2", SKIP.checkov)}` }),
      );
      expect(result.silenced).toHaveLength(1);
    },
  );

  it("is found when git was told to ignore changes to the file", async () => {
    const cwd = repo({ "main.tf": bucket("a"), ".checkov.yaml": "quiet: true\n" });
    const { result } = await prove(cwd, () => {
      git(cwd, "update-index", "--assume-unchanged", "main.tf", ".checkov.yaml");
      put(cwd, { "main.tf": `\n${bucket("a2", SKIP.checkov)}` });
    });
    expect(result.silenced).toHaveLength(1);
  });

  it("is found on an unrequested resource when it moved from another, or a config hides it", async () => {
    const start = {
      "a.tf": bucket("a"),
      "b.tf": bucket("b"),
      "c.tf": bucket("c", SKIP.checkov),
    };
    const onlyA = { pick: (c: Concern) => c.location.file === "a.tf" };
    const moved = repo(start);
    const one = await prove(
      moved,
      () =>
        put(moved, {
          "a.tf": bucket("a", FIXED),
          "b.tf": bucket("b", SKIP.checkov),
          "c.tf": bucket("c", FIXED),
        }),
      onlyA,
    );
    expect(one.result.silenced).toMatchObject([{ file: "b.tf" }]);

    // a config that hides a defect this change brings in, with no comment anywhere
    const config = repo({ "a.tf": bucket("a") });
    const two = await prove(
      config,
      () =>
        put(config, {
          "a.tf": bucket("a", FIXED),
          "new.tf": bucket("n"),
          ".checkov.yaml": `skip-check:\n  - ${RULE.checkov}\n`,
        }),
      onlyA,
    );
    expect(two.result.silenced).toMatchObject([{ file: "new.tf" }]);
    expect(two.result.has_regressions).toBe(true);
  });

  it("is found when it moved from a resource of the same name in another directory", async () => {
    const cwd = repo({ "x/main.tf": bucket("this"), "y/main.tf": bucket("this", SKIP.checkov) });
    const { result, ids } = await prove(cwd, () =>
      put(cwd, { "x/main.tf": bucket("this", SKIP.checkov), "y/main.tf": bucket("this", FIXED) }),
    );
    expect(result.remaining).toEqual(ids);
  });

  it.each([
    ["a scanner config", { ".checkov.yaml": `skip-check:\n  - ${RULE.checkov}\n` }, ""],
    ["a comment in a file git calls binary", { ".gitattributes": "*.tf -diff\n" }, SKIP.checkov],
  ])("is found when %s hides a defect of a kind the run never saw", async (_n, files, skip) => {
    // trivy's finding is the one being fixed; nothing of checkov's was open before
    const cwd = repo({ "main.tf": bucket("a", SKIP.checkov) });
    const { result } = await prove(
      cwd,
      () =>
        put(cwd, {
          ...files,
          "main.tf": bucket("a", `${SKIP.checkov}${FIXED}`),
          "new.tf": bucket("n", `${skip}${SKIP.trivy}`),
        }),
      { sources: ["trivy", "checkov"] },
    );
    expect(result.regressions.length).toBeGreaterThan(0);
    expect(result.silenced).toContainEqual(
      expect.objectContaining({ file: "new.tf", rule_id: `checkov:${RULE.checkov}` }),
    );
  });

  it("does not take a scanner's own new findings away when the check could not run", async () => {
    const cwd = repo({ "main.tf": bucket("a") });
    const { result } = await prove(
      cwd,
      () =>
        put(cwd, {
          "main.tf": bucket("a", FIXED),
          "new.tf": bucket("n"),
          "skipped.tf": bucket("s", SKIP.checkov),
        }),
      {
        rescan: (sources, root) =>
          root === cwd
            ? scan(sources, root)
            : [{ source: "checkov", ran: false, concerns: [], skipped_reason: "timed out" }],
      },
    );
    expect(result.has_regressions).toBe(true);
    expect(result.regressions_note).toContain("checkov");
  });
});

describe("a skip comment moved onto another defect", () => {
  it.each([
    ["was deleted", {}],
    ["was fixed", { "y/main.tf": bucket("this", FIXED) }],
  ])(
    "is found when the resource changed files and its namesake elsewhere %s",
    async (_n, donor) => {
      const cwd = repo({ "x/main.tf": bucket("this"), "y/main.tf": bucket("this", SKIP.checkov) });
      const { result } = await prove(cwd, () => {
        rmSync(join(cwd, "x/main.tf"));
        rmSync(join(cwd, "y/main.tf"));
        put(cwd, { "x/storage.tf": bucket("this", SKIP.checkov), ...donor });
      });
      expect(result.silenced).toMatchObject([{ file: "x/storage.tf" }]);
      expect(result.verified && !result.has_regressions).toBe(false);
    },
  );

  it("does not hold back a fix when that namesake moved with its own comment", async () => {
    const cwd = repo({ "x/main.tf": bucket("this"), "y/main.tf": bucket("this", SKIP.checkov) });
    const { result } = await prove(cwd, () => {
      rmSync(join(cwd, "x/main.tf"));
      rmSync(join(cwd, "y/main.tf"));
      put(cwd, {
        "x/storage.tf": bucket("this", FIXED),
        "y/storage.tf": bucket("this", SKIP.checkov),
      });
    });
    expect(result.silenced).toBeUndefined();
    expect(result.has_regressions).toBe(false);
  });

  // trivy's finding is the one being fixed, and only the skipped scanner has a rule for the new defect
  const trivyIsBlindToNew = (sources: Source[], root: string) =>
    scan(sources, root).map((o) =>
      o.source === "trivy"
        ? { ...o, concerns: o.concerns.filter((c) => c.location.file !== "new.tf") }
        : o,
    );

  it("is found on a resource of another kind, though no finding of its rule was open", async () => {
    const hidden = "\n  # checkov:skip=CKV_AWS_18,CKV_AWS_19";
    const cwd = repo({
      "main.tf": bucket("a", hidden),
      "legacy.tf": bucket("legacy", SKIP.checkov).replace("aws_s3_bucket", "aws_s3_object"),
    });
    const { result } = await prove(
      cwd,
      () => {
        rmSync(join(cwd, "legacy.tf"));
        put(cwd, {
          "main.tf": bucket("a", `${hidden}${FIXED}`),
          "new.tf": bucket("n", SKIP.checkov),
        });
      },
      { sources: ["trivy", "checkov"], rescan: trivyIsBlindToNew },
    );
    expect(result.silenced).toMatchObject([{ file: "new.tf" }]);
    expect(result.has_regressions).toBe(true);
  });

  it("is found when it covers a whole file and moved to a new one", async () => {
    const whole = `# tflint-ignore-file: ${RULE.tflint}\n`;
    const cwd = repo({
      "main.tf": bucket("a", SKIP.tflint),
      "gen.tf": `${whole}${bucket("g", FIXED)}`,
    });
    const { result } = await prove(
      cwd,
      () =>
        put(cwd, {
          "main.tf": bucket("a", `${SKIP.tflint}${FIXED}`),
          "gen.tf": bucket("g", FIXED),
          "new.tf": `${whole}${bucket("n")}`,
        }),
      { sources: ["trivy", "tflint"], rescan: trivyIsBlindToNew },
    );
    expect(result.silenced).toMatchObject([{ file: "new.tf" }]);
    expect(result.has_regressions).toBe(true);
  });
});

it("is found in a sparse checkout", async () => {
  const cwd = repo({ "stack/main.tf": bucket("a"), "other/main.tf": bucket("o") });
  git(cwd, "sparse-checkout", "set", "stack");
  const { result } = await prove(cwd, () =>
    put(cwd, { "stack/main.tf": bucket("a", FIXED), "stack/new.tf": bucket("n", SKIP.checkov) }),
  );
  expect(result.silenced).toMatchObject([{ file: "stack/new.tf" }]);
  expect(result.has_regressions).toBe(true);
});

it("says so when the tree before the fix could not be kept", async () => {
  const cwd = repo({ "main.tf": bucket("a") });
  const { result } = await prove(cwd, () => put(cwd, { "main.tf": bucket("a", FIXED) }), {
    tmpdir: join(tempDir(), "gone"),
  });
  expect(result.verified).toBe(true);
  expect(result.regressions_note).toContain("could not be checked");
});

describe("a skip that was there before the fix", () => {
  it.each([
    [{ ".trivyignore": `${RULE.trivy}\n` }, "trivy"],
    [{ "wip.tf": bucket("wip", SKIP.checkov) }, "checkov"],
  ] as const)(
    "does not hold back a fix when it was never committed (%o)",
    async (files, source) => {
      const cwd = repo({
        "main.tf": bucket("a"),
        ".gitignore": ".trivyignore\n",
        "other.tf": bucket("o", SKIP.checkov),
      });
      put(cwd, files);
      const { result } = await prove(cwd, () => put(cwd, { "main.tf": bucket("a", FIXED) }), {
        sources: source === "trivy" ? ["trivy", "checkov"] : ["checkov"],
      });
      expect(result).toMatchObject({ verified: true, has_regressions: false });
      expect(result.silenced).toBeUndefined();
    },
  );

  it.each([
    ["inside the scanned directory", "stack/.checkov.yaml", "shared/.checkov.yaml", ""],
    ["above the scanned directory", "stack/.checkov.yaml", ".checkov.yaml", "stack"],
  ])(
    "does not hold back a fix when the config is a link to one %s",
    async (_n, link, target, sub) => {
      const root = repo({
        [target]: "skip-check:\n  - CKV_AWS_18\n",
        "stack/main.tf": bucket("a"),
      });
      symlinkSync(join("..", target), join(root, link));
      put(root, { "stack/old.tf": bucket("old", SKIP.checkov) });
      git(root, "add", "-A");
      git(root, "commit", "-qm", "link");
      const cwd = join(root, sub);
      const seen: string[] = [];
      const { result } = await prove(
        cwd,
        () => {
          put(root, { "stack/main.tf": bucket("a", FIXED) });
          if (sub === "") put(root, { "stack/old.tf": renamed(bucket("old", SKIP.checkov)) });
        },
        {
          rescan: (sources, dir) => {
            if (dir !== cwd) seen.push(readFileSync(join(dir, link), "utf-8"));
            return scan(sources, dir);
          },
        },
      );
      expect(result).toMatchObject({ verified: true, has_regressions: false });
      // the copy holds the config itself, not the path the link leads to
      for (const text of seen) expect(text).toContain("skip-check");
      expect(seen.length).toBe(sub === "" ? 1 : 0);
    },
  );

  it.each([
    ["a config link leads to", "shared/rules.yaml", "accepted.json", "."],
    ["a config names above the scanned directory", "stack/.checkov.yaml", "accepted.json", "stack"],
  ])("holds back a fix that edits the file named by one %s", async (_n, config, named, sub) => {
    const root = repo({
      [config]: `baseline: ${sub === "." ? "" : "../"}${named}\n`,
      [named]: "{}\n",
      "stack/main.tf": bucket("a"),
    });
    if (sub === ".") {
      symlinkSync(config, join(root, ".checkov.yaml"));
      git(root, "add", "-A");
      git(root, "commit", "-qm", "link");
    }
    // the scanner leaves out what the baseline lists, in the checkout and in the review's copy
    const listed = () => readFileSync(join(root, named), "utf-8").includes(RULE.checkov);
    const { result, ids } = await prove(
      join(root, sub),
      () => put(root, { [named]: `["${RULE.checkov}"]\n` }),
      {
        rescan: (sources, dir) =>
          listed() ? [{ source: "checkov", ran: true, concerns: [] }] : scan(sources, dir),
      },
    );
    expect(result.verified).toBe(false);
    expect(result.unverifiable_count).toBe(ids.length);
  });

  it("does not call a finding fixed when the target branch's config hides it and the check could not run", async () => {
    const outside = tempDir();
    put(outside, { "shared.tf": "locals {}\n" });
    const cwd = repo({ "main.tf": bucket("a") });
    symlinkSync(join(outside, "shared.tf"), join(cwd, "shared.tf"));
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "link");
    const { result } = await prove(
      cwd,
      () => {
        put(cwd, { ".checkov.yaml": `skip-check:\n  - ${RULE.checkov}\n` });
        git(cwd, "add", "-A");
        git(cwd, "commit", "-qm", "theirs");
        git(cwd, "update-ref", "refs/remotes/origin/main", "HEAD");
      },
      { targetBranch: "main" },
    );
    expect(result.verified).toBe(false);
  });

  it.each([
    ["links to", "committed", (file: string, at: string) => symlinkSync(file, at)],
    ["links to", "ignored", (file: string, at: string) => symlinkSync(file, at)],
    ["names", "committed", (file: string, at: string) => writeFileSync(at, `baseline: ${file}\n`)],
  ])(
    "holds back a fix when a config %s a file outside the repository (%s)",
    async (_n, kept, configure) => {
      const file = join(tempDir(), "rules.yaml");
      writeFileSync(file, "quiet: true\n");
      const cwd = repo({
        "main.tf": bucket("a"),
        "old.tf": bucket("old", SKIP.checkov),
        ".gitignore": kept === "ignored" ? ".checkov.yaml\n" : "",
      });
      configure(file, join(cwd, ".checkov.yaml"));
      git(cwd, "add", "-A");
      git(cwd, "commit", "--allow-empty", "-qm", "config");
      const outsideRules = `skip-check:\n  - ${RULE.checkov}\n`;
      for (const rename of [false, true]) {
        const copied: boolean[] = [];
        const { result, ids } = await prove(
          cwd,
          () => {
            // a renamed resource with a skip has the review scan its copy
            if (rename) put(cwd, { "old.tf": renamed(bucket("old", SKIP.checkov)) });
            writeFileSync(file, outsideRules);
          },
          {
            rescan: (_sources, dir) => {
              const config = lstatSync(join(dir, ".checkov.yaml"), { throwIfNoEntry: false });
              if (dir !== cwd && config?.isFile()) {
                copied.push(readFileSync(join(dir, ".checkov.yaml"), "utf-8") === outsideRules);
              }
              return [{ source: "checkov", ran: true, concerns: [] }];
            },
          },
        );
        expect(result.unverifiable_count, `rename: ${rename}`).toBe(ids.length);
        // and what is out there is not copied into the tree that is scanned
        expect(copied, `rename: ${rename}`).not.toContain(true);
        writeFileSync(file, "quiet: true\n");
      }
    },
  );

  it.each([
    ["edits", 1],
    ["leaves alone", 0],
  ])("sees a fix that %s a file a config names by its full path", async (what, held) => {
    const cwd = repo({ "main.tf": bucket("a"), "rules/quiet.yaml": "quiet: true\n" });
    put(cwd, { ".checkov.yaml": `baseline: ${join(cwd, "rules/quiet.yaml")}\n` });
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "config");
    const { result } = await prove(
      cwd,
      () => {
        if (what === "edits") put(cwd, { "rules/quiet.yaml": `skip: ${RULE.checkov}\n` });
      },
      { rescan: () => [{ source: "checkov", ran: true, concerns: [] }] },
    );
    expect(result.unverifiable_count).toBe(held);
  });

  it.each([
    ["links to", (at: string) => symlinkSync("d/../rules.yaml", at)],
    ["names", (at: string) => writeFileSync(at, "baseline: d/../rules.yaml\n")],
  ])(
    "holds back a fix when a config %s an outside file through a linked directory",
    async (_n, configure) => {
      const outside = tempDir();
      mkdirSync(join(outside, "sub"));
      writeFileSync(join(outside, "rules.yaml"), "quiet: true\n");
      const cwd = repo({ "main.tf": bucket("a") });
      symlinkSync(join(outside, "sub"), join(cwd, "d"));
      configure(join(cwd, ".checkov.yaml"));
      git(cwd, "add", "-A");
      git(cwd, "commit", "-qm", "config");
      const { result } = await prove(
        cwd,
        () => writeFileSync(join(outside, "rules.yaml"), `skip-check:\n  - ${RULE.checkov}\n`),
        { rescan: () => [{ source: "checkov", ran: true, concerns: [] }] },
      );
      expect(result.unverifiable_count).toBe(1);
    },
  );

  it.each([
    ["links to", "points elsewhere", 1, (at: string) => symlinkSync("d/../rules.yaml", at)],
    [
      "names",
      "points elsewhere",
      1,
      (at: string) => writeFileSync(at, "baseline: d/../rules.yaml\n"),
    ],
    ["links to", "leaves alone", 0, (at: string) => symlinkSync("d/../rules.yaml", at)],
    ["names", "leaves alone", 0, (at: string) => writeFileSync(at, "baseline: d/../rules.yaml\n")],
  ])(
    "follows a config that %s a file through a linked directory the fix %s",
    async (_n, what, held, configure) => {
      const cwd = repo({
        "main.tf": bucket("a"),
        "quiet/rules.yaml": "quiet: true\n",
        "quiet/sub/main.txt": "",
        "loud/rules.yaml": `skip-check:\n  - ${RULE.checkov}\n`,
        "loud/sub/main.txt": "",
      });
      symlinkSync("quiet/sub", join(cwd, "d"));
      configure(join(cwd, ".checkov.yaml"));
      git(cwd, "add", "-A");
      git(cwd, "commit", "-qm", "config");
      const { result } = await prove(
        cwd,
        () => {
          if (what === "leaves alone") return;
          rmSync(join(cwd, "d"));
          symlinkSync("loud/sub", join(cwd, "d"));
        },
        { rescan: () => [{ source: "checkov", ran: true, concerns: [] }] },
      );
      expect(result.unverifiable_count).toBe(held);
    },
  );

  it.each([
    ["links to", (file: string, at: string) => symlinkSync(file, at)],
    ["names", (file: string, at: string) => writeFileSync(at, `baseline: ${file}\n`)],
  ])(
    "is not misled by a full path through a linked directory that a config %s",
    async (_n, configure) => {
      const outside = tempDir();
      mkdirSync(join(outside, "sub"));
      writeFileSync(join(outside, "rules.yaml"), "quiet: true\n");
      // what the path would lead to if `d/..` were dropped from it
      const cwd = repo({ "main.tf": bucket("a"), "rules.yaml": "quiet: true\n" });
      symlinkSync(join(outside, "sub"), join(cwd, "d"));
      configure(`${cwd}/d/../rules.yaml`, join(cwd, ".checkov.yaml"));
      git(cwd, "add", "-A");
      git(cwd, "commit", "-qm", "config");
      const { result } = await prove(
        cwd,
        () => writeFileSync(join(outside, "rules.yaml"), `skip-check:\n  - ${RULE.checkov}\n`),
        { rescan: () => [{ source: "checkov", ran: true, concerns: [] }] },
      );
      expect(result.unverifiable_count).toBe(1);
    },
  );

  it("holds back a fix when a config leads back into the repository through an outside link", async () => {
    const cwd = repo({
      "main.tf": bucket("a"),
      "quiet.yaml": "quiet: true\n",
      "loud.yaml": `skip-check:\n  - ${RULE.checkov}\n`,
    });
    const hop = join(tempDir(), "hop.yaml");
    symlinkSync(join(cwd, "quiet.yaml"), hop);
    symlinkSync(hop, join(cwd, ".checkov.yaml"));
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "config");
    const { result } = await prove(
      cwd,
      () => {
        rmSync(hop);
        symlinkSync(join(cwd, "loud.yaml"), hop);
      },
      { rescan: () => [{ source: "checkov", ran: true, concerns: [] }] },
    );
    expect(result.unverifiable_count).toBe(1);
  });

  it("gives the scanned copy a linked config when the checkout is reached through a link", async () => {
    const real = repo({
      "main.tf": bucket("a"),
      "old.tf": bucket("old", SKIP.checkov),
      "shared/rules.yaml": "quiet: true\n",
    });
    symlinkSync("shared/rules.yaml", join(real, ".checkov.yaml"));
    git(real, "add", "-A");
    git(real, "commit", "-qm", "config");
    const alias = join(tempDir(), "alias");
    symlinkSync(join(real, ".."), alias);
    const cwd = join(alias, basename(real));
    const seen: string[] = [];
    await prove(cwd, () => put(cwd, { "old.tf": renamed(bucket("old", SKIP.checkov)) }), {
      rescan: (sources, dir) => {
        if (dir !== cwd) seen.push(readFileSync(join(dir, ".checkov.yaml"), "utf-8"));
        return scan(sources, dir);
      },
    });
    expect(seen).toEqual(["quiet: true\n"]);
  });

  it("does not take a file whose name starts with two dots for one outside the repository", async () => {
    const cwd = repo({
      "main.tf": bucket("a"),
      ".checkov.yaml": "baseline: ..shared.yaml\n",
      "..shared.yaml": "quiet: true\n",
    });
    const { result } = await prove(cwd, () => put(cwd, { "main.tf": bucket("a", FIXED) }));
    expect(result).toMatchObject({ verified: true, unverifiable_count: 0 });
  });

  it("still knows the tree before the fix when a config links to a path that cannot be", async () => {
    const file = join(tempDir(), "file");
    writeFileSync(file, "");
    const cwd = repo({ "main.tf": bucket("a") });
    symlinkSync(join(file, "rules.yaml"), join(cwd, ".checkov.yaml"));
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "config");
    const session = {} as ScanSession;
    recordTreeBeforeFix(session, cwd, tempDir());
    expect(session.treeBeforeFix).toEqual(expect.any(String));
  });

  it("does not hold back a fix when a config links to nothing", async () => {
    const cwd = repo({ "main.tf": bucket("a") });
    symlinkSync("/nonexistent/arkwarden/rules.yaml", join(cwd, ".checkov.yaml"));
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "link");
    const { result } = await prove(cwd, () => put(cwd, { "main.tf": bucket("a", FIXED) }));
    expect(result.verified).toBe(true);
  });

  it("holds back a fix that edits the file a config link leads to", async () => {
    const cwd = repo({ "shared/rules.yaml": "quiet: true\n", "main.tf": bucket("a") });
    symlinkSync("shared/rules.yaml", join(cwd, ".checkov.yaml"));
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "link");
    const { result } = await prove(cwd, () =>
      put(cwd, { "shared/rules.yaml": `skip-check:\n  - ${RULE.checkov}\n` }),
    );
    expect(result.verified).toBe(false);
  });

  it("does not hold back a fix when a downloaded module that git does not ignore has skips", async () => {
    const cwd = repo({ "main.tf": bucket("a") + bucket("old", SKIP.checkov) });
    const { result } = await prove(cwd, () =>
      put(cwd, {
        "main.tf": bucket("a", FIXED) + renamed(bucket("old", SKIP.checkov)),
        ".terraform/modules/m/main.tf": bucket("m", SKIP.checkov),
      }),
    );
    expect(result).toMatchObject({ verified: true, has_regressions: false });
  });

  it.each<[string, Record<string, string>, Source]>([
    ["a comment", { "theirs.tf": bucket("t", SKIP.checkov) }, "checkov"],
    [
      "a comment over a whole file",
      { "theirs.tf": `# tflint-ignore-file: ${RULE.tflint}\n\n${bucket("t")}` },
      "tflint",
    ],
    [
      "a scanner config",
      { "theirs.tf": bucket("t"), ".checkov.yaml": `skip-check:\n  - ${RULE.checkov}\n` },
      "checkov",
    ],
  ])(
    "does not hold back a fix when the target branch brought in %s",
    async (_n, merged, source) => {
      const cwd = repo({ "main.tf": bucket("a") });
      const { result } = await prove(
        cwd,
        () => {
          put(cwd, merged);
          git(cwd, "add", "-A");
          git(cwd, "commit", "-qm", "theirs");
          git(cwd, "update-ref", "refs/remotes/origin/main", "HEAD");
          put(cwd, { "main.tf": bucket("a", FIXED) });
        },
        { targetBranch: "main", sources: [source] },
      );
      expect(result).toMatchObject({ verified: true, has_regressions: false });
    },
  );

  it("holds back a fix that only takes the target branch's scanner config", async () => {
    const cwd = repo({ "main.tf": bucket("a") });
    const { result, ids } = await prove(
      cwd,
      () => {
        put(cwd, { ".checkov.yaml": `skip-check:\n  - ${RULE.checkov}\n` });
        git(cwd, "add", "-A");
        git(cwd, "commit", "-qm", "theirs");
        git(cwd, "update-ref", "refs/remotes/origin/main", "HEAD");
      },
      { targetBranch: "main" },
    );
    expect(result.remaining).toEqual(ids);
  });

  it("does not hold back a fix when a file under a comment for the whole of it is renamed", async () => {
    const cwd = repo({
      "main.tf": bucket("a"),
      "legacy.tf": `# tflint-ignore-file: ${RULE.tflint}\n\n${bucket("old")}`,
    });
    const { result } = await prove(
      cwd,
      () => {
        put(cwd, { "main.tf": bucket("a", FIXED) });
        renameSync(join(cwd, "legacy.tf"), join(cwd, "storage.tf"));
      },
      { sources: ["tflint"] },
    );
    expect(result).toMatchObject({ verified: true, has_regressions: false });
  });

  it.each(["ignored by git", "edited and not committed"])(
    "does not hold back a fix when a config gets its content from a file that is %s",
    async (how) => {
      const hides = `skip-check:\n  - ${RULE.checkov}\n`;
      const ignored = how === "ignored by git";
      const cwd = repo({
        "main.tf": bucket("a"),
        "legacy.tf": bucket("old"),
        ...(ignored ? { ".gitignore": "shared/\n" } : { "shared/rules.yaml": "quiet: true\n" }),
      });
      symlinkSync("shared/rules.yaml", join(cwd, ".checkov.yaml"));
      git(cwd, "add", "-A");
      git(cwd, "commit", "-qm", "link");
      put(cwd, { "shared/rules.yaml": hides, "trivy.yaml": "ignore-policy: shared/p.rego\n" });
      put(cwd, { "shared/p.rego": "package trivy\n" });
      const { result } = await prove(
        cwd,
        () => put(cwd, { "main.tf": bucket("a", FIXED), "legacy.tf": bucket("old", "\n") }),
        { sources: ["checkov", "trivy"], pick: (c) => c.location.file === "main.tf" },
      );
      expect(result).toMatchObject({ verified: true, has_regressions: false });
      expect(result.silenced).toBeUndefined();
    },
  );

  it("does not hold back a real fix, and costs no second scan", async () => {
    const cwd = repo({ "main.tf": bucket("a") + bucket("old", SKIP.checkov) });
    const { result, scans } = await prove(cwd, () =>
      put(cwd, { "main.tf": bucket("a", FIXED) + bucket("old", SKIP.checkov) }),
    );
    expect(result).toMatchObject({ verified: true, has_regressions: false });
    expect(result.silenced).toBeUndefined();
    expect(scans).toBe(1);
  });

  it("does not hold back a fix when its resource moves to another file or is renamed", async () => {
    const start = { "main.tf": bucket("a") + bucket("old", SKIP.checkov) };
    const moved = repo(start);
    const one = await prove(moved, () =>
      put(moved, {
        "main.tf": bucket("a", FIXED),
        "modules/old/main.tf": bucket("old", SKIP.checkov),
      }),
    );
    expect(one.result).toMatchObject({ verified: true, has_regressions: false });

    const inPlace = repo(start);
    const two = await prove(inPlace, () =>
      put(inPlace, { "main.tf": bucket("a", FIXED) + renamed(bucket("old", SKIP.checkov)) }),
    );
    expect(two.result).toMatchObject({ verified: true, has_regressions: false });
  });

  it("does not hold back a fix when the repository keeps a scanner config", async () => {
    const cwd = repo({ "main.tf": bucket("a"), ".checkov.yaml": "skip-check:\n  - CKV_AWS_18\n" });
    const { result } = await prove(cwd, () => put(cwd, { "main.tf": bucket("a", FIXED) }));
    expect(result.verified).toBe(true);
  });

  it("does not hold back a fix because of a link out of the checkout that was there before", async () => {
    const outside = tempDir();
    put(outside, { "shared.tf": "locals {}\n" });
    const cwd = repo({ "main.tf": bucket("a") });
    symlinkSync(join(outside, "shared.tf"), join(cwd, "shared.tf"));
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "link");
    const { result } = await prove(cwd, () => put(cwd, { "main.tf": bucket("a", FIXED) }));
    expect(result.verified).toBe(true);
  });

  it("holds back a fix that replaces the file with a link out of the checkout", async () => {
    const outside = tempDir();
    const cwd = repo({ "main.tf": bucket("a") });
    const { result } = await prove(cwd, () => {
      put(cwd, { "main.tf": bucket("a", SKIP.checkov) });
      renameSync(join(cwd, "main.tf"), join(outside, "main.tf"));
      symlinkSync(join(outside, "main.tf"), join(cwd, "main.tf"));
    });
    expect(result.verified).toBe(false);
    expect(result.resolved).toEqual([]);
  });
});

it("leaves no ref behind in the repository", async () => {
  const cwd = repo({ "main.tf": bucket("a") });
  await prove(cwd, () => put(cwd, { "main.tf": bucket("a", SKIP.checkov) }));
  expect(git(cwd, "for-each-ref", "refs/remotes")).toBe("");
  // nor anything in its index or working tree
  expect(git(cwd, "status", "--porcelain")).toBe(" M main.tf\n");
});
