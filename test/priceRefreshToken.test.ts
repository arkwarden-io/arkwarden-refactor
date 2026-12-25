// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A pull request opened with GITHUB_TOKEN triggers no workflows, so a price refresh opened that
 * way arrives with no checks. The workflow must say the token is missing, not fall back.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const workflow = readFileSync(
  join(
    fileURLToPath(new URL("..", import.meta.url)),
    ".github",
    "workflows",
    "refresh-price-snapshots.yml",
  ),
  "utf8",
);

describe("refresh-price-snapshots.yml", () => {
  it("never pushes or opens the pull request with GITHUB_TOKEN", () => {
    expect(workflow).not.toMatch(/secrets\.GITHUB_TOKEN|github\.token/);
    expect(workflow).not.toMatch(/: write$/m);
  });

  it("fails with a message naming the secret before it pushes", () => {
    const check = workflow.indexOf('if [ -z "$GH_TOKEN" ]; then');
    expect(check).toBeGreaterThan(-1);
    expect(workflow.slice(check, workflow.indexOf("push --force-with-lease"))).toMatch(
      /::error::.*PRICE_REFRESH_TOKEN is not set[\s\S]*exit 1/,
    );
  });
});
