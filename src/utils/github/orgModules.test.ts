import { describe, expect, it, vi } from "vitest";

import { classifyRef, parseModuleCatalogue, refPins, splitModuleSource } from "#app/mcp/modules";
import {
  discoverOrgModules,
  expandOrgSources,
  githubOrgModuleDeps,
  isModuleRepo,
  MAX_ORG_MODULES,
  type OrgModuleDeps,
  type OrgRepo,
} from "#app/utils/github/orgModules";

const repo = (name: string, extra: Partial<OrgRepo> = {}): OrgRepo => ({
  name,
  topics: [],
  archived: false,
  ...extra,
});

/** deps over a fixed repo list, with a release tag for whatever `tags` names. */
function fakeDeps(repos: OrgRepo[], tags: Record<string, string> = {}): OrgModuleDeps {
  return {
    listRepos: vi.fn(async () => repos),
    latestReleaseTag: vi.fn(async (_org: string, name: string) => tags[name] ?? null),
  };
}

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
    });
    // The run continues on what the operator wrote by hand. Failing the whole
    // refactor because one org could not be listed trades a degraded catalogue
    // for no run at all.
    expect(out).toBe("vpc=./modules/vpc");
  });

  it("resolves each org once when a catalogue names it twice", async () => {
    const deps = fakeDeps([repo("terraform-aws-s3")], { "terraform-aws-s3": "v1.0.0" });
    const out = await expandOrgSources("org:acme,org:acme", deps);
    expect(deps.listRepos).toHaveBeenCalledTimes(1);
    expect(parseModuleCatalogue(out)).toHaveLength(1);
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
  }) => {
    const listForOrg = vi.fn(overrides.listForOrg ?? (async () => []));
    const listForUser = vi.fn(overrides.listForUser ?? (async () => []));
    const getLatestRelease = vi.fn(
      overrides.getLatestRelease ?? (async () => ({ data: { tag_name: "v1.0.0" } })),
    );
    return {
      octokit: {
        // `paginate` is handed the endpoint and returns every page's items; the
        // fakes stand in for the whole paginated result.
        paginate: vi.fn(async (endpoint: () => Promise<unknown>) => await endpoint()),
        rest: {
          repos: { listForOrg, listForUser, getLatestRelease },
        },
      } as unknown as Parameters<typeof githubOrgModuleDeps>[0],
      listForOrg,
      listForUser,
      getLatestRelease,
    };
  };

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
});
