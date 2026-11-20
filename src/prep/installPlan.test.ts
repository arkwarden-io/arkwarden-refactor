import { describe, expect, it } from "vitest";
import { planInstall, skippedInstall } from "#app/prep/installPlan";

const trusted = {
  untrustedReason: undefined,
  sandbox: "sudo-unshare",
  ci: true,
  shell: "restricted",
} as const;

describe("planInstall", () => {
  it("runs a trusted tree's install in the sandbox", () => {
    for (const sandbox of ["unshare", "sudo-unshare"] as const) {
      for (const shell of ["disabled", "restricted", "enabled"] as const) {
        expect(planInstall({ ...trusted, sandbox, shell })).toEqual({ mode: "sandbox" });
      }
    }
  });

  it("never installs an untrusted tree's dependencies, whatever the shell setting or sandbox", () => {
    for (const shell of ["disabled", "restricted", "enabled"] as const) {
      for (const sandbox of ["unshare", "sudo-unshare", "none"] as const) {
        const plan = planInstall({
          ...trusted,
          untrustedReason: "pull request #7 comes from a fork",
          sandbox,
          shell,
        });
        expect(plan.mode).toBe("skip");
        expect(plan.mode === "skip" && plan.reason).toContain("pull request #7 comes from a fork");
      }
    }
  });

  it("skips when a CI runner cannot sandbox, unless the shell is enabled", () => {
    expect(planInstall({ ...trusted, sandbox: "none", shell: "restricted" }).mode).toBe("skip");
    expect(planInstall({ ...trusted, sandbox: "none", shell: "disabled" }).mode).toBe("skip");
    expect(planInstall({ ...trusted, sandbox: "none", shell: "enabled" })).toEqual({
      mode: "host",
    });
  });

  it("outside CI follows the shell tool, which has no sandbox there either", () => {
    expect(planInstall({ ...trusted, sandbox: "none", ci: false })).toEqual({ mode: "sandbox" });
  });
});

describe("skippedInstall", () => {
  it("is reported as not run, never as a pass", () => {
    const result = skippedInstall("the tree is untrusted");
    expect(result.dependenciesInstalled).toBe(false);
    expect(result.issues[0]).toContain("not run");
    expect(result.issues[0]).toContain("neither a pass nor a failure");
    expect(result.issues[0]).toContain("the tree is untrusted");
  });
});
