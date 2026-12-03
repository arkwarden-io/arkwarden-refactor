/**
 * Internal entrypoint for the root app.
 * Re-exports shared types, values, and utilities needed by the Next.js app.
 */

export type {
  CreateProgressCommentTarget,
  ProgressComment,
  ProgressCommentType,
} from "@arkwarden-io/ci/progressComment";
export {
  createProgressComment,
  deleteProgressCommentApi,
  getProgressComment,
  updateProgressComment,
} from "@arkwarden-io/ci/progressComment";
export {
  isValidTimeString,
  parseTimeString,
  TIMEOUT_DISABLED,
} from "@arkwarden-io/core/time";
export type {
  AuthorPermission,
  ModelAlias,
  ModelProvider,
  Payload,
  PayloadEvent,
  ProviderConfig,
  PushPermission,
  ShellPermission,
  ToolPermission,
  WriteablePayload,
} from "#app/external";
export {
  arkwardenMcpName,
  DEFAULT_PROXY_MODEL,
  getAutoSelectHintModel,
  getModelEnvVars,
  getModelManagedCredentials,
  getModelProvider,
  getProviderDisplayName,
  modelAliases,
  parseModel,
  providers,
  resolveCliModel,
  resolveDisplayAlias,
  resolveModelSlug,
  resolveOpenRouterModel,
} from "#app/external";
export type { Mode } from "#app/modes";
export { modes } from "#app/modes";
export type { CodexAuthBody } from "#app/utils/agent/codexOAuth";
export {
  decodeJwtExpMs,
  OAuthInvalidGrantError,
  parseCodexAuthBody,
  refreshCodexAuthBody,
  stringifyCodexAuthBody,
} from "#app/utils/agent/codexOAuth";
export {
  MAX_LEARNINGS_LENGTH,
  truncateAtLineBoundary,
} from "#app/utils/cloud/learningsTruncate";
export type { BuildArkwardenFooterParams } from "#app/utils/github/buildArkwardenFooter";
export {
  ARKWARDEN_DIVIDER,
  buildArkwardenFooter,
  stripExistingFooter,
} from "#app/utils/github/buildArkwardenFooter";
export type { ResourceUsage, UsageSummary } from "#app/utils/github/github";
export {
  isLeapingIntoActionCommentBody,
  LEAPING_INTO_ACTION_PREFIX,
} from "#app/utils/github/leapingComment";
