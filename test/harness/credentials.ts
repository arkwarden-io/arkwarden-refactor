/**
 * O4 — keys-free, asserted rather than assumed.
 *
 * "No cloud credentials required" is the product's floor claim: the static
 * equivalence proof and the fixture oracles must reach their verdicts without
 * any provider access. Today that is TRUE and nothing checks it, which is a
 * different thing — a property that happens to hold is one nobody notices
 * breaking.
 *
 * There is also a reproducibility bug hiding in the same place. `planTree` and
 * `crossCheck` hand terraform `{...process.env}`, so a developer with real AWS
 * credentials exported runs the oracles with a materially different environment
 * from CI, which has none. `-refresh=false` keeps the plan off the network for
 * the resources these fixtures declare, but "the oracle passed on my machine"
 * and "the oracle passed in CI" stop being the same statement — and the version
 * that matters is the one with no credentials, because that is the claim.
 *
 * So the harness strips them, and takes the DEFINITION of "a cloud credential"
 * from the product rather than restating it. `collectCloudCredentials` is the
 * function the plan tool uses to decide what to forward to terraform; reusing
 * it means a credential namespace added there is stripped here automatically,
 * where a second hand-maintained list would quietly drift out of date.
 */

import { collectCloudCredentials } from "#app/mcp/terraform/tools/plan";

/** the cloud-credential variable names currently present in this process. */
export function cloudCredentialNames(): string[] {
  return Object.keys(collectCloudCredentials()).sort();
}

/**
 * A copy of `env` with every cloud credential removed.
 *
 * The fixtures carry fake credentials in their own `provider` blocks
 * (`access_key`/`secret_key` plus the `skip_*` flags), so terraform has
 * everything it needs; what it must not have is anything real.
 */
export function withoutCloudCredentials(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const name of cloudCredentialNames()) delete out[name];
  return out;
}

/** Names from `env` that the product would treat as cloud credentials — the
 *  assertion form: an oracle's child environment must yield an empty list. */
export function cloudCredentialsIn(env: NodeJS.ProcessEnv): string[] {
  const known = new Set(cloudCredentialNames());
  return Object.keys(env)
    .filter((k) => known.has(k))
    .sort();
}
