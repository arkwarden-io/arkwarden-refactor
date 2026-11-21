import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { VERTEX_MODEL_ID_ENV } from "@infraweaver-io/models/catalog";
import { PRODUCT_SLUG } from "#app/brand";
import { matchesRouteSentinel } from "#app/utils/agent/routeSentinel";
import { hasEnvVar } from "#app/utils/env";
import { actionEnv, readRawEnv, runnerEnv, setEnvVar, unsetEnvVar } from "#app/utils/processEnv";

export const VERTEX_SERVICE_ACCOUNT_JSON_ENV = "VERTEX_SERVICE_ACCOUNT_JSON";
const GOOGLE_APPLICATION_CREDENTIALS_ENV = "GOOGLE_APPLICATION_CREDENTIALS";
export const GOOGLE_CLOUD_PROJECT_ENV = "GOOGLE_CLOUD_PROJECT";
export const VERTEX_LOCATION_ENV = "VERTEX_LOCATION";

export type VertexCredentials = {
  credentialsPath: string;
  secretDir: string;
};

/** Is `model` the resolved id for the Vertex route? See {@link matchesRouteSentinel}
 *  for why an env sentinel is the only available discriminant. */
function isVertexRoute(model: string | undefined): boolean {
  return matchesRouteSentinel(VERTEX_MODEL_ID_ENV, model);
}

export function readProjectIdFromVertexServiceAccountJson(): string | undefined {
  const blob = readRawEnv(VERTEX_SERVICE_ACCOUNT_JSON_ENV);
  if (!blob) return undefined;

  try {
    const parsed: unknown = JSON.parse(blob);
    if (!parsed || typeof parsed !== "object" || !("project_id" in parsed)) {
      return undefined;
    }
    const projectId = parsed.project_id;
    return typeof projectId === "string" && projectId.length > 0 ? projectId : undefined;
  } catch {
    return undefined;
  }
}

function createSecretDir(): string {
  const base = actionEnv.INFRAWEAVER_SECRET_HOME || runnerEnv.HOME || homedir();
  const secretDir = join(base, `.${PRODUCT_SLUG}`, "secrets", randomUUID());
  mkdirSync(secretDir, { recursive: true, mode: 0o700 });
  return secretDir;
}

export function materializeVertexCredentials(params: {
  model: string | undefined;
}): VertexCredentials | undefined {
  if (!isVertexRoute(params.model)) return undefined;

  const blob = readRawEnv(VERTEX_SERVICE_ACCOUNT_JSON_ENV);
  if (!blob) return undefined;

  const secretDir = createSecretDir();
  const credentialsPath = join(secretDir, "vertex-sa.json");
  writeFileSync(credentialsPath, blob, { mode: 0o600 });
  setEnvVar(GOOGLE_APPLICATION_CREDENTIALS_ENV, credentialsPath);

  const projectId = readProjectIdFromVertexServiceAccountJson();
  if (projectId && !hasEnvVar(GOOGLE_CLOUD_PROJECT_ENV)) {
    setEnvVar(GOOGLE_CLOUD_PROJECT_ENV, projectId);
  }

  return { credentialsPath, secretDir };
}

export function cleanupVertexCredentials(credentials: VertexCredentials | undefined): void {
  if (!credentials) return;
  rmSync(credentials.secretDir, { recursive: true, force: true });
  unsetEnvVar(GOOGLE_APPLICATION_CREDENTIALS_ENV);
}

export function applyClaudeVertexEnv(env: Record<string, string | undefined>): void {
  env.CLAUDE_CODE_USE_VERTEX = "1";
  env.ANTHROPIC_VERTEX_PROJECT_ID ??= env[GOOGLE_CLOUD_PROJECT_ENV];
  env.CLOUD_ML_REGION ??= env[VERTEX_LOCATION_ENV];
}

export function resolveVertexOpenCodeModel(model: string | undefined): string | undefined {
  return isVertexRoute(model) && model ? `google-vertex/${model}` : undefined;
}
