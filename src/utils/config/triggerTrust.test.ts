import { describe, expect, it } from "vitest";
import { triggererBelowWriteReason } from "#app/utils/config/triggerTrust";

describe("triggererBelowWriteReason", () => {
  it("says nothing when no one states who triggered the run", () => {
    expect(triggererBelowWriteReason({})).toBeUndefined();
    expect(triggererBelowWriteReason({ event: {} })).toBeUndefined();
  });

  it.each(["OWNER", "MEMBER", "COLLABORATOR"])("trusts a %s comment", (association) => {
    expect(triggererBelowWriteReason({ prComment: { association, author: "a" } })).toBeUndefined();
  });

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
