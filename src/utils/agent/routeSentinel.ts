import { readEnv } from "@infraweaver-io/core/env";

/**
 * Does `model` match the env sentinel in `envVar`?
 *
 * THE convention behind every non-native model route. `resolveModel` turns a
 * routing slug into its raw backing id and exports that id to an env var
 * (`BEDROCK_MODEL_ID`, `VERTEX_MODEL_ID`, `OPENAI_COMPATIBLE_MODEL_ID`); a
 * harness downstream re-identifies which route it is on by asking whether the
 * model it was handed IS that id. There is no other discriminant available —
 * the raw ids are provider-shaped strings with no reliable prefix, and a
 * HuggingFace id can itself contain a `/`, so the slash heuristic that
 * distinguishes Bedrock from Vertex ids cannot be relied on.
 *
 * It was written FIVE times before this module existed — `isVertexRoute`,
 * `isOpenAiCompatibleRoute`, and three inline copies across the two agent
 * harnesses, one of which documented the repetition ("same pattern as
 * `isVertexRoute` / the Bedrock sentinel") rather than removing it. They had
 * already drifted: the two named helpers disagreed on what an EMPTY sentinel
 * means, because `readEnv` collapses a blank value to `undefined` while a bare
 * `process.env[x]?.trim()` yields `""`, which is not `undefined` and therefore
 * compared equal to an empty model id. That mismatch activates a route whose
 * credentials and endpoint were never configured. One implementation, with
 * `readEnv` semantics, so a blank sentinel is an absent sentinel everywhere.
 *
 * Pure apart from the env read; `model` is compared untrimmed on purpose — it
 * is produced by the resolver, not typed into YAML, and trimming it here would
 * hide a resolver that emitted padding.
 */
export function matchesRouteSentinel(envVar: string, model: string | undefined): boolean {
  if (model === undefined) return false;
  const sentinel = readEnv(envVar);
  return sentinel !== undefined && sentinel === model;
}
