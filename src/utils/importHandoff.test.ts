import { describe, expect, it, vi } from "vitest";
import {
  checkoutRefusal,
  type ImportHandoff,
  type ImportPrFacts,
  importBranchProblem,
  importHandoffBase,
  importHandoffMode,
  importPrRefusal,
  parseImportHandoff,
  verifyImportHandoff,
  withImportHandoffDirective,
  withImportPrLink,
} from "#app/utils/importHandoff";

const HANDOFF: ImportHandoff = { branch: "arkwarden/import-1", pr: 42, stage: "tidy" };
const SHA = "a".repeat(40);

describe("parseImportHandoff", () => {
  it("is no hand-off when none of the three inputs is set, empty strings included", () => {
    expect(parseImportHandoff({})).toBeUndefined();
    expect(
      parseImportHandoff({ import_branch: "", import_pr: " ", import_stage: undefined }),
    ).toBeUndefined();
  });

  it("parses a complete hand-off and trims it", () => {
    expect(
      parseImportHandoff({
        import_branch: " arkwarden/import-1 ",
        import_pr: "42",
        import_stage: "tidy",
      }),
    ).toEqual(HANDOFF);
  });

  it.each([
    [{ import_branch: "arkwarden/import-1" }, "import_pr, import_stage"],
    [{ import_pr: "42", import_stage: "tidy" }, "import_branch"],
    [{ import_branch: "b", import_pr: "42" }, "import_stage"],
  ])("refuses a half-formed hand-off %j instead of running an ordinary run", (inputs, missing) => {
    expect(() => parseImportHandoff(inputs)).toThrow(missing);
  });

  it.each([
    "-rf",
    "--upload-pack=x",
    "a b",
    "a;b",
    "a$(id)",
    "a`id`",
    "a\nb",
    "a..b",
    "a//b",
    "a/",
    "/a",
    ".hidden",
    "x/.hidden",
    "x.lock",
    "x/y.lock/z",
    "end.",
    "refs/heads/main",
    "a~1",
    "a^",
    "a:b",
    "a?b",
    "a*b",
    "a[b",
    "a\\b",
    "a@{b",
    "a".repeat(201),
  ])("rejects the branch name %j", (branch) => {
    expect(() =>
      parseImportHandoff({ import_branch: branch, import_pr: "42", import_stage: "tidy" }),
    ).toThrow(/invalid import_branch/);
  });

  it.each(["main", "arkwarden/import-2026-12-07", "feat/v1.2_x", "A1"])(
    "accepts the branch name %j",
    (branch) => {
      expect(importBranchProblem(branch)).toBeUndefined();
    },
  );

  it.each(["0", "-1", "1.5", "1e3", "042", "abc", "42 43", "4294967296000", "0x2a", "#42"])(
    "rejects the pull request number %j",
    (pr) => {
      expect(() =>
        parseImportHandoff({ import_branch: "b", import_pr: pr, import_stage: "tidy" }),
      ).toThrow(/invalid import_pr/);
    },
  );

  it.each(["fix", "remediate", "Tidy", "tidy,fix", "all"])(
    "rejects the stage %j, naming tidy as the only one",
    (stage) => {
      expect(() =>
        parseImportHandoff({ import_branch: "b", import_pr: "42", import_stage: stage }),
      ).toThrow(/unsupported import_stage.*"tidy"/);
    },
  );

  it("says fixes are not part of the hand-off when a stage is refused", () => {
    expect(() =>
      parseImportHandoff({ import_branch: "b", import_pr: "42", import_stage: "fix" }),
    ).toThrow(/Remediate/);
  });
});

describe("importHandoffMode", () => {
  it("runs Refactor when no mode is pinned, or Refactor is", () => {
    expect(importHandoffMode(undefined)).toBe("Refactor");
    expect(importHandoffMode("Refactor")).toBe("Refactor");
  });

  it.each(["Remediate", "RemediateAndRefactor", "Build"])(
    "refuses a workflow pinned to %s",
    (m) => {
      expect(() => importHandoffMode(m)).toThrow(/Refactor only/);
    },
  );
});

describe("importHandoffBase", () => {
  it("stacks on the import branch", () => {
    expect(importHandoffBase(HANDOFF, undefined)).toBe("arkwarden/import-1");
    expect(importHandoffBase(HANDOFF, "arkwarden/import-1")).toBe("arkwarden/import-1");
  });

  it("refuses a base_branch that says otherwise", () => {
    expect(() => importHandoffBase(HANDOFF, "main")).toThrow(/stacks its PR on the import branch/);
  });
});

function pr(over: Partial<ImportPrFacts> = {}): ImportPrFacts {
  return {
    state: "open",
    head: { ref: "arkwarden/import-1", sha: SHA, repo: { id: 7 } },
    base: { repo: { id: 7 } },
    ...over,
  };
}

