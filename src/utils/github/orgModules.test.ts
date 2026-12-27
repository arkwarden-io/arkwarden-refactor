import { describe, expect, it, vi } from "vitest";

import { classifyRef, parseModuleCatalogue, refPins, splitModuleSource } from "#app/scan/index";
import { log } from "#app/utils/cli";
import {
  discoverOrgModules,
  expandOrgSources,
  githubOrgModuleDeps,
  gitModuleLocation,
  isModuleRepo,
  MAX_ORG_MODULES,
  type OrgModuleDeps,
  type OrgRepo,
  readCatalogueGitHcl,
} from "#app/utils/github/orgModules";
import { setTranscriptNamed } from "#app/utils/transcriptDetail";

const repo = (name: string, extra: Partial<OrgRepo> = {}): OrgRepo => ({
  name,
  topics: [],
  archived: false,
  ...extra,
});

/** deps over a fixed repo list, with a release tag for whatever `tags` names
 *  and a root `.tf` text for whatever `hcl` names. */
function fakeDeps(
  repos: OrgRepo[],
  tags: Record<string, string> = {},
  hcl: Record<string, string> = {},
): OrgModuleDeps {
  return {
    listRepos: vi.fn(async () => repos),
    latestReleaseTag: vi.fn(async (_org: string, name: string) => tags[name] ?? null),
    readModuleHcl: vi.fn(async (_org: string, name: string) => hcl[name] ?? null),
  };
}

describe("gitModuleLocation", () => {
  const at = { owner: "acme", repo: "tf-modules", dir: "", ref: "v1.2.0" };

  it.each([
    ["git::https://github.com/acme/tf-modules.git?ref=v1.2.0", at],
    ["git::ssh://git@github.com/acme/tf-modules.git?ref=v1.2.0", at],
    ["git@github.com:acme/tf-modules.git?ref=v1.2.0", at],
    ["github.com/acme/tf-modules?ref=v1.2.0", at],
    ["git::https://github.com/acme/tf-modules.git//aws/s3?ref=v1.2.0", { ...at, dir: "aws/s3" }],
  ])("finds %s", (source, expected) => {
    expect(gitModuleLocation(source, "github.com")).toEqual(expected);
  });

  it.each([
    "git::https://github.com/acme/tf-modules.git",
    "git::https://github.com/acme/tf-modules.git?ref=v1/../../x",
    "git::https://github.com/acme/tf-modules.git//../other?ref=v1",
    "git::https://github.com/acme/..?ref=v1",
    "git::https://gitlab.com/acme/tf-modules.git?ref=v1",
    "git::https://github.com.example.org/acme/tf-modules.git?ref=v1",
    "git::https://user:secret@github.com/acme/tf-modules.git?ref=v1",
    "git::https://github.com/acme/tf-modules/tree/main?ref=v1",
  ])("does not read %s", (source) => {
    expect(gitModuleLocation(source, "github.com")).toBeNull();
  });
});

