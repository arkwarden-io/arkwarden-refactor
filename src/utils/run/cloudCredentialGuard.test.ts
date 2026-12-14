import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertNoCloudCredentials,
  CLOUD_CREDENTIAL_ENV,
  cloudCredentialsInEnv,
} from "#app/utils/run/cloudCredentialGuard";

describe("cloud credentials in the agent job's environment", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    for (const name of CLOUD_CREDENTIAL_ENV) delete process.env[name];
  });
  afterEach(() => {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  });

  it("finds nothing in an ordinary job", () => {
    expect(cloudCredentialsInEnv()).toEqual([]);
    expect(() => assertNoCloudCredentials()).not.toThrow();
  });

  it.each([
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_PROFILE",
    "AWS_ROLE_ARN",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_SHARED_CREDENTIALS_FILE",
    "AWS_CONFIG_FILE",
    "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
    "ARM_CLIENT_ID",
    "ARM_CLIENT_SECRET",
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
    "IDENTITY_ENDPOINT",
    "IDENTITY_HEADER",
    "MSI_ENDPOINT",
    "MSI_SECRET",
    "GOOGLE_CREDENTIALS",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_OAUTH_ACCESS_TOKEN",
    "GOOGLE_GHA_CREDS_PATH",
    "GOOGLE_CLOUD_KEYFILE_JSON",
    "GCLOUD_KEYFILE_JSON",
    "CLOUDSDK_AUTH_ACCESS_TOKEN",
    "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
  ])("refuses %s", (name) => {
    process.env[name] = "x";
    expect(cloudCredentialsInEnv()).toEqual([name]);
    expect(() => assertNoCloudCredentials()).toThrow(name);
  });

  it("names every credential it found, never a value", () => {
    process.env.AWS_ACCESS_KEY_ID = "AKIAEXAMPLEEXAMPLE00";
    process.env.AWS_SECRET_ACCESS_KEY = "super-secret-value";
    process.env.GOOGLE_CREDENTIALS = "{...}";
    let message = "";
    try {
      assertNoCloudCredentials();
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("AWS_ACCESS_KEY_ID");
    expect(message).toContain("AWS_SECRET_ACCESS_KEY");
    expect(message).toContain("GOOGLE_CREDENTIALS");
    expect(message).not.toContain("AKIAEXAMPLEEXAMPLE00");
    expect(message).not.toContain("super-secret-value");
  });

  it("points at the split workflow", () => {
    process.env.AWS_ROLE_ARN = "arn:aws:iam::1:role/x";
    expect(() => assertNoCloudCredentials()).toThrow(/plan-bundle/);
    expect(() => assertNoCloudCredentials()).toThrow(/plan-verdict/);
  });

  it("ignores an empty or blank value: a secret that is not set reaches the job as an empty string", () => {
    process.env.AWS_ACCESS_KEY_ID = "";
    process.env.ARM_CLIENT_ID = "   ";
    expect(cloudCredentialsInEnv()).toEqual([]);
  });

  it("leaves what the engine itself needs, and settings that are not credentials", () => {
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = "https://token.example/";
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "t";
    process.env.GITHUB_TOKEN = "t";
    process.env.AWS_REGION = "eu-west-2";
    process.env.AWS_DEFAULT_REGION = "eu-west-2";
    process.env.ARM_TENANT_ID = "tenant";
    process.env.ARM_SUBSCRIPTION_ID = "sub";
    process.env.GOOGLE_CLOUD_PROJECT = "p";
    process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-bearer";
    process.env.AZURE_OPENAI_API_KEY = "k";
    process.env.VERTEX_SERVICE_ACCOUNT_JSON = "{}";
    process.env.ANTHROPIC_API_KEY = "k";
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "k";
    expect(cloudCredentialsInEnv()).toEqual([]);
  });
});
