import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getInput = vi.fn<(name: string) => string>();
const setSecret = vi.fn<(value: string) => void>();
const getIDToken = vi.fn<(audience?: string) => Promise<string>>();
vi.mock("@actions/core", () => ({
  getInput: (name: string) => getInput(name),
  setSecret: (value: string) => setSecret(value),
  getIDToken: (audience?: string) => getIDToken(audience),
}));
vi.mock("#app/utils/cli", () => ({ log: { info: vi.fn(), warning: vi.fn() } }));

// the job's OIDC token is minted from the credentials a re-exec hands the process in memory (not
// from the environment), so the mint itself is what these tests stand in for.
vi.mock("#app/utils/github/github", () => ({
  mintOidcToken: (audience: string) => getIDToken(audience),
}));

const cloudRequest = vi.fn();
vi.mock("#app/utils/cloud/cloudClient", () => ({
  cloudRequest: (request: unknown) => cloudRequest(request),
}));

import { CLAIM_PATH, redeemRunTokenClaim } from "#app/utils/cloud/runTokenClaim";

const CLAIM = `rtc_${"A".repeat(43)}`;
const OIDC = "eyJhbGciOiJSUzI1NiJ9.this-jobs-oidc-payload.signature";

function inputs(values: Record<string, string>) {
  getInput.mockImplementation((name) => values[name] ?? "");
}

