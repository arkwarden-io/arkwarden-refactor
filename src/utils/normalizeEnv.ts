import * as core from "@actions/core";
import {
  normalizeEnv as normalizeEnvShared,
  sanitizeSecret as sanitizeSecretShared,
} from "@infraweaver-io/core/normalizeEnv";

/** GitHub Actions log masking — the sink `core.setSecret` owns. */
const maskSecret = (value: string): void => {
  core.setSecret(value);
};

/**
 * Trim surrounding whitespace from a sensitive value and register it as a
 * GitHub Actions log mask. Returns the trimmed value, or `null` when the input
 * was whitespace-only — callers must leave `process.env` untouched in that case
 * so a misconfigured value surfaces as a clear "missing key" downstream rather
 * than silently mutating to the empty string.
 */
export function sanitizeSecret(key: string, value: string): string | null {
  return sanitizeSecretShared(key, value, { maskSecret });
}

/**
 * Normalize environment variables to uppercase, then trim and mask sensitive
 * values so accidental trailing whitespace doesn't defeat log masking.
 */
export function normalizeEnv(): void {
  normalizeEnvShared({ maskSecret });
}
