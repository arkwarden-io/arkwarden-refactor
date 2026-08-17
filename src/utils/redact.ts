/**
 * Secret redaction for every log sink.
 *
 * Registering Infraweaver's own minted-token prefix is an import-time side effect
 * on purpose: this module is imported by `#app/utils/log`, which every sink call
 * goes through, so the prefix is always registered before the first line is
 * redacted. Do NOT add `"sideEffects": false` to package.json — esbuild would drop
 * this call and `iwvr_` tokens would print in cleartext on stderr and local sinks.
 */
import { registerTokenPrefix } from "@infraweaver-io/core/redact";
import { TOKEN_PREFIX } from "#app/brand";

registerTokenPrefix(TOKEN_PREFIX);

export {
  _resetRegisteredSecrets,
  redactSecrets,
  registerSecret,
} from "@infraweaver-io/core/redact";
