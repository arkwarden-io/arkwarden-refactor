/**
 * What `prepareRuntime` hands the sandbox: the run's own network settings, not the defaults.
 *
 * The payload resolves `shell_network_allow` / `shell_network` and `tools_network`; the sandbox only
 * applies them when `prepareRuntime` passes them on, before any shell, hook or scanner starts a
 * command. A phase that dropped either call would leave the shell and the scanners on the default
 * allow-list, which looks identical until a run needs a host the repo configured.
 */
import { shellNetworkPolicy } from "@arkwarden/sandbox/network";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedPayload } from "#app/utils/config/payload";

const seen = vi.hoisted(() => ({
  payload: undefined as unknown,
  terraform: [] as unknown[],
  payloadError: undefined as Error | undefined,
  // the checkout has no credential of its own: resolving fails unless the token is there
  baseNeedsToken: false,
  baseFetchTokens: [] as (string | undefined)[],
  BaseRefUnavailableError: class extends Error {},
}));

vi.mock("#app/mcp/sandboxHost", () => ({}));
vi.mock("@arkwarden/ci/gitAuth", () => ({ resolveGit: vi.fn() }));
vi.mock("#app/utils/run/lifecycle", () => ({ pinTrustedGit: vi.fn() }));
vi.mock("#app/utils/github/token", () => ({ getJobToken: vi.fn(() => "job-token") }));
vi.mock("#app/utils/github/github", () => ({
  createOctokit: vi.fn(() => ({})),
  writeGitHubUsageSummaryToFile: vi.fn(),
}));
vi.mock("#app/utils/setup/setup", () => ({ createTempDirectory: vi.fn() }));
vi.mock("#app/utils/normalizeEnv", () => ({ normalizeEnv: vi.fn() }));
vi.mock("#app/utils/run/cloudCredentialGuard", () => ({ assertNoCloudCredentials: vi.fn() }));
vi.mock("#app/utils/cloud/runTokenClaim", () => ({ redeemRunTokenClaim: vi.fn(async () => {}) }));
vi.mock("#app/utils/cloud/runContextData", () => ({
  resolveRunContextData: vi.fn(async () => ({
    repo: { owner: "o", name: "r", data: undefined },
    repoSettings: {},
    requiredControls: [],
    moduleCredentials: [],
  })),
}));
vi.mock("#app/utils/github/triggererPermission", () => ({
  lookupTriggererPermission: vi.fn(async () => undefined),
}));
vi.mock("#app/utils/config/payload", () => ({
  resolvePromptInput: vi.fn(() => "go"),
  resolvePayload: vi.fn(() => {
    const token = process.env.ARKWARDEN_BASE_FETCH_TOKEN;
    seen.baseFetchTokens.push(token);
    if (seen.baseNeedsToken && !token) throw new seen.BaseRefUnavailableError("no credential");
    if (seen.payloadError) throw seen.payloadError;
    return seen.payload;
  }),
}));
vi.mock("#app/host/github/visibility", () => ({
  resolveRepositoryVisibility: vi.fn(() => "private"),
}));
vi.mock("#app/utils/run/findingDetails", () => ({ decideFindingDetails: vi.fn(() => "all") }));
vi.mock("#app/mcp/scope", () => ({ bindTriggeringPull: vi.fn() }));
vi.mock("#app/utils/cloud/scanSessionSeed", () => ({ seedScanSessionLibraries: vi.fn() }));
vi.mock("#app/phases/reviewEntry", () => ({
  classifyReviewEntry: vi.fn(() => ({ kind: "skip" })),
}));
vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));
vi.mock("#app/scan/index", () => ({
  BaseRefUnavailableError: seen.BaseRefUnavailableError,
  configureTerraformSandbox: vi.fn((network: unknown) => seen.terraform.push(network)),
  markRunStartedByOutsider: vi.fn(),
  markTreeUntrusted: vi.fn(),
  markTreeWritableDuringRun: vi.fn(),
  untrustedEventReason: vi.fn(() => undefined),
}));

const { prepareRuntime } = await import("#app/phases/prepareRuntime");

beforeEach(() => {
  seen.terraform.length = 0;
  seen.baseNeedsToken = false;
  seen.baseFetchTokens.length = 0;
  seen.payloadError = undefined;
  seen.payload = {
    model: "m",
    cwd: "/tmp",
    details: "auto",
    event: { trigger: "workflow_dispatch" },
    language: "en",
    shellNetwork: {
      mode: "allowlist",
      hosts: ["registry.example.test", "files.example.test"],
      extra: ["registry.example.test"],
    },
    toolsNetwork: { mode: "open" },
  } as unknown as ResolvedPayload;
});

describe("prepareRuntime", () => {
  it("applies the payload's shell network policy to the sandbox", async () => {
    await prepareRuntime();
    expect(shellNetworkPolicy()).toEqual({
      mode: "allowlist",
      hosts: ["registry.example.test", "files.example.test"],
      extra: ["registry.example.test"],
    });
  });

  it("applies the payload's tools network to the engine's Terraform and the scanners", async () => {
    await prepareRuntime();
    expect(seen.terraform).toEqual([{ mode: "open" }]);
  });
});

// the policy read at the base ref may have to fetch it. A checkout that keeps its credential needs
// nothing more, and a second one makes git send two Authorization headers, which GitHub refuses.
// On a private repository checked out with `persist-credentials: false` and no GH_TOKEN, only this
// variable gives that fetch a credential
describe("prepareRuntime's base fetch credential", () => {
  it("adds none when the checkout's own credential reads the base", async () => {
    await prepareRuntime();
    expect(seen.baseFetchTokens).toEqual([undefined]);
    expect(process.env.ARKWARDEN_BASE_FETCH_TOKEN).toBeUndefined();
  });

  it("tries again with the job token when the base cannot be read, then removes it", async () => {
    seen.baseNeedsToken = true;
    await prepareRuntime();
    expect(seen.baseFetchTokens).toEqual([undefined, "job-token"]);
    expect(process.env.ARKWARDEN_BASE_FETCH_TOKEN).toBeUndefined();
  });

  it("is removed when the second read fails too", async () => {
    seen.payloadError = new seen.BaseRefUnavailableError("base ref unavailable");
    seen.baseNeedsToken = true;
    await expect(prepareRuntime()).rejects.toThrow("base ref unavailable");
    expect(seen.baseFetchTokens).toEqual([undefined, "job-token"]);
    expect(process.env.ARKWARDEN_BASE_FETCH_TOKEN).toBeUndefined();
  });

  it("is not tried for another failure", async () => {
    seen.payloadError = new Error("bad input");
    await expect(prepareRuntime()).rejects.toThrow("bad input");
    expect(seen.baseFetchTokens).toEqual([undefined]);
  });
});
