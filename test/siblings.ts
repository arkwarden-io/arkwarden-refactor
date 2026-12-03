import { existsSync } from "node:fs";
import { describe, it } from "vitest";

/**
 * The cross-repo contract tests compare this repo's fixtures with the ones in a sibling
 * checkout (`../arkwarden-cloud`). Locally a missing sibling skips the comparison, and says
 * so in the report; CI checks the sibling out and sets CROSS_REPO_REQUIRED=1, and then a
 * missing sibling is a failure, so the comparison can never go quiet there.
 */
export function crossRepoRequired(env: Record<string, string | undefined> = process.env): boolean {
  return /^(1|true)$/i.test(env.CROSS_REPO_REQUIRED ?? "");
}

/** what a comparison does: `run` with its sibling, `fail` without it where CI requires it, else `skip`. */
export function siblingMode(
  siblingPath: string,
  env: Record<string, string | undefined> = process.env,
): "run" | "fail" | "skip" {
  if (existsSync(siblingPath)) return "run";
  return crossRepoRequired(env) ? "fail" : "skip";
}

/** `describe`, for a comparison that needs `siblingPath`: skipped when it is absent, unless CI requires it. */
export function describeWithSibling(name: string, siblingPath: string, body: () => void): void {
  const mode = siblingMode(siblingPath);
  if (mode === "run") {
    describe(name, body);
  } else if (mode === "fail") {
    describe(name, () => {
      it("has the sibling checkout", () => {
        throw new Error(
          `${siblingPath} is missing, and CROSS_REPO_REQUIRED is set: fix the sibling checkout in CI rather than unset the flag`,
        );
      });
    });
  } else {
    describe.skip(name, body);
  }
}
