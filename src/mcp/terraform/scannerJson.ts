import { type Type, type } from "arktype";

/**
 * Parse + shape-validate JSON from an external subprocess (terraform, tflint,
 * trivy, checkov, infracost, reviewer findings). MCP tool inputs are already
 * arktype-validated at the tool boundary; this applies the same rigor to the
 * other untrusted boundary — scanner stdout — so a version bump that changes a
 * tool's output shape fails that scanner loudly (callers degrade to `skipped`
 * / empty) instead of feeding silently-wrong fields into concerns.
 *
 * Throws on invalid JSON (exactly like the bare `JSON.parse` it replaces) and
 * on a shape mismatch, with the offending paths in the message.
 */
export function parseScannerJson<t>(schema: Type<t>, stdout: string, tool: string): t {
  const out = schema(JSON.parse(stdout || "{}"));
  if (out instanceof type.errors) {
    throw new Error(`${tool} output shape mismatch: ${out.summary}`);
  }
  // the schemas here are morph-free, so the validated output IS the schema's t;
  // TS just can't relate arktype's distilled call-result back to the generic.
  return out as t;
}
