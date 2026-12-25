// SPDX-License-Identifier: AGPL-3.0-only

/**
 * the code Cloud answers (403) when a token request asks for a write permission the run's event
 * does not entitle it to: a pull request, which anyone able to open one can trigger, may not
 * turn its `id-token: write` into a `contents: write` installation token.
 */
export const WRITE_PERMISSIONS_REFUSED_CODE = "write_permissions_not_allowed_for_event";

/**
 * the same refusal for a run that asks for `contents: write` on a branch other than the
 * repository's default branch.
 */
export const WRITE_PERMISSIONS_REF_REFUSED_CODE = "write_permissions_not_allowed_for_ref";

/** the same refusal for a repository whose "Allow write tokens" switch is off in Cloud (its default). */
export const WRITE_TOKENS_NOT_ENABLED_CODE = "write_tokens_not_enabled";

/** any of these refusals: by design, so neither a retry nor a narrower request changes the answer. */
export function isWriteRefusal(message: string): boolean {
  return (
    message.startsWith(WRITE_PERMISSIONS_REFUSED_CODE) ||
    message.startsWith(WRITE_PERMISSIONS_REF_REFUSED_CODE) ||
    message.startsWith(WRITE_TOKENS_NOT_ENABLED_CODE)
  );
}
