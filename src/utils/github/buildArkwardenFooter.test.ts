import { describe, expect, it } from "vitest";
import { buildArkwardenFooter } from "#app/utils/github/buildArkwardenFooter";

describe("buildArkwardenFooter — fallbackFrom annotation", () => {
  it("renders the provider display name when fallbackFrom is set", () => {
    const footer = buildArkwardenFooter({
      model: "opencode/big-pickle",
      fallbackFrom: "anthropic/claude-opus",
    });
    expect(footer).toContain(
      "Using `Big Pickle` (free) (credentials for Anthropic not configured)",
    );
  });

  it("works for OpenAI's display name too", () => {
    const footer = buildArkwardenFooter({
      model: "opencode/big-pickle",
      fallbackFrom: "openai/gpt",
    });
    expect(footer).toContain("(credentials for OpenAI not configured)");
  });

  it("falls back to the raw provider key when the slug provider is unknown to the catalog", () => {
    const footer = buildArkwardenFooter({
      model: "opencode/big-pickle",
      fallbackFrom: "some-unknown/model",
    });
    expect(footer).toContain("(credentials for some-unknown not configured)");
  });

  it("omits the annotation when fallbackFrom is not set", () => {
    const footer = buildArkwardenFooter({
      model: "anthropic/claude-opus",
    });
    expect(footer).toContain("Using `Claude Opus`");
    expect(footer).not.toContain("not configured");
  });

  it("localizes the model prefix while keeping the model name verbatim", () => {
    const footer = buildArkwardenFooter({
      model: "anthropic/claude-opus",
      language: "de",
    });
    expect(footer).toContain("Verwendet `Claude Opus`");
    expect(footer).not.toContain("Using `Claude Opus`");
  });

  it("keeps the English prefix for the default language", () => {
    expect(
      buildArkwardenFooter({
        model: "anthropic/claude-opus",
        language: "en",
      }),
    ).toContain("Using `Claude Opus`");
  });
});

describe("buildArkwardenFooter — attribution", () => {
  it("links the product name to its site, with nothing in the address that tracks the reader", () => {
    expect(buildArkwardenFooter({ triggeredBy: true })).toContain(
      "<sup>[via ArkWarden](https://arkwarden.io)</sup>",
    );
  });
});
