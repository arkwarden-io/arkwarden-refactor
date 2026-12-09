import * as core from "@actions/core";
import {
  normalizeEnv as normalizeEnvShared,
  sanitizeSecret as sanitizeSecretShared,
} from "@arkwarden/core/normalizeEnv";
import { readRawEnv, setEnvVar } from "#app/utils/processEnv";
import { registerSecret } from "#app/utils/redact";

/** GitHub Actions log masking — the sink `core.setSecret` owns. */
const maskSecret = (value: string): void => {
  core.setSecret(value);
};

/**
 * Trim surrounding whitespace from a sensitive value and register it as a
 * GitHub Actions log mask. Returns the trimmed value, or `null` when the input
 * was whitespace-only — callers must leave `process.env` untouched in that case
 * so a misconfigured value surfaces as a clear "missing key" downstream rather than
 * silently mutating to the empty string.
 */
export function sanitizeSecret(key: string, value: string): string | null {
  return sanitizeSecretShared(key, value, { maskSecret });
}

/**
 * Credential blobs the shared name patterns miss: a serialized service-account key whose
 * name ends in `_JSON` (`CODEX_AUTH_JSON` is matched, `VERTEX_SERVICE_ACCOUNT_JSON` is not).
 * Each is trimmed and masked like any other secret, and the fields that carry the key
 * itself are masked on their own as well, because a log line often holds just the PEM
 * (or its JSON-escaped form) and not the whole document.
 */
const CREDENTIAL_BLOB_ENV_NAMES = ["VERTEX_SERVICE_ACCOUNT_JSON"] as const;
const CREDENTIAL_BLOB_FIELDS = ["private_key", "private_key_id"] as const;

function maskCredentialBlobs(): void {
  for (const name of CREDENTIAL_BLOB_ENV_NAMES) {
    const value = readRawEnv(name);
    if (!value) continue;
    const trimmed = sanitizeSecret(name, value);
    if (trimmed === null) continue;
    setEnvVar(name, trimmed);
    const secrets = [trimmed];
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        for (const field of CREDENTIAL_BLOB_FIELDS) {
          const secret = (parsed as Record<string, unknown>)[field];
          if (typeof secret === "string" && secret.trim() !== "") secrets.push(secret.trim());
        }
      }
    } catch {
      // not JSON: the whole value is masked above, which is all there is to do
    }
    for (const secret of secrets) {
      maskSecret(secret);
      // `core.setSecret` masks the Actions sink only; stderr and local sinks go by this
      registerSecret(secret);
    }
  }
}

/**
 * Normalize environment variables to uppercase, then trim and mask sensitive
 * values so accidental trailing whitespace doesn't defeat log masking.
 */
export function normalizeEnv(): void {
  normalizeEnvShared({ maskSecret });
  maskCredentialBlobs();
}
