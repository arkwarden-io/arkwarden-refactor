// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Whether this run refuses to start any command outside the sandbox. The sandbox package reads no
 * variable of its own for it (`SandboxHost.requireSandbox`), so the Action reads its workflow
 * input `require_sandbox` and the variable `ARKWARDEN_REQUIRE_SANDBOX` and hands the package a
 * boolean (`src/mcp/sandboxHost.ts`). Either one turns it on; both are strict, because a typo
 * that read as "off" would leave commands unsandboxed on a runner the sandbox does not
 * recognise without a word.
 */
import { ENV_PREFIX } from "#app/brand";
import { actionEnv } from "#app/utils/processEnv";

/** The workflow input, as the runner exposes it to the process. */
const REQUIRE_SANDBOX_INPUT = "require_sandbox";
/** The environment variable that switches it on the same way. */
const REQUIRE_SANDBOX_ENV = `${ENV_PREFIX}REQUIRE_SANDBOX`;

/**
 * One value of the option: `true` / `1` is on, `false` / `0` is off, unset or empty is off, case
 * and surrounding space ignored. Anything else throws, naming where it was read.
 */
export function parseRequireSandbox(source: string, raw: string | undefined): boolean {
  const text = raw?.trim().toLowerCase();
  if (!text || text === "false" || text === "0") return false;
  if (text === "true" || text === "1") return true;
  throw new Error(
    `invalid ${source}: "${raw?.trim()}" is not a boolean. Use true or false (or 1 or 0); an ` +
      "option that cannot be read is refused, not taken as off, because off lets a command run " +
      "unsandboxed on a runner the sandbox does not recognise.",
  );
}

/** The option from the workflow input and the variable: on when either is on. */
export function resolveRequireSandbox(
  input: string | undefined = actionEnv.INPUT_REQUIRE_SANDBOX,
  env: string | undefined = actionEnv.ARKWARDEN_REQUIRE_SANDBOX,
): boolean {
  const fromInput = parseRequireSandbox(`${REQUIRE_SANDBOX_INPUT} input`, input);
  const fromEnv = parseRequireSandbox(REQUIRE_SANDBOX_ENV, env);
  return fromInput || fromEnv;
}
