/**
 * Facade for the Terraform MCP toolchain. The implementation lives in the
 * per-concern modules under `./terraform/`; this file re-exports every symbol so
 * existing importers (`#app/mcp/terraform`) keep resolving unchanged.
 *
 *   types     — Concern + shared types/helpers (ids, paths, roots, severity)
 *   scanners  — fmt / validate / tflint / trivy / checkov + provider/arg schema
 *   decisions — grouping, autonomy, confidence, refusal, prevention, co-location
 *   cost      — infracost breakdown / delta / escalation
 *   currency  — registry version currency (provider + module upgrade intel)
 *   registry  — published-module lookup/search (public + private registries)
 *   findings  — reviewer findings + SARIF ingest/emit
 *   plan      — plan parsing + destroy/blast/stability/aggregation
 *   tools     — the MCP Tool factories + their *Params schemas
 *   verification — the five-status taxonomy (fail / not-code-verifiable / …)
 *   evidence  — the backend-free compliance evidence bundle + emitter
 *   signing   — detached Ed25519 signing for the compliance artefacts
 *   vex       — the CycloneDX 1.7 VEX emitter
 *   nativeRules  — the native rule pack's registry (ids, bands, honesty pairs)
 *   writeOnly    — secret-persisted-to-state + its FP suppression
 *   governance   — action triggers + dynamic destroy protection
 *   tfquery      — *.tfquery.hcl discovery inventory (never remediation input)
 *   hcl          — the shared, tolerant HCL block scanner every rule reads through
 */

export * from "#app/mcp/terraform/cost";
export * from "#app/mcp/terraform/currency";
export * from "#app/mcp/terraform/decisions";
export * from "#app/mcp/terraform/evidence";
export * from "#app/mcp/terraform/findings";
export * from "#app/mcp/terraform/governance";
export * from "#app/mcp/terraform/hcl";
export * from "#app/mcp/terraform/moduleDocs";
export * from "#app/mcp/terraform/nativeRules";
export * from "#app/mcp/terraform/nativeScan";
export * from "#app/mcp/terraform/normalization";
export * from "#app/mcp/terraform/oscal";
export * from "#app/mcp/terraform/paths";
export * from "#app/mcp/terraform/plan";
export * from "#app/mcp/terraform/policyAuthor";
export * from "#app/mcp/terraform/refactor/addresses";
export * from "#app/mcp/terraform/refactor/attribution";
export * from "#app/mcp/terraform/refactor/equivalence";
export * from "#app/mcp/terraform/refactor/movedBlocks";
export * from "#app/mcp/terraform/refactor/provenance";
export * from "#app/mcp/terraform/refactor/resources";
export * from "#app/mcp/terraform/refactor/workspace";
export * from "#app/mcp/terraform/registry";
export * from "#app/mcp/terraform/risk";
export * from "#app/mcp/terraform/scanners";
export * from "#app/mcp/terraform/signing";
export * from "#app/mcp/terraform/subprocess";
export * from "#app/mcp/terraform/tfquery";
export * from "#app/mcp/terraform/tools";
export * from "#app/mcp/terraform/types";
export * from "#app/mcp/terraform/verification";
export * from "#app/mcp/terraform/vex";
export * from "#app/mcp/terraform/writeOnly";