describe("readCatalogueGitHcl", () => {
  const S3 = "git::https://github.com/acme/tf-modules.git//aws/s3?ref=v1";
  type Read = Parameters<typeof readCatalogueGitHcl>[1][number]["readModuleHcl"];
  const reader = (read: Read) => ({ readModuleHcl: vi.fn(read) });

  it("asks the second token when the first cannot see the module", async () => {
    const own = reader(async () => {
      throw new Error("HTTP 404");
    });
    const given = reader(async () => "locals {}");
    const found = new Map<string, string>();
    await readCatalogueGitHcl(`s3=${S3}`, [own, given], found, "github.com");
    expect([...found]).toEqual([[S3, "locals {}"]]);
    expect(given.readModuleHcl).toHaveBeenCalledWith("acme", "tf-modules", "v1", "aws/s3");
  });

  it("leaves alone what is already read, not in git, or on another host", async () => {
    const own = reader(async () => "x");
    const found = new Map([[S3, "already"]]);
    const catalogue = `${S3}, ./modules/a, a/b/c ~> 1.0, git::https://gitlab.com/a/b.git?ref=v1`;
    await readCatalogueGitHcl(catalogue, [own], found, "github.com");
    expect(own.readModuleHcl).not.toHaveBeenCalled();
    expect(found.get(S3)).toBe("already");
  });

  it("reports a module it cannot read and does not wait past its deadline", async () => {
    const found = new Map<string, string>();
    await readCatalogueGitHcl(S3, [reader(async () => null)], found, "github.com");
    let answer: (hcl: string) => void = () => {};
    const slow = reader(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    await readCatalogueGitHcl(S3, [slow], found, "github.com", 10);
    answer("too late");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(found.size).toBe(0);
  });
});

describe("isModuleRepo", () => {
  it("accepts the registry naming convention, in all three prefixes", () => {
    expect(isModuleRepo(repo("terraform-aws-vpc"))).toBe(true);
    expect(isModuleRepo(repo("tofu-aws-vpc"))).toBe(true);
    expect(isModuleRepo(repo("opentofu-aws-vpc"))).toBe(true);
  });

  it("accepts an off-convention name carrying a module topic", () => {
    expect(isModuleRepo(repo("networking", { topics: ["terraform-module"] }))).toBe(true);
    // topic casing is GitHub's business, not ours
    expect(isModuleRepo(repo("networking", { topics: ["Terraform-Module"] }))).toBe(true);
  });

  it("rejects a repo that is neither", () => {
    expect(isModuleRepo(repo("infra-live"))).toBe(false);
    expect(isModuleRepo(repo("docs", { topics: ["terraform"] }))).toBe(false);
  });

  it("rejects the provider and tooling repos that share the module prefix", () => {
    // `terraform-provider-*` is the official PROVIDER convention. Offered as a
    // module, the agent writes a `module { source = … }` pointing at a Go repo.
    expect(isModuleRepo(repo("terraform-provider-acme"))).toBe(false);
    expect(isModuleRepo(repo("terraform-docs-config"))).toBe(false);
    expect(isModuleRepo(repo("terraform-cdk-samples"))).toBe(false);
    // two segments is the prefix alone, not the `terraform-<provider>-<name>`
    // shape the registry requires of a module
    expect(isModuleRepo(repo("terraform-utils"))).toBe(false);
  });

  it("still accepts a prefixed repo the operator has topic-tagged", () => {
    // The topic is an explicit statement about what the repo IS; a name-shape
    // heuristic must not overrule it.
    expect(isModuleRepo(repo("terraform-provider-acme", { topics: ["terraform-module"] }))).toBe(
      true,
    );
  });

  it("rejects an archived module repo", () => {
    // An archived repo still resolves as a git source, so nothing downstream
    // would fail — it would just quietly offer an abandoned module as the
    // house standard.
    expect(isModuleRepo(repo("terraform-aws-vpc", { archived: true }))).toBe(false);
  });
});

describe("discoverOrgModules", () => {
  it("pins every entry to the repo's latest release", async () => {
    const found = await discoverOrgModules(
      fakeDeps([repo("terraform-aws-vpc"), repo("terraform-aws-s3")], {
        "terraform-aws-vpc": "v2.1.0",
        "terraform-aws-s3": "v1.0.0",
      }),
      "acme",
    );
    // sorted by repo name, so an unchanged org produces an unchanged catalogue
    expect(found.entries.map((e) => e.name)).toEqual(["terraform-aws-s3", "terraform-aws-vpc"]);
    expect(found.entries[0]?.source).toBe(
      "git::https://github.com/acme/terraform-aws-s3.git?ref=v1.0.0",
    );
    expect(found.unpinnable).toEqual([]);
  });

  it("SKIPS a module repo with no release instead of emitting it unpinned", async () => {
    // The mb-02 defect, one level up: a git source with no `?ref=` is not
    // pinned, and offering one as a refactor candidate proposes adopting a
    // moving target. Being told the repo was skipped is strictly better.
    const found = await discoverOrgModules(
      fakeDeps([repo("terraform-aws-vpc"), repo("terraform-aws-unreleased")], {
        "terraform-aws-vpc": "v2.1.0",
      }),
      "acme",
    );
    expect(found.entries.map((e) => e.name)).toEqual(["terraform-aws-vpc"]);
    expect(found.unpinnable).toEqual(["terraform-aws-unreleased"]);
  });

  it("reports what the cap dropped rather than truncating silently", async () => {
    const many = Array.from({ length: MAX_ORG_MODULES + 3 }, (_, i) =>
      repo(`terraform-aws-${String(i).padStart(3, "0")}`),
    );
    const tags = Object.fromEntries(many.map((r) => [r.name, "v1.0.0"]));
    const found = await discoverOrgModules(fakeDeps(many, tags), "acme");
    expect(found.entries).toHaveLength(MAX_ORG_MODULES);
    expect(found.truncated).toHaveLength(3);
  });

  it("spends the cap on PINNABLE repos, not on unreleased ones that sort first", async () => {
    // The cap bounds what is EMITTED. Applied before the release lookup, an org
    // whose first 50 module repos are unreleased scratch work resolved to zero
    // pinned modules while `truncated` named the ones the operator wanted.
    const unreleased = Array.from({ length: MAX_ORG_MODULES }, (_, i) =>
      repo(`terraform-aws-a${String(i).padStart(3, "0")}-scratch`),
    );
    const released = [repo("terraform-aws-zzz-vpc"), repo("terraform-aws-zzz-s3")];
    const found = await discoverOrgModules(
      fakeDeps([...unreleased, ...released], {
        "terraform-aws-zzz-vpc": "v1.0.0",
        "terraform-aws-zzz-s3": "v2.0.0",
      }),
      "acme",
    );
    expect(found.entries.map((e) => e.name)).toEqual([
      "terraform-aws-zzz-s3",
      "terraform-aws-zzz-vpc",
    ]);
    expect(found.unpinnable).toHaveLength(MAX_ORG_MODULES);
    expect(found.truncated).toEqual([]);
  });

  it("treats a tag carrying a catalogue separator as unpinnable", async () => {
    // A comma is legal in a git refname and is the catalogue's own separator:
    // `?ref=v1,2` would split into a wrong pin plus a junk entry, silently.
    const found = await discoverOrgModules(
      fakeDeps([repo("terraform-aws-vpc"), repo("terraform-aws-s3")], {
        "terraform-aws-vpc": "v1,2",
        "terraform-aws-s3": "v1.0.0",
      }),
      "acme",
    );
    expect(found.entries.map((e) => e.name)).toEqual(["terraform-aws-s3"]);
    expect(found.unpinnable).toEqual(["terraform-aws-vpc"]);
  });

  it("never asks for a release for a repo it already rejected", async () => {
    const deps = fakeDeps([repo("infra-live"), repo("terraform-aws-vpc")], {
      "terraform-aws-vpc": "v1.0.0",
    });
    await discoverOrgModules(deps, "acme");
    expect(deps.latestReleaseTag).toHaveBeenCalledTimes(1);
  });

  it("reads each emitted module's interface at EXACTLY the tag its entry pins", async () => {
    // Read at any other ref — the default branch, say — the signature would
    // describe a module the catalogue entry does not resolve to.
    const deps = fakeDeps(
      [repo("terraform-aws-s3")],
      { "terraform-aws-s3": "v1.0.0" },
      { "terraform-aws-s3": 'resource "aws_s3_bucket" "this" {}' },
    );
    const found = await discoverOrgModules(deps, "acme");
    expect(deps.readModuleHcl).toHaveBeenCalledWith("acme", "terraform-aws-s3", "v1.0.0");
    expect([...found.interfaces]).toEqual([
      [
        "git::https://github.com/acme/terraform-aws-s3.git?ref=v1.0.0",
        'resource "aws_s3_bucket" "this" {}',
      ],
    ]);
    expect(found.unreadable).toEqual([]);
  });

  it("never reads a module it did not emit", async () => {
    const deps = fakeDeps([repo("terraform-aws-unreleased")]);
    await discoverOrgModules(deps, "acme");
    expect(deps.readModuleHcl).not.toHaveBeenCalled();
  });

  it("keeps a module whose interface cannot be read, as unreadable, not dropped", async () => {
    // Unreadable means "matched by name only" — the module is still a valid
    // candidate, and one failed read must not cost the org its expansion.
    const deps = fakeDeps(
      [repo("terraform-aws-s3"), repo("terraform-aws-vpc")],
      { "terraform-aws-s3": "v1.0.0", "terraform-aws-vpc": "v2.0.0" },
      { "terraform-aws-vpc": 'resource "aws_vpc" "this" {}' },
    );
    vi.mocked(deps.readModuleHcl).mockImplementation(async (_org, name) => {
      if (name === "terraform-aws-s3") throw new Error("HTTP 502");
      return 'resource "aws_vpc" "this" {}';
    });
    const found = await discoverOrgModules(deps, "acme");
    expect(found.entries).toHaveLength(2);
    expect(found.unreadable).toEqual(["terraform-aws-s3"]);
    expect(found.firstReadError).toBe("HTTP 502");
    expect([...found.interfaces.keys()]).toEqual([
      "git::https://github.com/acme/terraform-aws-vpc.git?ref=v2.0.0",
    ]);
  });
});

describe("expandOrgSources", () => {
  it("leaves a catalogue with no org token untouched, and makes no request", async () => {
    const deps = fakeDeps([]);
    const raw = "vpc=terraform-aws-modules/vpc/aws ~> 5.0";
    expect(await expandOrgSources(raw, deps)).toBe(raw);
    expect(deps.listRepos).not.toHaveBeenCalled();
  });

  it("keeps the operator's own entries verbatim and appends what the org holds", async () => {
    const out = await expandOrgSources(
      "vpc=terraform-aws-modules/vpc/aws ~> 5.0\norg:acme",
      fakeDeps([repo("terraform-aws-s3")], { "terraform-aws-s3": "v1.0.0" }),
    );
    expect(out).toBe(
      "vpc=terraform-aws-modules/vpc/aws ~> 5.0\n" +
        "terraform-aws-s3=git::https://github.com/acme/terraform-aws-s3.git?ref=v1.0.0",
    );
  });

  it("expands to entries that parse back as PINNED — the property that matters", async () => {
    const out = await expandOrgSources(
      "org:acme",
      fakeDeps([repo("terraform-aws-s3")], { "terraform-aws-s3": "v1.0.0" }),
    );
    const [entry] = parseModuleCatalogue(out);
    expect(entry?.kind).toBe("git");
    // `pinned` is not on a catalogue entry — it is derived from the ref, and
    // this asserts the derivation the evidence bundle will make.
    const parsed = splitModuleSource(entry?.source ?? "");
    expect(parsed.ref).toBe("v1.0.0");
    expect(refPins(classifyRef(parsed.ref))).toBe(true);
  });

  it("drops a malformed org token instead of turning it into a junk module", async () => {
    // `my_org` is not a legal GitHub login. Before `org:` existed as a form,
    // this string would have parsed as a module named `org_my_org` with an
    // unresolvable source — a candidate that cannot fail until the refactor PR
    // is already written.
    const out = await expandOrgSources("org:my_org", fakeDeps([]));
    expect(out).toBeUndefined();
    expect(parseModuleCatalogue(out)).toEqual([]);
  });

  it("expands a name-prefixed org directive instead of silently dropping it", async () => {
    // The documented grammar is `[name=]<source>`, so prefixing a name is a
    // natural thing to try. Each reader used to test for `org:` differently:
    // none expanded it, none warned, and `parseModuleCatalogue` then dropped it
    // — an empty catalogue with nothing connecting it to the line written.
    const out = await expandOrgSources(
      "acme=org:acme",
      fakeDeps([repo("terraform-aws-s3")], { "terraform-aws-s3": "v1.0.0" }),
    );
    expect(out).toBe(
      "terraform-aws-s3=git::https://github.com/acme/terraform-aws-s3.git?ref=v1.0.0",
    );
  });

  it("expands an org directive whatever its case", async () => {
    const out = await expandOrgSources(
      "ORG:acme",
      fakeDeps([repo("terraform-aws-s3")], { "terraform-aws-s3": "v1.0.0" }),
    );
    expect(parseModuleCatalogue(out)).toHaveLength(1);
  });

  it("omits the name= prefix for a repo name the catalogue cannot carry", async () => {
    // Dots and leading digits are legal in a GitHub repo name and illegal in a
    // catalogue `name=`. Emitted anyway, the WHOLE `name=source` string re-parses
    // as the source — an address no `terraform init` resolves, which survives
    // into the refactor PR.
    const out = await expandOrgSources(
      "org:acme",
      fakeDeps([repo("terraform-aws-s3.bucket")], { "terraform-aws-s3.bucket": "v1.0.0" }),
    );
    expect(out).toBe("git::https://github.com/acme/terraform-aws-s3.bucket.git?ref=v1.0.0");

    const [entry] = parseModuleCatalogue(out);
    expect(entry?.kind).toBe("git");
    expect(entry?.source).toBe(
      "git::https://github.com/acme/terraform-aws-s3.bucket.git?ref=v1.0.0",
    );
    expect(splitModuleSource(entry?.source ?? "").ref).toBe("v1.0.0");
  });

  it("degrades to the literal entries when an org cannot be enumerated", async () => {
    const out = await expandOrgSources("vpc=./modules/vpc\norg:acme", {
      listRepos: async () => {
        throw new Error("403 Resource not accessible by integration");
      },
      latestReleaseTag: async () => null,
      readModuleHcl: async () => null,
    });
    // The run continues on what the operator wrote by hand. Failing the whole
    // refactor because one org could not be listed trades a degraded catalogue
    // for no run at all.
    expect(out).toBe("vpc=./modules/vpc");
  });

  it("warns, naming the first error, when no module in an org could be read", async () => {
    const warning = vi.spyOn(log, "warning").mockImplementation(() => {});
    try {
      const deps = fakeDeps([repo("terraform-aws-s3")], { "terraform-aws-s3": "v1.0.0" });
      vi.mocked(deps.readModuleHcl).mockRejectedValue(new Error("HTTP 403 contents"));
      await expandOrgSources("org:acme", deps);
      expect(warning).toHaveBeenCalledWith(
        expect.stringMatching(/could not read the interface of ANY[\s\S]*HTTP 403 contents/),
      );
    } finally {
      warning.mockRestore();
    }
  });

  it("names a module it could not read only on a run whose log shows everything", async () => {
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    const source = "git::https://github.com/acme/secret-project.git?ref=v1.0.0";
    const logged = async (all: boolean) => {
      info.mockClear();
      setTranscriptNamed(all);
      await readCatalogueGitHcl(
        source,
        [{ readModuleHcl: async () => null }],
        new Map(),
        "github.com",
      );
      return info.mock.calls.flat().join("\n");
    };
    try {
      expect(await logged(false)).toMatch(/could not read the interface of a git module:/);
      expect(await logged(false)).not.toMatch(/secret.project/);
      expect(await logged(true)).toMatch(/secret.project/);
    } finally {
      setTranscriptNamed(false);
      info.mockRestore();
    }
  });

  it("resolves each org once when a catalogue names it twice", async () => {
    const deps = fakeDeps([repo("terraform-aws-s3")], { "terraform-aws-s3": "v1.0.0" });
    const out = await expandOrgSources("org:acme,org:acme", deps);
    expect(deps.listRepos).toHaveBeenCalledTimes(1);
    expect(parseModuleCatalogue(out)).toHaveLength(1);
  });

  it("hands each module's interface to the caller keyed by the source it emitted", async () => {
    // The catalogue string cannot carry a signature; the key must be the
    // VERBATIM source the catalogue re-parses to, or the lookup downstream misses.
    const interfaces = new Map<string, string>();
    const out = await expandOrgSources(
      "vpc=./modules/vpc\norg:acme",
      fakeDeps(
        [repo("terraform-aws-s3")],
        { "terraform-aws-s3": "v1.0.0" },
        { "terraform-aws-s3": 'resource "aws_s3_bucket" "this" {}' },
      ),
      interfaces,
    );
    const emitted = parseModuleCatalogue(out).find((e) => e.kind === "git");
    expect(emitted && interfaces.get(emitted.source)).toBe('resource "aws_s3_bucket" "this" {}');
    expect(interfaces.size).toBe(1);
  });
});

/**
 * The production binding — the only code here that touches octokit, and so the
 * only code the plain-fake resolver tests cannot reach. Both branches it owns
 * are error-shaped (a 404 meaning "not an org" and a 404 meaning "no releases"),
 * which is exactly the kind that goes unnoticed until it is live.
 */
describe("githubOrgModuleDeps", () => {
  const status = (code: number): Error & { status: number } =>
    Object.assign(new Error(`HTTP ${code}`), { status: code });

  const octokitWith = (overrides: {
    listForOrg?: () => Promise<unknown>;
    listForUser?: () => Promise<unknown>;
    getLatestRelease?: () => Promise<unknown>;
    getContent?: (params: { path: string; ref: string }) => Promise<unknown>;
  }) => {
    const listForOrg = vi.fn(overrides.listForOrg ?? (async () => []));
    const listForUser = vi.fn(overrides.listForUser ?? (async () => []));
    const getLatestRelease = vi.fn(
      overrides.getLatestRelease ?? (async () => ({ data: { tag_name: "v1.0.0" } })),
    );
    const getContent = vi.fn(overrides.getContent ?? (async () => ({ data: [] })));
    return {
      octokit: {
        // `paginate` is handed the endpoint and returns every page's items; the
        // fakes stand in for the whole paginated result.
        paginate: vi.fn(async (endpoint: () => Promise<unknown>) => await endpoint()),
        rest: {
          repos: { listForOrg, listForUser, getLatestRelease, getContent },
        },
      } as unknown as Parameters<typeof githubOrgModuleDeps>[0],
      listForOrg,
      listForUser,
      getLatestRelease,
      getContent,
    };
  };

  /** a contents-API repo: the root listing, and each file's raw body. */
  const contents =
    (files: Record<string, string>, extra: { type: string; name: string; size?: number }[] = []) =>
    async ({ path }: { path: string; ref: string }) =>
      path === ""
        ? {
            data: [
              ...Object.entries(files).map(([name, body]) => ({
                type: "file",
                name,
                path: name,
                size: body.length,
              })),
              ...extra.map((e) => ({ path: e.name, size: 0, ...e })),
            ],
          }
        : { data: files[path] };

  it("reads a module from its directory", async () => {
    const files: Record<string, string> = { "aws/s3/main.tf": "locals {}" };
    const { octokit, getContent } = octokitWith({
      getContent: async ({ path }) =>
        path === "aws/s3"
          ? { data: [{ type: "file", name: "main.tf", path: "aws/s3/main.tf", size: 9 }] }
          : { data: files[path] },
    });
    const hcl = await githubOrgModuleDeps(octokit).readModuleHcl("acme", "m", "v1", "aws/s3");
    expect(hcl).toBe("locals {}\n");
    expect(getContent.mock.calls[0]?.[0]).toMatchObject({ path: "aws/s3", ref: "v1" });
  });

  it("falls back to the user namespace when the login is not an org", async () => {
    // `org:acme` is the operator's word for "acme's repos". Whether that account
    // is an Organization or a User is GitHub's distinction, not theirs.
    const { octokit, listForUser } = octokitWith({
      listForOrg: async () => {
        throw status(404);
      },
      listForUser: async () => [{ name: "terraform-aws-vpc", topics: ["x"], archived: false }],
    });
    const repos = await githubOrgModuleDeps(octokit).listRepos("acme");
    expect(listForUser).toHaveBeenCalled();
    expect(repos).toEqual([{ name: "terraform-aws-vpc", topics: ["x"], archived: false }]);
  });

  it("propagates a non-404 listing failure so the catalogue degrades loudly", async () => {
    const { octokit, listForUser } = octokitWith({
      listForOrg: async () => {
        throw status(403);
      },
    });
    await expect(githubOrgModuleDeps(octokit).listRepos("acme")).rejects.toThrow("HTTP 403");
    // a 403 is "you may not read this", not "try the other namespace"
    expect(listForUser).not.toHaveBeenCalled();
  });

  it("defaults absent topics and archived flags rather than emitting undefined", async () => {
    const { octokit } = octokitWith({
      listForOrg: async () => [{ name: "terraform-aws-vpc" }],
    });
    expect(await githubOrgModuleDeps(octokit).listRepos("acme")).toEqual([
      { name: "terraform-aws-vpc", topics: [], archived: false },
    ]);
  });

  it("reads a 404 from the release endpoint as 'no releases yet', not an error", async () => {
    const { octokit } = octokitWith({
      getLatestRelease: async () => {
        throw status(404);
      },
    });
    // null is the resolver's documented skip condition — the repo is reported
    // as unpinnable rather than failing the whole expansion.
    expect(await githubOrgModuleDeps(octokit).latestReleaseTag("acme", "x")).toBeNull();
  });

  it("propagates a non-404 release failure", async () => {
    const { octokit } = octokitWith({
      getLatestRelease: async () => {
        throw status(500);
      },
    });
    await expect(githubOrgModuleDeps(octokit).latestReleaseTag("acme", "x")).rejects.toThrow(
      "HTTP 500",
    );
  });

  it("treats an empty tag_name as no release", async () => {
    const { octokit } = octokitWith({
      getLatestRelease: async () => ({ data: { tag_name: "" } }),
    });
    expect(await githubOrgModuleDeps(octokit).latestReleaseTag("acme", "x")).toBeNull();
  });

  it("reads the ROOT .tf files at the pinned ref, raw, in name order", async () => {
    const { octokit, getContent } = octokitWith({
      getContent: contents({ "variables.tf": "V", "main.tf": "M", "README.md": "no" }, [
        // a nested dir is another module; a symlink's target is not what the
        // contents API returns for it.
        { type: "dir", name: "examples" },
        { type: "symlink", name: "linked.tf" },
      ]),
    });
    const hcl = await githubOrgModuleDeps(octokit).readModuleHcl("acme", "terraform-aws-s3", "v1");
    // sorted, so the concatenation — and anything derived from its order — is
    // the same on every run.
    expect(hcl).toBe("M\nV\n");
    for (const [params] of getContent.mock.calls) {
      expect(params).toMatchObject({ owner: "acme", repo: "terraform-aws-s3", ref: "v1" });
    }
    expect(getContent.mock.calls[1]?.[0]).toMatchObject({
      path: "main.tf",
      mediaType: { format: "raw" },
    });
  });

  it("returns null, not an empty interface, for a repo with no root .tf", async () => {
    // "" would parse as a module declaring nothing — a clean reading of a
    // module nobody read.
    const { octokit } = octokitWith({ getContent: contents({ "README.md": "x" }) });
    expect(await githubOrgModuleDeps(octokit).readModuleHcl("acme", "x", "v1")).toBeNull();
  });

  it("returns null rather than a PARTIAL read past the size bound", async () => {
    // A partial read would drop resources and required variables and still
    // look like a signature. The module falls back to name-only instead.
    const { octokit, getContent } = octokitWith({
      getContent: contents({ "a.tf": "x".repeat(600 * 1024), "b.tf": "y".repeat(600 * 1024) }),
    });
    expect(await githubOrgModuleDeps(octokit).readModuleHcl("acme", "x", "v1")).toBeNull();
    // decided from the listing, before any body is downloaded
    expect(getContent).toHaveBeenCalledTimes(1);
  });

  it("returns null when the root holds more .tf files than the bound", async () => {
    const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`f${i}.tf`, "x"]));
    const { octokit, getContent } = octokitWith({ getContent: contents(many) });
    expect(await githubOrgModuleDeps(octokit).readModuleHcl("acme", "x", "v1")).toBeNull();
    // one request for the listing, none per file
    expect(getContent).toHaveBeenCalledTimes(1);
  });

  it("returns null when a raw body is not a string", async () => {
    const { octokit } = octokitWith({
      getContent: async ({ path }) =>
        path === ""
          ? { data: [{ type: "file", name: "main.tf", path: "main.tf", size: 1 }] }
          : { data: { type: "file", encoding: "base64", content: "eA==" } },
    });
    expect(await githubOrgModuleDeps(octokit).readModuleHcl("acme", "x", "v1")).toBeNull();
  });

  it("returns null when the root carries a .tf.json beside the .tf", async () => {
    // reading only the HCL half would drop what the JSON half declares.
    const { octokit, getContent } = octokitWith({
      getContent: contents({ "main.tf": "M", "variables.tf.json": "{}" }),
    });
    expect(await githubOrgModuleDeps(octokit).readModuleHcl("acme", "x", "v1")).toBeNull();
    expect(getContent).toHaveBeenCalledTimes(1);
  });

  it("propagates a failed read so the resolver can mark the module unreadable", async () => {
    const { octokit } = octokitWith({
      getContent: async () => {
        throw status(404);
      },
    });
    await expect(githubOrgModuleDeps(octokit).readModuleHcl("acme", "x", "v1")).rejects.toThrow(
      "HTTP 404",
    );
  });
});
