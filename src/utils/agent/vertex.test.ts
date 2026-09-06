import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VERTEX_MODEL_ID_ENV } from "@infraweaver-io/models/catalog";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyClaudeVertexEnv,
  cleanupVertexCredentials,
  GOOGLE_CLOUD_PROJECT_ENV,
  materializeVertexCredentials,
  readProjectIdFromVertexServiceAccountJson,
  resolveVertexOpenCodeModel,
  VERTEX_LOCATION_ENV,
  VERTEX_SERVICE_ACCOUNT_JSON_ENV,
} from "#app/utils/agent/vertex";

/**
 * The Vertex credential plumbing: a service-account JSON arrives as an env var
 * and has to become a 0600 file under a 0700 directory, referenced by
 * GOOGLE_APPLICATION_CREDENTIALS, for exactly the duration of the run. Every
 * function here handles a credential and none had a test: the file mode, the
 * cleanup, and the "not on the Vertex route → touch nothing" gate are each a
 * way a key ends up on disk it should not be on.
 */
const ENV = [
  VERTEX_MODEL_ID_ENV,
  VERTEX_SERVICE_ACCOUNT_JSON_ENV,
  GOOGLE_CLOUD_PROJECT_ENV,
  "GOOGLE_APPLICATION_CREDENTIALS",
  "INFRAWEAVER_SECRET_HOME",
] as const;
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  home = mkdtempSync(join(tmpdir(), "infraweaver-vertex-"));
  process.env.INFRAWEAVER_SECRET_HOME = home;
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(home, { recursive: true, force: true });
});

const SA = JSON.stringify({
  type: "service_account",
  project_id: "proj-123",
  private_key: "-----BEGIN",
});

describe("readProjectIdFromVertexServiceAccountJson", () => {
  it("reads project_id from the blob", () => {
    process.env[VERTEX_SERVICE_ACCOUNT_JSON_ENV] = SA;
    expect(readProjectIdFromVertexServiceAccountJson()).toBe("proj-123");
  });

  it("is undefined when the blob is absent, not JSON, not an object, or has no usable project_id", () => {
    expect(readProjectIdFromVertexServiceAccountJson()).toBeUndefined();
    for (const blob of ["{not json", "42", "null", '{"project_id":""}', '{"project_id":7}', "{}"]) {
      process.env[VERTEX_SERVICE_ACCOUNT_JSON_ENV] = blob;
      expect(readProjectIdFromVertexServiceAccountJson(), blob).toBeUndefined();
    }
  });
});

