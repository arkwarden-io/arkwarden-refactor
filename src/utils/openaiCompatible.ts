import { OPENAI_COMPATIBLE_MODEL_ID_ENV } from "#app/models";

/** endpoint base URL for the `openai-compatible/byok` route (e.g. an Ollama, vLLM,
 *  TGI, HuggingFace Inference Endpoint, or Azure OpenAI base URL). */
export const OPENAI_COMPATIBLE_BASE_URL_ENV = "OPENAI_COMPATIBLE_BASE_URL";

/** API key for the endpoint. Optional — keyless self-hosted servers (a local
 *  Ollama) omit it and the adapter is handed a placeholder instead. */
export const OPENAI_COMPATIBLE_API_KEY_ENV = "OPENAI_COMPATIBLE_API_KEY";

/** opencode provider name for the injected custom endpoint. */
export const OPENAI_COMPATIBLE_PROVIDER = "openai-compatible";

function readEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value && value.length > 0 ? value : undefined;
}

/**
 * Is `model` the resolved id for the `openai-compatible/byok` route? Detected by
 * the env sentinel — after `resolveModel`, a routing slug becomes its raw backing
 * id (here `OPENAI_COMPATIBLE_MODEL_ID`), so this is how the harness re-identifies
 * the route downstream (same pattern as `isVertexRoute` / the Bedrock sentinel).
 * A HuggingFace model id can itself contain a `/`, so callers must NOT rely on the
 * slash heuristic that distinguishes raw Bedrock/Vertex ids — use this instead.
 */
export function isOpenAiCompatibleRoute(model: string | undefined): boolean {
  const id = readEnv(OPENAI_COMPATIBLE_MODEL_ID_ENV);
  return model !== undefined && id !== undefined && id === model;
}

/** When the route is active, the opencode model string is `openai-compatible/<id>`. */
export function resolveOpenAiCompatibleOpenCodeModel(model: string | undefined): string | undefined {
  return isOpenAiCompatibleRoute(model) && model ? `${OPENAI_COMPATIBLE_PROVIDER}/${model}` : undefined;
}

/**
 * The opencode `provider` block that registers the user's OpenAI-compatible
 * endpoint via the AI SDK's `@ai-sdk/openai-compatible` adapter. Returns undefined
 * unless both the model id and base URL are set. `apiKey` falls back to a non-empty
 * placeholder so keyless self-hosted endpoints still satisfy the adapter.
 */
export function openAiCompatibleProviderBlock(): Record<string, unknown> | undefined {
  const id = readEnv(OPENAI_COMPATIBLE_MODEL_ID_ENV);
  const baseURL = readEnv(OPENAI_COMPATIBLE_BASE_URL_ENV);
  if (!id || !baseURL) return undefined;
  const apiKey = readEnv(OPENAI_COMPATIBLE_API_KEY_ENV) ?? "sk-no-key-required";
  return {
    [OPENAI_COMPATIBLE_PROVIDER]: {
      npm: "@ai-sdk/openai-compatible",
      name: "OpenAI-compatible endpoint",
      options: { baseURL, apiKey },
      models: { [id]: { name: id } },
    },
  };
}
