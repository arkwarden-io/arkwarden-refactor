import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DOC_LINKS, DOCS_URL } from "#app/brand";

/**
 * Docs deep-link contract — the ENGINE side.
 *
 * `contracts/doc-links.json` pins the anchors this engine prints into CI logs and
 * PR comments when a setup is broken — a missing model key, an unroutable
 * Bedrock/Vertex model, an absent `permissions:` block. On the Cloud side those
 * are ordinary `id` attributes on headings, which a docs restructure would happily
 * rename.
 *
 * The reader of one of these links is BY DEFINITION already stuck, so a 404 fails
 * them at the worst possible moment. That is not hypothetical: the links pointed
 * at standalone pages that were never written, and every one of them 404'd until
 * 2026-08-13.
 *
 * The Cloud already pinned this from its side by restating the list inside its own
 * test. This is the reciprocal half — before it, an engine-side edit to `DOC_LINKS`
 * failed nothing in this repo.
 *
 * Both repos carry their own copy and each side's test reads its own, so the guard
 * is real in an isolated CI run. See `contracts/README.md`.
 */

const CONTRACT_PATH = fileURLToPath(new URL("../contracts/doc-links.json", import.meta.url));

// The Cloud UI's copy, only when it's checked out as a sibling (local dev).
const SIBLING_CONTRACT = fileURLToPath(
  new URL("../../infraweaver-ui/contracts/doc-links.json", import.meta.url),
);

type DocLinksContract = {
  version: number;
  links: { key: string; page: string; anchor: string; purpose: string }[];
  legacy_redirects: Record<string, string>;
};

const contract = JSON.parse(readFileSync(CONTRACT_PATH, "utf-8")) as DocLinksContract;

describe("docs deep-link contract — engine side", () => {
  it("reads a contract with links (an empty fixture would pass everything)", () => {
    expect(contract.version).toBe(1);
    expect(contract.links.length).toBeGreaterThanOrEqual(5);
  });

  for (const { key, page, anchor } of contract.links) {
    it(`DOC_LINKS.${key} points at /docs/${page}#${anchor}`, () => {
      expect(
        (DOC_LINKS as Record<string, string>)[key],
        `DOC_LINKS.${key} drifted from contracts/doc-links.json — the Cloud's heading id and ` +
          "this URL must move together, or a stuck user lands on a 404.",
      ).toBe(`${DOCS_URL}/${page}#${anchor}`);
    });
  }

  it("carries no DOC_LINKS key the contract does not pin", () => {
    // A new deep link added here without a matching anchor on the Cloud side is
    // exactly the failure this contract exists to prevent, so an unpinned key is
    // a failure rather than a silent omission.
    const pinned = new Set(contract.links.map((l) => l.key));
    for (const key of Object.keys(DOC_LINKS)) {
      expect(
        pinned.has(key),
        `DOC_LINKS.${key} is not in contracts/doc-links.json — add it to both copies and ` +
          "confirm the anchor exists on the Cloud docs page.",
      ).toBe(true);
    }
  });

  it("every pinned link is a docs URL under the product domain", () => {
    for (const { key } of contract.links) {
      expect((DOC_LINKS as Record<string, string>)[key]).toContain(`${DOCS_URL}/`);
    }
  });

  it("every legacy redirect resolves to a currently-pinned anchor", () => {
    // A redirect kept pointing at an anchor no longer in `links` still 404s at the
    // end of the hop, which is the same failure with an extra step in front of it.
    const live = new Set(contract.links.map((l) => `/docs/${l.page}#${l.anchor}`));
    for (const [from, to] of Object.entries(contract.legacy_redirects)) {
      if (from.startsWith("$")) continue;
      expect(live.has(to), `legacy redirect ${from} → ${to} lands on an unpinned anchor`).toBe(
        true,
      );
    }
  });
});

// The fixture is committed in BOTH repos so each side's contract test is a real gate
// in its own isolated CI (see contracts/README.md). Two copies can diverge, so when
// the Cloud UI is checked out as a sibling — local dev, the only place these anchors
// are actually edited — assert the copies are byte-identical. Skips in isolated CI,
// with the marker below so a skipped run isn't mistaken for a passing guarantee.
const siblingPresent = existsSync(SIBLING_CONTRACT);
const norm = (s: string) => s.replaceAll("\r\n", "\n").trimEnd();

describe.skipIf(!siblingPresent)("cross-repo contract copies", () => {
  it("this repo's contract is byte-identical to the Cloud UI's copy", () => {
    expect(
      norm(readFileSync(SIBLING_CONTRACT, "utf8")),
      "contracts/doc-links.json differs between infraweaver-action and infraweaver-ui — " +
        "update both copies in the same change.",
    ).toBe(norm(readFileSync(CONTRACT_PATH, "utf8")));
  });
});

describe("cross-repo contract drift guard", () => {
  it(
    siblingPresent
      ? "ran against the sibling infraweaver-ui checkout"
      : "skipped (no ../infraweaver-ui sibling)",
    () => {
      expect(typeof siblingPresent).toBe("boolean");
    },
  );
});
