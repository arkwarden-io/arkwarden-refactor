import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Tool } from "fastmcp";
import { wrapSchemaWith } from "#app/mcp/geminiSanitizer";

// arktype emits `{"type":"object"}` with no `properties` key for a parameterless tool
// (`type({})`). Strict OpenAI-compatible endpoints reject a function whose object schema
// has no `properties`, so every tool's root schema gets an explicit (possibly empty) one.
// Only the root is touched: it is what the endpoints validate, and a nested open object
// keeps its meaning.

/** Add `properties: {}` to a root object schema that has none. Anything else passes through. */
export function ensureObjectProperties(schema: unknown): unknown {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return schema;
  const root = schema as Record<string, unknown>;
  if (root.type !== "object" || root.properties !== undefined) return schema;
  return { ...root, properties: {} };
}

export function withObjectProperties<T extends Tool<any, any>>(tool: T): T {
  if (!tool.parameters) return tool;
  return {
    ...tool,
    parameters: wrapSchemaWith(tool.parameters as StandardSchemaV1<any>, ensureObjectProperties),
  } as T;
}
