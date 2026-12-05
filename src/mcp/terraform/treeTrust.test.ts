import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyLocalTreeTrust,
  executesTree,
  markTreeUntrusted,
  notRunReason,
  resetTreeTrust,
  untrustedEventReason,
  untrustedTreeReason,
} from "#app/mcp/terraform/treeTrust";

vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

afterEach(() => resetTreeTrust());

describe("untrustedEventReason", () => {
  it("distrusts a pull request from a fork", () => {
    expect(untrustedEventReason({ pullRequest: { fork: true, number: 7 } })).toMatch(
      /pull request #7 comes from a fork/,
    );
  });

  it("trusts a same-repository pull request", () => {
    expect(untrustedEventReason({ pullRequest: { fork: false, number: 7 } })).toBeUndefined();
  });

  it("trusts a comment from an OWNER", () => {
    expect(
      untrustedEventReason({ prComment: { association: "OWNER", author: "a" } }),
    ).toBeUndefined();
  });

  it.each(["MEMBER", "COLLABORATOR"])(
    "trusts a comment from a %s only with confirmed write access",
    (association) => {
      const prComment = { association, author: "a" };
      expect(untrustedEventReason({ prComment })).toMatch(/could not be confirmed/);
      expect(untrustedEventReason({ prComment, collaboratorPermission: "read" })).toMatch(
        /read permission/,
      );
      expect(untrustedEventReason({ prComment, collaboratorPermission: "write" })).toBeUndefined();
    },
  );

  it.each(["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "NONE"])(
    "distrusts a comment from %s",
    (association) => {
      expect(untrustedEventReason({ prComment: { association, author: "eve" } })).toMatch(/eve/);
    },
  );

  it("trusts a run with no pull request and no comment", () => {
    expect(untrustedEventReason({})).toBeUndefined();
  });
});

describe("markTreeUntrusted", () => {
  it("is off until marked, then sticky, and keeps the first reason", () => {
    expect(untrustedTreeReason()).toBeUndefined();
    markTreeUntrusted("first");
    markTreeUntrusted("second");
    expect(untrustedTreeReason()).toBe("first");
  });
});

describe("executesTree", () => {
  it.each([
    ["init"],
    ["validate"],
    ["plan"],
    ["apply"],
    ["show"],
    ["providers"],
    ["console"],
    ["test"],
    ["get"],
    ["state"],
    ["somethingNew"],
  ])("refuses `%s`", (sub) => {
    expect(executesTree([sub, "-input=false"])).toBe(true);
  });

  it("refuses a subcommand behind a global flag", () => {
    expect(executesTree(["-chdir=infra", "plan"])).toBe(true);
  });

  it.each([["fmt"], ["version"], ["-version"]])("allows `%s`, which loads no provider", (sub) => {
    expect(executesTree([sub])).toBe(false);
  });

  it("allows fmt behind a global flag", () => {
    expect(executesTree(["-chdir=infra", "fmt", "-check"])).toBe(false);
  });

  it("refuses an empty argv rather than guessing", () => {
    expect(executesTree([])).toBe(true);
  });
});

describe("notRunReason", () => {
  it("says not run, names the command and the cause, and denies it is a pass", () => {
    const text = notRunReason("`terraform validate`", "pull request #7 comes from a fork");
    expect(text).toMatch(/^not run: `terraform validate`/);
    expect(text).toContain("pull request #7 comes from a fork");
    expect(text).toContain("neither a pass nor a failure");
  });
});

describe("untrustedEventReason for a dispatched event", () => {
  it.each(["admin", "maintain", "write"] as const)("trusts a %s triggerer", (authorPermission) => {
    expect(untrustedEventReason({ event: { authorPermission } })).toBeUndefined();
  });

  it.each(["triage", "read", "none"] as const)(
    "distrusts a %s triggerer and names them",
    (authorPermission) => {
      expect(untrustedEventReason({ event: { authorPermission }, triggerer: "eve" })).toMatch(
        new RegExp(`eve.*${authorPermission}`),
      );
    },
  );

  it("does not refuse a dispatched event that states no permission", () => {
    expect(untrustedEventReason({ event: {} })).toBeUndefined();
  });

  it("says a bot comment is refused for being a non-collaborator", () => {
    expect(
      untrustedEventReason({ prComment: { association: "NONE", author: "ci-bot[bot]" } }),
    ).toMatch(/bots and apps count as non-collaborators/);
  });
});

describe("applyLocalTreeTrust", () => {
  it("distrusts a local tree by default and names the opt-in", () => {
    applyLocalTreeTrust({ trustTree: false, surface: "arkwarden mcp" });
    expect(untrustedTreeReason()).toMatch(/arkwarden mcp.*--trust-tree/);
  });

  it("leaves the tree alone when the operator trusts it", () => {
    applyLocalTreeTrust({ trustTree: true, surface: "arkwarden mcp" });
    expect(untrustedTreeReason()).toBeUndefined();
  });
});
