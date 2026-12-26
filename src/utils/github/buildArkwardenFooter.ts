import {
  getModelProvider,
  modelAliases,
  providers,
  resolveDisplayAlias,
} from "@arkwarden/models/catalog";
import { PRIMARY_DOMAIN, PRODUCT_NAME } from "#app/brand";
import { scaffoldingStrings } from "#app/i18n/scaffolding";
import type { UserFacingLanguage } from "#app/utils/config/payload";

export const ARKWARDEN_DIVIDER = "<!-- ARKWARDEN_DIVIDER_DO_NOT_REMOVE_PLZ -->";

export interface BuildArkwardenFooterParams {
  /** add the "via ArkWarden" link to the product site */
  triggeredBy?: boolean;
  /** arbitrary custom parts (e.g., action links) */
  customParts?: string[] | undefined;
  /** model slug from payload (e.g., "anthropic/claude-opus"). shown in footer as "Using `Model Name`" */
  model?: string | undefined;
  /**
   * When the action engaged the BYOK fallback, this is the slug the user
   * had configured (e.g. "anthropic/claude-opus") — the footer renders
   * `Using <free model> (credentials for <configured> not configured)`
   * so the substitution is visible in PR comments + reviews.
   */
  fallbackFrom?: string | undefined;
  /** user-facing language for the fixed "Using" verb (default English); the
   * model name + product attribution stay verbatim regardless. */
  language?: UserFacingLanguage | undefined;
}

/** Provider display name (e.g. "Anthropic") for the slug, or the raw provider segment as a fallback. */
function providerDisplayName(slug: string): string {
  try {
    const key = getModelProvider(slug);
    const meta = providers[key as keyof typeof providers];
    return meta?.displayName ?? key;
  } catch {
    // raw IDs without a `/` (Bedrock model IDs) — never reach this function
    // in practice because the BYOK fallback skips Bedrock, but defensively
    // return the slug itself rather than throw if it ever does.
    return slug;
  }
}

function formatModelLabel(params: { model: string; fallbackFrom?: string | undefined }): string {
  const alias =
    resolveDisplayAlias(params.model) ??
    // reverse-lookup: when the caller passes an effective model (proxy or
    // resolved target like "openrouter/anthropic/claude-opus-4.7") instead of
    // a stored alias slug, find the alias whose resolve target matches so we
    // still render a friendly display name.
    modelAliases.find((a) => a.resolve === params.model);
  const displayName = alias?.displayName ?? params.model;
  const base = alias?.isFree ? `\`${displayName}\` (free)` : `\`${displayName}\``;
  if (!params.fallbackFrom) return base;
  return `${base} (credentials for ${providerDisplayName(params.fallbackFrom)} not configured)`;
}

/**
 * build an arkwarden footer with configurable parts
 * order: action links (customParts) > model > attribution
 */
export function buildArkwardenFooter(params: BuildArkwardenFooterParams): string {
  const parts: string[] = [];

  if (params.customParts) {
    parts.push(...params.customParts);
  }

  if (params.triggeredBy) {
    parts.push(`[via ${PRODUCT_NAME}](https://${PRIMARY_DOMAIN})`);
  }

  if (params.model) {
    const using = scaffoldingStrings(params.language).using;
    parts.push(
      `${using} ${formatModelLabel({ model: params.model, fallbackFrom: params.fallbackFrom })}`,
    );
  }

  return `\n\n${ARKWARDEN_DIVIDER}\n<sup>${parts.join(" ｜ ")}</sup>`;
}

/**
 * strip any existing arkwarden footer from a comment body
 */
export function stripExistingFooter(body: string): string {
  const dividerIndex = body.indexOf(ARKWARDEN_DIVIDER);
  if (dividerIndex === -1) {
    return body;
  }
  return body.substring(0, dividerIndex).trimEnd();
}
