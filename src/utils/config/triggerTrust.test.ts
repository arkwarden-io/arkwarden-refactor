import { describe, expect, it } from "vitest";
import { triggererBelowWriteReason } from "#app/utils/config/triggerTrust";

describe("triggererBelowWriteReason", () => {
  it("says nothing when no one states who triggered the run", () => {
    expect(triggererBelowWriteReason({})).toBeUndefined();
    expect(triggererBelowWriteReason({ event: {} })).toBeUndefined();
  });

  it("trusts an OWNER comment", () => {
    expect(
      triggererBelowWriteReason({ prComment: { association: "OWNER", author: "a" } }),
    ).toBeUndefined();
  });

  it.each(["MEMBER", "COLLABORATOR"])(
    "trusts a %s comment only once the repository permission confirms write access",
    (association) => {
      const prComment = { association, author: "maya" };
      for (const collaboratorPermission of ["admin", "maintain", "write"]) {
        expect(triggererBelowWriteReason({ prComment, collaboratorPermission })).toBeUndefined();
      }
      // read-only org members and triage or read collaborators carry these labels too
      for (const collaboratorPermission of ["read", "triage", "none"]) {
        expect(triggererBelowWriteReason({ prComment, collaboratorPermission })).toMatch(
          new RegExp(`maya.*${association}.*${collaboratorPermission} permission`),
        );
      }
      // no confirmation (the lookup failed or was not made) fails closed
      expect(triggererBelowWriteReason({ prComment })).toMatch(
        new RegExp(`maya.*${association}.*could not be confirmed`),
      );
    },
  );

  it.each(["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "NONE"])(
    "names a %s comment as below write",
    (association) => {
      expect(triggererBelowWriteReason({ prComment: { association, author: "mallory" } })).toMatch(
        /mallory.*not a collaborator/,
      );
    },
  );

  it.each(["admin", "maintain", "write"])(
    "trusts a dispatched %s permission",
    (authorPermission) => {
      expect(triggererBelowWriteReason({ event: { authorPermission } })).toBeUndefined();
    },
  );

  it.each(["triage", "read", "none"])("names a dispatched %s permission", (authorPermission) => {
    expect(triggererBelowWriteReason({ event: { authorPermission }, triggerer: "eve" })).toBe(
      `the dispatched event was triggered by eve with ${authorPermission} permission, not write access`,
    );
  });
});

describe("triggererBelowWriteReason on an event that carries somebody's text", () => {
  const issueComment = (association?: string) => ({
    trigger: { eventName: "issue_comment", author: "mallory", association },
  });

  it("trusts a plain issue comment from an OWNER", () => {
    expect(triggererBelowWriteReason(issueComment("OWNER"))).toBeUndefined();
  });

  it.each(["MEMBER", "COLLABORATOR"])(
    "trusts a plain issue comment from a %s only with confirmed write access",
    (association) => {
      expect(triggererBelowWriteReason(issueComment(association))).toMatch(
        /could not be confirmed/,
      );
      expect(
        triggererBelowWriteReason({ ...issueComment(association), collaboratorPermission: "read" }),
      ).toMatch(/read permission/);
      expect(
        triggererBelowWriteReason({
          ...issueComment(association),
          collaboratorPermission: "write",
        }),
      ).toBeUndefined();
    },
  );

  it.each(["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "NONE", "MANNEQUIN"])(
    "names a plain issue comment from a %s as below write",
    (association) => {
      expect(triggererBelowWriteReason(issueComment(association))).toMatch(
        /issue_comment event is from mallory, who is not a collaborator/,
      );
    },
  );

  it.each(["issue_comment", "issues", "discussion", "discussion_comment", "pull_request_review"])(
    "treats a %s with no association as a non-collaborator's",
    (eventName) => {
      expect(triggererBelowWriteReason({ trigger: { eventName } })).toBe(
        `the ${eventName} event does not say whether an unknown author is a collaborator (bots and apps count as non-collaborators)`,
      );
    },
  );

  it("takes the unstated author from the triggerer when there is one", () => {
    expect(
      triggererBelowWriteReason({ trigger: { eventName: "issues" }, triggerer: "eve" }),
    ).toMatch(/does not say whether eve is a collaborator/);
  });

  it("is not made trusted by an association the event does not state, only by a stated write permission", () => {
    expect(
      triggererBelowWriteReason({
        trigger: { eventName: "issues" },
        event: { authorPermission: "write" },
      }),
    ).toBeUndefined();
    expect(
      triggererBelowWriteReason({
        trigger: { eventName: "issues" },
        event: { authorPermission: "read" },
        triggerer: "eve",
      }),
    ).toMatch(/read permission/);
  });

  it("leaves a pull request comment to its own association", () => {
    expect(
      triggererBelowWriteReason({
        trigger: { eventName: "issue_comment" },
        prComment: { association: "MEMBER", author: "maya" },
        collaboratorPermission: "write",
      }),
    ).toBeUndefined();
    expect(
      triggererBelowWriteReason({
        trigger: { eventName: "issue_comment" },
        prComment: { association: "NONE", author: "mallory" },
      }),
    ).toMatch(/mallory.*not a collaborator/);
  });

  it.each(["schedule", "push", "workflow_dispatch", "repository_dispatch", "merge_group"])(
    "still says nothing for a %s, which carries no text an outsider controls",
    (eventName) => {
      expect(triggererBelowWriteReason({ trigger: { eventName } })).toBeUndefined();
    },
  );

  it("treats a commit comment from a non-collaborator as below write, and a member's as trusted", () => {
    expect(
      triggererBelowWriteReason({
        trigger: { eventName: "commit_comment", association: "NONE", author: "mallory" },
      }),
    ).toMatch(/commit_comment event is from mallory, who is not a collaborator/);
    expect(
      triggererBelowWriteReason({
        trigger: { eventName: "commit_comment", association: "MEMBER", author: "maya" },
        collaboratorPermission: "maintain",
      }),
    ).toBeUndefined();
  });

  it.each(["pull_request", "pull_request_target"])(
    "treats a %s opened by a fork contributor as below write, and a collaborator's as trusted",
    (eventName) => {
      expect(
        triggererBelowWriteReason({
          trigger: { eventName, association: "CONTRIBUTOR", author: "fran" },
        }),
      ).toMatch(/fran, who is not a collaborator \(association CONTRIBUTOR/);
      expect(
        triggererBelowWriteReason({
          trigger: { eventName, association: "COLLABORATOR", author: "cy" },
          collaboratorPermission: "admin",
        }),
      ).toBeUndefined();
    },
  );

  it.each([
    "totally_new_event",
    "pull_request_review_thread",
    "release",
    "gollum",
    "check_run",
    "workflow_run",
    "workflow_call",
    "fork",
  ])(
    "restricts %s, which is not on the allow-list, unless its author is a collaborator",
    (eventName) => {
      expect(triggererBelowWriteReason({ trigger: { eventName } })).toMatch(
        /does not say whether an unknown author is a collaborator/,
      );
      expect(
        triggererBelowWriteReason({ trigger: { eventName, association: "OWNER", author: "o" } }),
      ).toBeUndefined();
    },
  );

  it("says nothing when there is no workflow event at all (a local run)", () => {
    expect(triggererBelowWriteReason({})).toBeUndefined();
  });
});
