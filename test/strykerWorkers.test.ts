// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Stryker runs Vitest in worker threads, where `process.chdir()` throws. One such test left in
 * its run fails the initial pass, and the weekly mutation run scores nothing.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

/** Skipped where the gitleaks binary is absent, as it is on the mutation runner. */
const SKIPPED_THERE = ["src/mcp/guardrails/secretScan.gitleaks.test.ts"];

describe("the Stryker run", () => {
  it("leaves out every test file that changes directory", () => {
    const config = readFileSync(join(root, "vitest.stryker.config.ts"), "utf8");
    const missing = ["src", "test"]
      .flatMap((dir) =>
        readdirSync(join(root, dir), { recursive: true, encoding: "utf8" }).map(
          (name) => `${dir}/${name.replace(/\\/g, "/")}`,
        ),
      )
      .filter((file) => file.endsWith(".test.ts") && !file.includes("/fixtures/"))
      .filter((file) =>
        /^(?!\s*(?:\/\/|\*)).*\bprocess\.chdir\(\w/m.test(readFileSync(join(root, file), "utf8")),
      )
      .filter((file) => !config.includes(`"${file}"`) && !SKIPPED_THERE.includes(file));
    expect(missing).toEqual([]);
  });
});
