// Golden fixes for azure: see test/harness/goldenSuite.ts. Opt in with ARKWARDEN_GOLDEN_FIXES=1.
import { vi } from "vitest";
import { registerGoldenSuite } from "../harness/goldenSuite.ts";
import { authenticatedGitStandIn } from "../harness/localRemote.ts";

vi.mock("@arkwarden/ci/gitAuth", () => ({
  $git: vi.fn(),
  $gitFetchWithDeepen: vi.fn(),
}));

import { $git } from "@arkwarden/ci/gitAuth";

vi.mocked($git).mockImplementation(authenticatedGitStandIn);

registerGoldenSuite("azure");