describe("materializeVertexCredentials", () => {
  it("does NOTHING when the model is not the Vertex route, even with a blob present", () => {
    process.env[VERTEX_SERVICE_ACCOUNT_JSON_ENV] = SA;
    process.env[VERTEX_MODEL_ID_ENV] = "gemini-2.5-pro";
    expect(materializeVertexCredentials({ model: "claude-opus-5" })).toBeUndefined();
    expect(materializeVertexCredentials({ model: undefined })).toBeUndefined();
    expect(process.env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
    expect(existsSync(join(home, ".infraweaver"))).toBe(false);
  });

  it("does nothing on the Vertex route without a blob", () => {
    process.env[VERTEX_MODEL_ID_ENV] = "gemini-2.5-pro";
    expect(materializeVertexCredentials({ model: "gemini-2.5-pro" })).toBeUndefined();
  });

  it("treats a BLANK sentinel as no route at all", () => {
    process.env[VERTEX_SERVICE_ACCOUNT_JSON_ENV] = SA;
    process.env[VERTEX_MODEL_ID_ENV] = "   ";
    expect(materializeVertexCredentials({ model: "" })).toBeUndefined();
  });

  it("writes the blob to a 0600 file in a fresh 0700 secret dir and points GOOGLE_APPLICATION_CREDENTIALS at it", () => {
    process.env[VERTEX_SERVICE_ACCOUNT_JSON_ENV] = SA;
    process.env[VERTEX_MODEL_ID_ENV] = "gemini-2.5-pro";
    const creds = materializeVertexCredentials({ model: "gemini-2.5-pro" });
    expect(creds).toBeDefined();
    expect(creds!.credentialsPath).toBe(join(creds!.secretDir, "vertex-sa.json"));
    expect(creds!.secretDir.startsWith(join(home, ".infraweaver", "secrets"))).toBe(true);
    expect(readFileSync(creds!.credentialsPath, "utf8")).toBe(SA);
    expect(process.env.GOOGLE_APPLICATION_CREDENTIALS).toBe(creds!.credentialsPath);
    if (process.platform !== "win32") {
      expect(statSync(creds!.credentialsPath).mode & 0o777).toBe(0o600);
      expect(statSync(creds!.secretDir).mode & 0o777).toBe(0o700);
    }
  });

  it("derives GOOGLE_CLOUD_PROJECT from the blob, but never overrides one the workflow set", () => {
    process.env[VERTEX_SERVICE_ACCOUNT_JSON_ENV] = SA;
    process.env[VERTEX_MODEL_ID_ENV] = "gemini-2.5-pro";
    materializeVertexCredentials({ model: "gemini-2.5-pro" });
    expect(process.env[GOOGLE_CLOUD_PROJECT_ENV]).toBe("proj-123");

    process.env[GOOGLE_CLOUD_PROJECT_ENV] = "explicit-proj";
    materializeVertexCredentials({ model: "gemini-2.5-pro" });
    expect(process.env[GOOGLE_CLOUD_PROJECT_ENV]).toBe("explicit-proj");
  });

  it("uses a distinct secret dir per materialisation", () => {
    process.env[VERTEX_SERVICE_ACCOUNT_JSON_ENV] = SA;
    process.env[VERTEX_MODEL_ID_ENV] = "gemini-2.5-pro";
    const a = materializeVertexCredentials({ model: "gemini-2.5-pro" })!;
    const b = materializeVertexCredentials({ model: "gemini-2.5-pro" })!;
    expect(a.secretDir).not.toBe(b.secretDir);
  });
});

describe("cleanupVertexCredentials", () => {
  it("removes the secret dir and unsets GOOGLE_APPLICATION_CREDENTIALS", () => {
    process.env[VERTEX_SERVICE_ACCOUNT_JSON_ENV] = SA;
    process.env[VERTEX_MODEL_ID_ENV] = "gemini-2.5-pro";
    const creds = materializeVertexCredentials({ model: "gemini-2.5-pro" })!;
    cleanupVertexCredentials(creds);
    expect(existsSync(creds.secretDir)).toBe(false);
    expect(process.env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
  });

  it("is a no-op for undefined, and tolerant of an already-removed dir", () => {
    expect(() => cleanupVertexCredentials(undefined)).not.toThrow();
    expect(() =>
      cleanupVertexCredentials({
        secretDir: join(home, "gone"),
        credentialsPath: join(home, "gone", "x"),
      }),
    ).not.toThrow();
  });
});

describe("applyClaudeVertexEnv", () => {
  it("switches Claude Code to Vertex and fills project/region from the Google vars only when unset", () => {
    const env: Record<string, string | undefined> = {
      [GOOGLE_CLOUD_PROJECT_ENV]: "proj-123",
      [VERTEX_LOCATION_ENV]: "europe-west2",
    };
    applyClaudeVertexEnv(env);
    expect(env.CLAUDE_CODE_USE_VERTEX).toBe("1");
    expect(env.ANTHROPIC_VERTEX_PROJECT_ID).toBe("proj-123");
    expect(env.CLOUD_ML_REGION).toBe("europe-west2");

    const explicit: Record<string, string | undefined> = {
      ANTHROPIC_VERTEX_PROJECT_ID: "other",
      CLOUD_ML_REGION: "us-east5",
      [GOOGLE_CLOUD_PROJECT_ENV]: "proj-123",
    };
    applyClaudeVertexEnv(explicit);
    expect(explicit.ANTHROPIC_VERTEX_PROJECT_ID).toBe("other");
    expect(explicit.CLOUD_ML_REGION).toBe("us-east5");
  });
});

describe("resolveVertexOpenCodeModel", () => {
  it("prefixes the id with google-vertex/ only on the Vertex route", () => {
    process.env[VERTEX_MODEL_ID_ENV] = "gemini-2.5-pro";
    expect(resolveVertexOpenCodeModel("gemini-2.5-pro")).toBe("google-vertex/gemini-2.5-pro");
    expect(resolveVertexOpenCodeModel("claude-opus-5")).toBeUndefined();
    expect(resolveVertexOpenCodeModel(undefined)).toBeUndefined();
  });
});
