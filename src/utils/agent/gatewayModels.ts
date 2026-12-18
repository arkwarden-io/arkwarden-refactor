// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Models that exist only on the managed route. ArkWarden's managed proxy takes the
 * Anthropic Messages API and forwards to Vercel AI Gateway, which also serves these
 * OpenAI and Google models. They are not in the BYOK catalog: with a provider key of
 * your own, these ids behave exactly as any other unknown slug. The Cloud's token mint
 * decides which plan may use them; the client only sends the model and stays on the
 * managed route (Claude Code harness, full id).
 */
export const GATEWAY_ONLY_MODELS: ReadonlySet<string> = new Set([
  "openai/gpt-6.3-astra",
  "openai/gpt-6.2-sol",
  "openai/gpt-6.1-terra",
  "google/gemini-4-carbon",
  "google/gemini-4-argon",
  "google/gemini-4-hydrogen",
  "google/gemini-4-neon",
  "google/gemini-4-neon-fast",
]);

export function isGatewayModelId(model: string | undefined): boolean {
  return model !== undefined && GATEWAY_ONLY_MODELS.has(model);
}
