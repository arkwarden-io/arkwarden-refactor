// SPDX-License-Identifier: AGPL-3.0-only

/**
 * the code Cloud answers (403) when a token request asks for a write permission the run's event
 * does not entitle it to: a pull request, which anyone able to open one can trigger, may not
 * turn its `id-token: write` into a `contents: write` installation token.
 */
export const WRITE_PERMISSIONS_REFUSED_CODE = "write_permissions_not_allowed_for_event";
