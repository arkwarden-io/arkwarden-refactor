import { readRawEnv } from "#app/utils/processEnv";

/**
 * The agent job holds no cloud credential.
 *
 * Terraform runs only in the credentials job (`plan-bundle`); the agent job reads the
 * redacted plan it left and judges nothing with a role of its own. A cloud credential in
 * this job's environment would be one a steered agent could use (a shell, a provider, a
 * module) and would undo that split, so a run that finds one stops before it starts.
 *
 * WHAT COUNTS. A variable that, by itself or with what a step left on disk, lets a cloud
 * SDK or provider authenticate: keys, session tokens, a role or profile to assume, the
 * path of a web-identity or service-account file, and the request credentials the Azure
 * provider exchanges for a token. Unset and blank values do not count (a secret that is
 * not defined reaches the job as an empty string).
 *
 * WHAT DOES NOT. Settings that name no identity (`AWS_REGION`, `ARM_TENANT_ID`,
 * `ARM_SUBSCRIPTION_ID`, `GOOGLE_CLOUD_PROJECT`); the model provider's own credentials
 * (`AWS_BEARER_TOKEN_BEDROCK`, `AZURE_OPENAI_*`, `VERTEX_SERVICE_ACCOUNT_JSON`, the
 * Anthropic and other API keys: a Bedrock run uses the bearer token, not access keys); and
 * the GitHub Actions OIDC request pair (`ACTIONS_ID_TOKEN_REQUEST_*`) with `GITHUB_TOKEN`,
 * which the engine itself uses to mint its GitHub App token and which carry no cloud
 * identity until a step exchanges them (that exchange leaves one of the variables above).
 * A login that leaves only files in the home directory (`az login`) is not visible from
 * the environment and is covered by the shell's credential sealing instead. So is a
 * self-hosted runner whose instance role is reached through the metadata service: that sets no
 * variable at all, so this guard cannot see it. Such a runner must not run the agent job.
 */
export const CLOUD_CREDENTIAL_ENV: readonly string[] = [
  // AWS
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_PROFILE",
  "AWS_ROLE_ARN",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_CONFIG_FILE",
  // the container/task role endpoint and the token that authorises a call to it
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
  // Azure: the azurerm provider (ARM_*) and the Azure SDKs (AZURE_*)
  "ARM_CLIENT_ID",
  "ARM_CLIENT_SECRET",
  "ARM_CLIENT_CERTIFICATE",
  "ARM_CLIENT_CERTIFICATE_PATH",
  "ARM_USE_OIDC",
  "ARM_OIDC_TOKEN",
  "ARM_OIDC_TOKEN_FILE_PATH",
  "ARM_OIDC_REQUEST_TOKEN",
  "ARM_OIDC_REQUEST_URL",
  "ARM_ACCESS_KEY",
  "ARM_SAS_TOKEN",
  "AZURE_CLIENT_ID",
  "AZURE_CLIENT_SECRET",
  "AZURE_FEDERATED_TOKEN_FILE",
  "AZURE_CLIENT_CERTIFICATE_PATH",
  // the managed-identity endpoints a hosted runner (App Service, Functions, Arc) sets
  "IDENTITY_ENDPOINT",
  "IDENTITY_HEADER",
  "MSI_ENDPOINT",
  "MSI_SECRET",
  // Google
  "GOOGLE_CREDENTIALS",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_OAUTH_ACCESS_TOKEN",
  "GOOGLE_GHA_CREDS_PATH",
  "GOOGLE_CLOUD_KEYFILE_JSON",
  "GCLOUD_KEYFILE_JSON",
  "CLOUDSDK_AUTH_ACCESS_TOKEN",
  "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
];

/** The names (never the values) of the cloud credentials set in this process's environment. */
export function cloudCredentialsInEnv(): string[] {
  return CLOUD_CREDENTIAL_ENV.filter((name) => (readRawEnv(name) ?? "").trim() !== "");
}

/** Stop the run when the agent job carries a cloud credential; the message names no value. */
export function assertNoCloudCredentials(): void {
  const found = cloudCredentialsInEnv();
  if (found.length === 0) return;
  throw new Error(
    `This job holds cloud credentials (${found.join(", ")}). The agent job must hold none: ` +
      "terraform runs only in a separate credentials job. Remove the cloud login step (and any " +
      "cloud secret in this job's env) and split the workflow: a plan job with the cloud role " +
      "runs `arkwarden-refactor plan-bundle --trust-tree` (after `plan-preflight`), this job " +
      "receives the bundle through ARKWARDEN_PLAN_BUNDLE_PATH and ARKWARDEN_PLAN_BUNDLE_SHA256, " +
      "and a no-credentials job runs `arkwarden-refactor plan-verdict`. A Bedrock model " +
      "authenticates with AWS_BEARER_TOKEN_BEDROCK, not access keys.",
  );
}
