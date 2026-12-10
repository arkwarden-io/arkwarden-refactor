import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  gateBase,
  gateBaseRef,
  recordCheckedOutPrBase,
  resetCheckedOutPrBase,
} from "#app/utils/config/gateBaseRef";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gate-base-ref-"));
});
afterEach(() => {
  resetCheckedOutPrBase();
  rmSync(dir, { recursive: true, force: true });
});

function event(payload: unknown): string {
  const path = join(dir, "event.json");
  writeFileSync(path, JSON.stringify(payload));
  return path;
}

describe("gateBaseRef", () => {
  it("is GITHUB_BASE_REF on a pull_request run", () => {
    expect(gateBaseRef({ GITHUB_BASE_REF: " main ", GITHUB_EVENT_NAME: "pull_request" })).toBe(
      "main",
    );
  });

  it.each(["pull_request_review", "pull_request_review_comment"])(
    "reads the base from the payload of a %s run, where GITHUB_BASE_REF is empty",
    (name) => {
      const path = event({ pull_request: { base: { ref: "release/1" } } });
      const env = { GITHUB_EVENT_NAME: name, GITHUB_EVENT_PATH: path };
      expect(gateBaseRef(env)).toBe("release/1");
      expect(gateBase(env)).toEqual({ kind: "base", ref: expect.any(String) });
    },
  );

  it("reads the base of the PR a workflow_run was triggered by", () => {
    const path = event({ workflow_run: { pull_requests: [{ base: { ref: "main" } }] } });
    expect(gateBaseRef({ GITHUB_EVENT_NAME: "workflow_run", GITHUB_EVENT_PATH: path })).toBe(
      "main",
    );
  });

  it("flags a PR-checkout event whose base cannot be named", () => {
    const path = event({ workflow_run: { pull_requests: [] } });
    const env = { GITHUB_EVENT_NAME: "workflow_run", GITHUB_EVENT_PATH: path };
    expect(gateBaseRef(env)).toBeUndefined();
    expect(gateBase(env)).toEqual({ kind: "none-trusted" });
    expect(gateBase({ GITHUB_EVENT_NAME: "pull_request_review" })).toEqual({
      kind: "none-trusted",
    });
  });

  it("is undefined on a push, which is the reviewed state itself", () => {
    expect(gateBaseRef({ GITHUB_EVENT_NAME: "push" })).toBeUndefined();
    expect(gateBase({ GITHUB_EVENT_NAME: "push" })).toEqual({ kind: "not-a-pr" });
    expect(gateBase({})).toEqual({ kind: "not-a-pr" });
  });

  it("follows a checkout_pr: an issue_comment run reaches the PR's code only through it", () => {
    const env = { GITHUB_EVENT_NAME: "issue_comment" };
    expect(gateBaseRef(env)).toBeUndefined();
    recordCheckedOutPrBase("main");
    expect(gateBaseRef(env)).toBe("main");
    expect(gateBase(env)).toEqual({ kind: "base", ref: "main" });
  });

  it("names the base of a pull_request run", () => {
    expect(gateBase({ GITHUB_BASE_REF: "main", GITHUB_EVENT_NAME: "pull_request" })).toEqual({
      kind: "base",
      ref: "main",
    });
  });
});

describe("gateBase on an Azure Pipelines pull request build", () => {
  const ADO = { BUILD_REASON: "PullRequest", SYSTEM_PULLREQUEST_PULLREQUESTID: "22" };

  it("names the target branch, with its refs/heads/ prefix removed", () => {
    const env = { ...ADO, SYSTEM_PULLREQUEST_TARGETBRANCH: "refs/heads/release/1" };
    expect(gateBaseRef(env)).toBe("release/1");
    expect(gateBase(env)).toEqual({ kind: "base", ref: "release/1" });
  });

  it("trusts nothing from the tree when a pull request build names no target", () => {
    expect(gateBase(ADO)).toEqual({ kind: "none-trusted" });
    expect(gateBase({ BUILD_REASON: "PullRequest" })).toEqual({ kind: "none-trusted" });
  });

  it("is not a pull request on a CI or manual build", () => {
    expect(gateBase({ BUILD_REASON: "IndividualCI", TF_BUILD: "True" })).toEqual({
      kind: "not-a-pr",
    });
  });
});
