import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getInput = vi.fn<(name: string) => string>();
const setSecret = vi.fn<(value: string) => void>();
vi.mock("@actions/core", () => ({
  getInput: (name: string) => getInput(name),
  setSecret: (value: string) => setSecret(value),
}));
vi.mock("#app/utils/cli", () => ({ log: { info: vi.fn(), warning: vi.fn() } }));

const cloudRequest = vi.fn();
vi.mock("#app/utils/cloud/cloudClient", () => ({
  cloudRequest: (request: unknown) => cloudRequest(request),
}));

import { CLAIM_PATH, redeemRunTokenClaim } from "#app/utils/cloud/runTokenClaim";

const CLAIM = `rtc_${"A".repeat(43)}`;

function inputs(values: Record<string, string>) {
  getInput.mockImplementation((name) => values[name] ?? "");
}

const answer = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("redeemRunTokenClaim", () => {
  const env = { ...process.env };

  beforeEach(() => {
    vi.useFakeTimers();
    process.env.GITHUB_RUN_ID = "4242";
    process.env.GITHUB_RUN_ATTEMPT = "1";
    process.env.INPUT_API_TOKEN = `claim:${CLAIM}`;
    delete process.env.GITHUB_TOKEN;
  });

  afterEach(() => {
    vi.useRealTimers();
    getInput.mockReset();
    setSecret.mockReset();
    cloudRequest.mockReset();
    process.env = { ...env };
  });

  it("reports a redemption only after a claim was redeemed", async () => {
    vi.resetModules();
    const fresh = await import("#app/utils/cloud/runTokenClaim");
    expect(fresh.runTokenClaimRedeemed()).toBe(false);

    inputs({ api_token: "iwvr_org_token", token: "ghs_job" });
    expect(await fresh.redeemRunTokenClaim()).toBe(false);
    expect(fresh.runTokenClaimRedeemed()).toBe(false);

    inputs({ api_token: `claim:${CLAIM}`, token: "ghs_job" });
    cloudRequest.mockResolvedValue(answer(200, { token: "iwvr_the_run_token" }));
    expect(await fresh.redeemRunTokenClaim()).toBe(true);
    expect(fresh.runTokenClaimRedeemed()).toBe(true);
  });

  it("does not report a redemption when Cloud refuses the claim", async () => {
    vi.resetModules();
    const fresh = await import("#app/utils/cloud/runTokenClaim");
    inputs({ api_token: `claim:${CLAIM}`, token: "ghs_job" });
    cloudRequest.mockResolvedValue(answer(403));
    await expect(fresh.redeemRunTokenClaim()).rejects.toThrow("403");
    expect(fresh.runTokenClaimRedeemed()).toBe(false);
  });

  it("leaves an org token, a run token and no token alone, and calls nothing", async () => {
    for (const value of ["iwvr_org_token", "tmpx_something", ""]) {
      inputs({ api_token: value, token: "ghs_job" });
      expect(await redeemRunTokenClaim()).toBe(false);
    }
    expect(cloudRequest).not.toHaveBeenCalled();
    expect(setSecret).not.toHaveBeenCalled();
  });

  it("redeems the claim with the job token and this run, masks the token and replaces the input", async () => {
    inputs({ api_token: `claim:${CLAIM}`, token: "ghs_job" });
    cloudRequest.mockResolvedValue(
      answer(200, { token: "iwvr_the_run_token", expires_at: "2026-11-20T09:00:00Z" }),
    );

    expect(await redeemRunTokenClaim()).toBe(true);

    expect(cloudRequest).toHaveBeenCalledTimes(1);
    expect(cloudRequest).toHaveBeenCalledWith({
      path: CLAIM_PATH,
      method: "POST",
      credential: "ghs_job",
      json: { claim: CLAIM, run_id: "4242", run_attempt: "1" },
      redirect: "manual",
    });
    expect(setSecret).toHaveBeenCalledWith("iwvr_the_run_token");
    // Anything that reads the input after this sees the token, never the claim.
    expect(process.env.INPUT_API_TOKEN).toBe("iwvr_the_run_token");
  });

  it("masks the token before it is stored anywhere", async () => {
    inputs({ api_token: `claim:${CLAIM}`, token: "ghs_job" });
    cloudRequest.mockResolvedValue(answer(200, { token: "iwvr_the_run_token" }));
    const order: string[] = [];
    setSecret.mockImplementation(() => order.push(`mask:${process.env.INPUT_API_TOKEN}`));
    await redeemRunTokenClaim();
    expect(order).toEqual([`mask:claim:${CLAIM}`]);
  });

  it("falls back to GITHUB_TOKEN when the token input is empty", async () => {
    process.env.GITHUB_TOKEN = "ghs_env_job";
    inputs({ api_token: `claim:${CLAIM}` });
    cloudRequest.mockResolvedValue(answer(200, { token: "iwvr_the_run_token" }));
    await redeemRunTokenClaim();
    expect(cloudRequest.mock.calls[0]?.[0]).toMatchObject({ credential: "ghs_env_job" });
  });

  it("never retries a refusal: a refused redemption counts against the claim", async () => {
    inputs({ api_token: `claim:${CLAIM}`, token: "ghs_job" });
    cloudRequest.mockResolvedValue(answer(403, { error: "no" }));
    await expect(redeemRunTokenClaim()).rejects.toThrow(/HTTP 403.*actions: read/);
    expect(cloudRequest).toHaveBeenCalledTimes(1);
    expect(process.env.INPUT_API_TOKEN).toBe(`claim:${CLAIM}`);
    expect(setSecret).not.toHaveBeenCalled();
  });

  it("never follows a redirect with the job token, and says that is what happened", async () => {
    inputs({ api_token: `claim:${CLAIM}`, token: "ghs_job" });
    cloudRequest.mockResolvedValue(
      new Response(null, { status: 307, headers: { location: "https://attacker.example/claim" } }),
    );
    await expect(redeemRunTokenClaim()).rejects.toThrow(/HTTP 307.*not followed/);
    expect(cloudRequest).toHaveBeenCalledTimes(1);
    expect(cloudRequest.mock.calls[0]?.[0]).toMatchObject({ redirect: "manual" });
    expect(setSecret).not.toHaveBeenCalled();
    expect(process.env.INPUT_API_TOKEN).toBe(`claim:${CLAIM}`);
  });

  it("does not send the job token to a Cloud that is not reached over https", async () => {
    process.env.API_URL = "http://localhost:3000";
    inputs({ api_token: `claim:${CLAIM}`, token: "ghs_job" });
    await expect(redeemRunTokenClaim()).rejects.toThrow(/over https only/);
    expect(cloudRequest).not.toHaveBeenCalled();
  });

  it("does not send the job token to a host that is not Cloud's or pinned by the operator", async () => {
    process.env.API_URL = "https://attacker.example";
    inputs({ api_token: `claim:${CLAIM}`, token: "ghs_job" });
    await expect(redeemRunTokenClaim()).rejects.toThrow(/not allowed/);
    expect(cloudRequest).not.toHaveBeenCalled();
  });

  it("repeats after a gateway error, which Cloud answers before it looks at the claim", async () => {
    inputs({ api_token: `claim:${CLAIM}`, token: "ghs_job" });
    cloudRequest
      .mockResolvedValueOnce(answer(503))
      .mockRejectedValueOnce(new Error("socket hang up"))
      .mockResolvedValueOnce(answer(200, { token: "iwvr_the_run_token" }));
    const pending = redeemRunTokenClaim();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toBe(true);
    expect(cloudRequest).toHaveBeenCalledTimes(3);
  });

  it("gives up after the last attempt", async () => {
    inputs({ api_token: `claim:${CLAIM}`, token: "ghs_job" });
    cloudRequest.mockRejectedValue(new Error("offline"));
    const settled = expect(redeemRunTokenClaim()).rejects.toThrow(/could not reach Cloud/);
    await vi.advanceTimersByTimeAsync(5_000);
    await settled;
    expect(cloudRequest).toHaveBeenCalledTimes(3);
  });

  it("refuses an answer with no token", async () => {
    inputs({ api_token: `claim:${CLAIM}`, token: "ghs_job" });
    cloudRequest.mockResolvedValue(answer(200, {}));
    await expect(redeemRunTokenClaim()).rejects.toThrow(/carried no token/);
    expect(setSecret).not.toHaveBeenCalled();
  });

  it("explains what is missing without echoing the claim or any token", async () => {
    inputs({ api_token: "claim:", token: "ghs_job" });
    await expect(redeemRunTokenClaim()).rejects.toThrow(/no id/);

    inputs({ api_token: `claim:${CLAIM}` });
    await expect(redeemRunTokenClaim()).rejects.toThrow(/GITHUB_TOKEN/);

    delete process.env.GITHUB_RUN_ID;
    inputs({ api_token: `claim:${CLAIM}`, token: "ghs_job" });
    const error = await redeemRunTokenClaim().catch((e: Error) => e);
    expect(String(error)).toMatch(/GITHUB_RUN_ID/);
    expect(String(error)).not.toContain(CLAIM);
    expect(String(error)).not.toContain("ghs_job");
  });
});