describe("importPrRefusal", () => {
  it("accepts an open PR of this repository whose head is the handed branch", () => {
    expect(importPrRefusal(pr(), HANDOFF)).toBeUndefined();
  });

  it("refuses a closed or merged PR", () => {
    expect(importPrRefusal(pr({ state: "closed" }), HANDOFF)).toMatch(/closed, not open/);
  });

  it("refuses a fork's PR, and a PR whose head repository is gone", () => {
    expect(
      importPrRefusal(
        pr({ head: { ref: "arkwarden/import-1", sha: SHA, repo: { id: 8 } } }),
        HANDOFF,
      ),
    ).toMatch(/fork/);
    expect(
      importPrRefusal(pr({ head: { ref: "arkwarden/import-1", sha: SHA, repo: null } }), HANDOFF),
    ).toMatch(/fork/);
  });

  it("refuses a PR whose head branch is not the one handed over", () => {
    expect(
      importPrRefusal(pr({ head: { ref: "other", sha: SHA, repo: { id: 7 } } }), HANDOFF),
    ).toMatch(/head branch "other", not "arkwarden\/import-1"/);
  });
});

describe("checkoutRefusal", () => {
  it("accepts the import branch at the PR's head commit", () => {
    expect(
      checkoutRefusal({ branch: "arkwarden/import-1", sha: SHA }, SHA, HANDOFF),
    ).toBeUndefined();
  });

  it("refuses a checkout of another branch, or a detached one", () => {
    expect(checkoutRefusal({ branch: "main", sha: SHA }, SHA, HANDOFF)).toMatch(/"main"/);
    expect(checkoutRefusal({ branch: undefined, sha: SHA }, SHA, HANDOFF)).toMatch(/detached/);
  });

  it("refuses a branch that moved after the checkout", () => {
    expect(
      checkoutRefusal({ branch: "arkwarden/import-1", sha: "b".repeat(40) }, SHA, HANDOFF),
    ).toMatch(/moved/);
  });
});

describe("verifyImportHandoff", () => {
  function run(
    facts: ImportPrFacts | Error,
    checkout = { branch: "arkwarden/import-1", sha: SHA },
  ) {
    const get = vi.fn(async () => {
      if (facts instanceof Error) throw facts;
      return { data: facts };
    });
    const promise = verifyImportHandoff({
      octokit: { rest: { pulls: { get } } } as never,
      owner: "octo",
      repo: "repo",
      handoff: HANDOFF,
      readCheckout: () => checkout,
    });
    return { promise, get };
  }

  it("reads the one pull request and passes when everything holds", async () => {
    const { promise, get } = run(pr());
    await expect(promise).resolves.toBeUndefined();
    expect(get).toHaveBeenCalledWith({ owner: "octo", repo: "repo", pull_number: 42 });
  });

  it("refuses a closed PR", async () => {
    await expect(run(pr({ state: "closed" })).promise).rejects.toThrow(
      /refusing the ArkWarden Import hand-off: #42 is closed/,
    );
  });

  it("refuses a fork's PR", async () => {
    await expect(
      run(pr({ head: { ref: "arkwarden/import-1", sha: SHA, repo: { id: 9 } } })).promise,
    ).rejects.toThrow(/fork/);
  });

  it("refuses a PR on another head branch", async () => {
    await expect(
      run(pr({ head: { ref: "x", sha: SHA, repo: { id: 7 } } })).promise,
    ).rejects.toThrow(/head branch "x"/);
  });

  it("refuses a PR that does not exist, and one that cannot be read", async () => {
    await expect(
      run(Object.assign(new Error("Not Found"), { status: 404 })).promise,
    ).rejects.toThrow(/does not exist/);
    await expect(run(new Error("boom")).promise).rejects.toThrow(
      /could not read pull request #42 \(boom\)/,
    );
  });

  it("refuses a checkout that is not the import branch at its head", async () => {
    await expect(run(pr(), { branch: "main", sha: SHA }).promise).rejects.toThrow(
      /not on the import branch/,
    );
    await expect(
      run(pr(), { branch: "arkwarden/import-1", sha: "c".repeat(40) }).promise,
    ).rejects.toThrow(/moved/);
  });
});

describe("withImportPrLink", () => {
  it("opens the body with a link to the import PR", () => {
    const out = withImportPrLink("## What changed\n", HANDOFF);
    expect(out.startsWith("> Stacked on #42")).toBe(true);
    expect(out).toContain("## What changed");
  });

  it("leaves a body that already references the PR alone, but not #420 or #142", () => {
    expect(withImportPrLink("Tidies #42.", HANDOFF)).toBe("Tidies #42.");
    expect(withImportPrLink("See #420 and #142.", HANDOFF)).toContain("Stacked on #42");
  });
});

describe("withImportHandoffDirective", () => {
  it("keeps the vetted task first and names the base, the PR and the no-proof path", () => {
    const out = withImportHandoffDirective("VETTED TASK", HANDOFF);
    expect(out.startsWith("VETTED TASK")).toBe(true);
    expect(out).toContain("#42");
    expect(out).toContain("`arkwarden/import-1`");
    expect(out).toContain("equivalent: true");
    expect(out).toContain("do not fix findings");
  });
});
