import { describe, expect, it } from "vitest";
import { hasWriteRole, repositoryRole } from "#app/utils/github/repositoryRole";

describe("repositoryRole", () => {
  it("reads a role GitHub defines from role_name", () => {
    expect(repositoryRole({ role_name: "Maintain", permission: "write" })).toBe("maintain");
    expect(repositoryRole({ role_name: "triage", permission: "read" })).toBe("triage");
  });

  it("reads a custom role by the legacy permission it builds on", () => {
    expect(repositoryRole({ role_name: "release-manager", permission: "write" })).toBe("write");
  });

  it("is no role when neither field names one", () => {
    expect(repositoryRole({ role_name: "release-manager", permission: "none" })).toBeUndefined();
    expect(repositoryRole({ role_name: "release-manager" })).toBeUndefined();
    expect(repositoryRole({ permission: null, role_name: null })).toBeUndefined();
  });
});

describe("hasWriteRole", () => {
  it.each(["write", "maintain", "admin"])("accepts %s", (role) => {
    expect(hasWriteRole({ role_name: role, permission: role })).toBe(true);
  });

  it.each(["read", "triage", "none", ""])("refuses %s", (role) => {
    expect(hasWriteRole({ role_name: role, permission: role })).toBe(false);
  });

  it("accepts a custom role built on write and refuses one built on read or on nothing known", () => {
    expect(hasWriteRole({ role_name: "deployer", permission: "write" })).toBe(true);
    expect(hasWriteRole({ role_name: "deployer", permission: "read" })).toBe(false);
    expect(hasWriteRole({ role_name: "deployer" })).toBe(false);
  });
});
