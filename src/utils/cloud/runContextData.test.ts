import { beforeEach, describe, expect, it, vi } from "vitest";

// run-context is the run's first Cloud call. It must use the `api_token` as the
// bearer when present (the org-token reporting path) — otherwise the org-token path
// 401s on run-context and silently loses Cloud policy/settings. These tests pin that
// bearer-selection so the regression that the live token-path run surfaced can't return.
const getInput = vi.fn<(name: string) => string>();
const getIDToken = vi.fn<() => Promise<string>>();
const setSecret = vi.fn<(value: string) => void>();
vi.mock("@actions/core", () => ({
  getInput: (n: string) => getInput(n),
  getIDToken: () => getIDToken(),
  setSecret: (v: string) => setSecret(v),
}));

const fetchRunContext = vi.fn();
vi.mock("#app/utils/cloud/runContext", () => ({
  fetchRunContext: (a: unknown) => fetchRunContext(a),
}));
vi.mock("#app/utils/github/github", () => ({
  mintOidcToken: () => getIDToken(),
  parseRepoContext: () => ({ owner: "acme", name: "infra" }),
}));
vi.mock("#app/utils/cloud/apiUrl", () => ({
  cloudOidcAudience: () => "arkwarden-api",
}));
vi.mock("#app/utils/cli", () => ({ log: { info: vi.fn(), warning: vi.fn() } }));

import { resolveRunContextData } from "#app/utils/cloud/runContextData";

const octokit = {
  repos: { get: vi.fn(async () => ({ data: { full_name: "acme/infra" } })) },
} as never;

const RC = {
  settings: {},
  apiToken: "",
  oss: true,
  plan: "none",
  requiredControls: [],
};

beforeEach(() => {
  getInput.mockReturnValue("");
  getIDToken.mockRejectedValue(new Error("no oidc"));
  fetchRunContext.mockReset().mockResolvedValue(RC);
});

describe("resolveRunContextData — Cloud bearer selection", () => {
  it("uses the api_token as the run-context bearer when set (org-token path)", async () => {
    getInput.mockImplementation((n) => (n === "api_token" ? "akw_orgtoken" : ""));

    await resolveRunContextData({ octokit, token: "ghs_jobtoken" });

    expect(fetchRunContext).toHaveBeenCalledWith(
      expect.objectContaining({ token: "akw_orgtoken" }),
    );
  });

  it("authenticates with the OIDC token alone when no api_token is set (App path)", async () => {
    getIDToken.mockResolvedValue("eyJ.oidc");

    await resolveRunContextData({ octokit, token: "ghs_jobtoken" });

    const sent = fetchRunContext.mock.calls[0]?.[0] as { token?: string; oidcToken?: string };
    expect(sent.oidcToken).toBe("eyJ.oidc");
    // the workflow's job token must never be handed to the Cloud call
    expect(sent.token).toBeUndefined();
  });

  it("masks the run token the Cloud mints, as it does the org token", async () => {
    fetchRunContext.mockResolvedValue({ ...RC, apiToken: "akw_minted_run_token" });

    await resolveRunContextData({ octokit, token: "ghs_jobtoken" });

    expect(setSecret).toHaveBeenCalledWith("akw_minted_run_token");
  });

  it("passes on the organisation's approved modules, and nothing when there are none", async () => {
    expect(await resolveRunContextData({ octokit, token: "t" })).not.toHaveProperty(
      "moduleCatalogue",
    );
    fetchRunContext.mockResolvedValue({ ...RC, moduleCatalogue: "acme/vpc/aws" });
    const data = await resolveRunContextData({ octokit, token: "t" });
    expect(data.moduleCatalogue).toBe("acme/vpc/aws");
  });

  it("tells run-context whether the fix_memory input is on", async () => {
    await resolveRunContextData({ octokit, token: "ghs_jobtoken" });
    expect(fetchRunContext).toHaveBeenLastCalledWith(expect.objectContaining({ fixMemory: false }));

    getInput.mockImplementation((n) => (n === "fix_memory" ? " True " : ""));
    await resolveRunContextData({ octokit, token: "ghs_jobtoken" });
    expect(fetchRunContext).toHaveBeenLastCalledWith(expect.objectContaining({ fixMemory: true }));
  });

  it("never passes the job token on, even when there is no other credential", async () => {
    await resolveRunContextData({ octokit, token: "ghs_jobtoken" });

    const sent = fetchRunContext.mock.calls[0]?.[0] as { token?: string };
    expect(sent.token).toBeUndefined();
  });
});