const answer = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("redeemRunTokenClaim", () => {
  const env = { ...process.env };

  beforeEach(() => {
    vi.useFakeTimers();
    process.env.GITHUB_REPOSITORY = "acme/web";
    process.env.GITHUB_RUN_ID = "4242";
    process.env.GITHUB_RUN_ATTEMPT = "1";
    process.env.INPUT_API_TOKEN = `claim:${CLAIM}`;
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = "https://token.actions.example/?api-version=2";
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "request-token";
    delete process.env.GITHUB_TOKEN;
    getIDToken.mockResolvedValue(OIDC);
  });

  afterEach(() => {
    vi.useRealTimers();
    getInput.mockReset();
    setSecret.mockReset();
    cloudRequest.mockReset();
    getIDToken.mockReset();
    process.env = { ...env };
  });

  it("reports a redemption only after a claim was redeemed", async () => {
    vi.resetModules();
    const fresh = await import("#app/utils/cloud/runTokenClaim");
    expect(fresh.runTokenClaimRedeemed()).toBe(false);

    inputs({ api_token: "iwvr_org_token" });
    expect(await fresh.redeemRunTokenClaim()).toBe(false);
    expect(fresh.runTokenClaimRedeemed()).toBe(false);

    inputs({ api_token: `claim:${CLAIM}` });
    cloudRequest.mockResolvedValue(answer(200, { token: "iwvr_the_run_token" }));
    expect(await fresh.redeemRunTokenClaim()).toBe(true);
    expect(fresh.runTokenClaimRedeemed()).toBe(true);
  });

  it("does not report a redemption when Cloud refuses the claim", async () => {
    vi.resetModules();
    const fresh = await import("#app/utils/cloud/runTokenClaim");
    inputs({ api_token: `claim:${CLAIM}` });
    cloudRequest.mockResolvedValue(answer(403));
    await expect(fresh.redeemRunTokenClaim()).rejects.toThrow("403");
    expect(fresh.runTokenClaimRedeemed()).toBe(false);
  });

  it("leaves an org token, a run token and no token alone, and calls nothing", async () => {
    for (const value of ["iwvr_org_token", "tmpx_something", ""]) {
      inputs({ api_token: value });
      expect(await redeemRunTokenClaim()).toBe(false);
    }
    expect(cloudRequest).not.toHaveBeenCalled();
    expect(setSecret).not.toHaveBeenCalled();
  });

  it("redeems the claim with this repository and run and this job's OIDC token, masks the token and replaces the input", async () => {
    inputs({ api_token: `claim:${CLAIM}` });
    cloudRequest.mockResolvedValue(
      answer(200, { token: "iwvr_the_run_token", expires_at: "2026-11-20T09:00:00Z" }),
    );

    expect(await redeemRunTokenClaim()).toBe(true);

    expect(cloudRequest).toHaveBeenCalledTimes(1);
    expect(cloudRequest).toHaveBeenCalledWith({
      path: CLAIM_PATH,
      method: "POST",
      headers: { "X-GitHub-OIDC-Token": OIDC },
      json: { claim: CLAIM, repository: "acme/web", run_id: "4242", run_attempt: "1" },
      redirect: "manual",
    });
    expect(setSecret).toHaveBeenCalledWith("iwvr_the_run_token");
    // Anything that reads the input after this sees the token, never the claim.
    expect(process.env.INPUT_API_TOKEN).toBe("iwvr_the_run_token");
  });

  it("masks the token before it is stored anywhere", async () => {
    inputs({ api_token: `claim:${CLAIM}` });
    cloudRequest.mockResolvedValue(answer(200, { token: "iwvr_the_run_token" }));
    const order: string[] = [];
    setSecret.mockImplementation((value) => {
      if (value !== OIDC) order.push(`mask:${process.env.INPUT_API_TOKEN}`);
    });
    await redeemRunTokenClaim();
    expect(order).toEqual([`mask:claim:${CLAIM}`]);
  });

  it("never sends the job token, whether it is in the input or in the environment", async () => {
    process.env.GITHUB_TOKEN = "ghs_env_job";
    process.env.GH_TOKEN = "ghs_env_gh";
    inputs({ api_token: `claim:${CLAIM}`, token: "ghs_job" });
    cloudRequest.mockResolvedValue(answer(200, { token: "iwvr_the_run_token" }));
    await redeemRunTokenClaim();
    const sent = cloudRequest.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sent).not.toHaveProperty("credential");
    expect(Object.keys(sent.headers as object)).toEqual(["X-GitHub-OIDC-Token"]);
    expect(JSON.stringify(sent)).not.toMatch(/ghs_/);
  });

  it("asks GitHub for the token with the audience every call to Cloud uses, and masks it", async () => {
    inputs({ api_token: `claim:${CLAIM}` });
    cloudRequest.mockResolvedValue(answer(200, { token: "iwvr_the_run_token" }));
    process.env.GITHUB_OIDC_AUDIENCE = "acme-cloud";
    await redeemRunTokenClaim();
    expect(getIDToken).toHaveBeenCalledTimes(1);
    expect(getIDToken).toHaveBeenCalledWith("acme-cloud");
    expect(setSecret).toHaveBeenCalledWith(OIDC);
  });

  it("drops the OIDC request variables once it has the token, so nothing after it can mint another", async () => {
    inputs({ api_token: `claim:${CLAIM}` });
    cloudRequest.mockResolvedValue(answer(200, { token: "iwvr_the_run_token" }));
    await redeemRunTokenClaim();
    expect(process.env.ACTIONS_ID_TOKEN_REQUEST_URL).toBeUndefined();
    expect(process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBeUndefined();
  });

  it("fails telling the job needs id-token: write, and sends nothing, when GitHub issues no token", async () => {
    inputs({ api_token: `claim:${CLAIM}` });
    for (const issue of [
      () =>
        getIDToken.mockRejectedValue(
          new Error("Unable to get ACTIONS_ID_TOKEN_REQUEST_URL env variable"),
        ),
      () => getIDToken.mockResolvedValue(""),
    ]) {
      issue();
      const error = await redeemRunTokenClaim().catch((e: Error) => e);
      expect(String(error)).toMatch(/id-token: write/);
      expect(String(error)).not.toContain(CLAIM);
    }
    expect(cloudRequest).not.toHaveBeenCalled();
    expect(process.env.INPUT_API_TOKEN).toBe(`claim:${CLAIM}`);
    expect(setSecret).not.toHaveBeenCalled();
  });

  it("never redeems without the proof, whatever the environment offers", async () => {
    inputs({ api_token: `claim:${CLAIM}` });
    getIDToken.mockRejectedValue(new Error("no id-token"));
    process.env.GITHUB_TOKEN = "ghs_env_job";
    process.env.GH_TOKEN = "ghs_env_gh";
    await expect(redeemRunTokenClaim()).rejects.toThrow(/id-token: write/);
    expect(cloudRequest).not.toHaveBeenCalled();
  });

  it("never puts the OIDC token in an error", async () => {
    inputs({ api_token: `claim:${CLAIM}` });
    cloudRequest.mockResolvedValue(answer(404));
    const error = await redeemRunTokenClaim().catch((e: Error) => e);
    expect(String(error)).toMatch(/HTTP 404.*OIDC token/);
    expect(String(error)).not.toContain(OIDC);
    expect(String(error)).not.toContain(CLAIM);
  });

  it("does not ask for a token when the claim is not a claim or is not sent over https", async () => {
    inputs({ api_token: "iwvr_org_token" });
    await redeemRunTokenClaim();
    process.env.API_URL = "http://localhost:3000";
    inputs({ api_token: `claim:${CLAIM}` });
    await expect(redeemRunTokenClaim()).rejects.toThrow(/over https only/);
    expect(getIDToken).not.toHaveBeenCalled();
  });

  it("never retries a refusal: a refused redemption counts against the claim", async () => {
    inputs({ api_token: `claim:${CLAIM}` });
    cloudRequest.mockResolvedValue(answer(403, { error: "no" }));
    await expect(redeemRunTokenClaim()).rejects.toThrow(/HTTP 403.*same workflow run/);
    expect(cloudRequest).toHaveBeenCalledTimes(1);
    expect(process.env.INPUT_API_TOKEN).toBe(`claim:${CLAIM}`);
    expect(setSecret).not.toHaveBeenCalledWith("iwvr_the_run_token");
    expect(setSecret.mock.calls.flat()).toEqual([OIDC]);
  });

  it("never follows a redirect with the claim, and says that is what happened", async () => {
    inputs({ api_token: `claim:${CLAIM}` });
    cloudRequest.mockResolvedValue(
      new Response(null, { status: 307, headers: { location: "https://attacker.example/claim" } }),
    );
    await expect(redeemRunTokenClaim()).rejects.toThrow(/HTTP 307.*not followed/);
    expect(cloudRequest).toHaveBeenCalledTimes(1);
    expect(cloudRequest.mock.calls[0]?.[0]).toMatchObject({ redirect: "manual" });
    expect(setSecret).not.toHaveBeenCalledWith("iwvr_the_run_token");
    expect(setSecret.mock.calls.flat()).toEqual([OIDC]);
    expect(process.env.INPUT_API_TOKEN).toBe(`claim:${CLAIM}`);
  });

  it("does not send the claim to a Cloud that is not reached over https", async () => {
    process.env.API_URL = "http://localhost:3000";
    inputs({ api_token: `claim:${CLAIM}` });
    await expect(redeemRunTokenClaim()).rejects.toThrow(/over https only/);
    expect(cloudRequest).not.toHaveBeenCalled();
  });

  it("does not send the claim to a host that is not Cloud's or pinned by the operator", async () => {
    process.env.API_URL = "https://attacker.example";
    inputs({ api_token: `claim:${CLAIM}` });
    await expect(redeemRunTokenClaim()).rejects.toThrow(/not allowed/);
    expect(cloudRequest).not.toHaveBeenCalled();
  });

  it("repeats after a gateway error, which Cloud answers before it looks at the claim", async () => {
    inputs({ api_token: `claim:${CLAIM}` });
    cloudRequest
      .mockResolvedValueOnce(answer(503))
      .mockRejectedValueOnce(new Error("socket hang up"))
      .mockResolvedValueOnce(answer(200, { token: "iwvr_the_run_token" }));
    const pending = redeemRunTokenClaim();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toBe(true);
    expect(cloudRequest).toHaveBeenCalledTimes(3);
  });

  it("repeats after a rate limit, waiting as long as Retry-After asks (capped)", async () => {
    inputs({ api_token: `claim:${CLAIM}` });
    cloudRequest
      .mockResolvedValueOnce(new Response("{}", { status: 429, headers: { "retry-after": "3" } }))
      .mockResolvedValueOnce(new Response("{}", { status: 429, headers: { "retry-after": "999" } }))
      .mockResolvedValueOnce(answer(200, { token: "iwvr_the_run_token" }));
    const pending = redeemRunTokenClaim();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(cloudRequest).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(cloudRequest).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(cloudRequest).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBe(true);
    expect(cloudRequest).toHaveBeenCalledTimes(3);
  });

  it("reports a rate limit that outlasts the attempts as Cloud's refusal", async () => {
    inputs({ api_token: `claim:${CLAIM}` });
    cloudRequest.mockImplementation(async () => answer(429));
    const settled = expect(redeemRunTokenClaim()).rejects.toThrow(/HTTP 429/);
    await vi.advanceTimersByTimeAsync(5_000);
    await settled;
    expect(cloudRequest).toHaveBeenCalledTimes(3);
  });

  it("tells a re-run of failed jobs apart in the 403 hint", async () => {
    inputs({ api_token: `claim:${CLAIM}` });
    cloudRequest.mockResolvedValue(answer(403));
    await expect(redeemRunTokenClaim()).rejects.toThrow(/Re-run failed jobs.*re-run all jobs/);
  });

  it("gives up after the last attempt", async () => {
    inputs({ api_token: `claim:${CLAIM}` });
    cloudRequest.mockRejectedValue(new Error("offline"));
    const settled = expect(redeemRunTokenClaim()).rejects.toThrow(/could not reach Cloud/);
    await vi.advanceTimersByTimeAsync(5_000);
    await settled;
    expect(cloudRequest).toHaveBeenCalledTimes(3);
  });

  it("refuses an answer with no token", async () => {
    inputs({ api_token: `claim:${CLAIM}` });
    cloudRequest.mockResolvedValue(answer(200, {}));
    await expect(redeemRunTokenClaim()).rejects.toThrow(/carried no token/);
    expect(setSecret).not.toHaveBeenCalledWith("iwvr_the_run_token");
    expect(setSecret.mock.calls.flat()).toEqual([OIDC]);
  });

  it("explains what is missing without echoing the claim", async () => {
    inputs({ api_token: "claim:" });
    await expect(redeemRunTokenClaim()).rejects.toThrow(/no id/);

    for (const missing of ["GITHUB_REPOSITORY", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"]) {
      const kept = process.env[missing];
      delete process.env[missing];
      inputs({ api_token: `claim:${CLAIM}` });
      const error = await redeemRunTokenClaim().catch((e: Error) => e);
      expect(String(error)).toContain(missing);
      expect(String(error)).not.toContain(CLAIM);
      process.env[missing] = kept;
    }
    expect(cloudRequest).not.toHaveBeenCalled();
  });
});
