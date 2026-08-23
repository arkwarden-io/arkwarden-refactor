import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  canEmbedControlText,
  FRAMEWORKS,
  type FrameworkDef,
  frameworkById,
} from "#app/mcp/frameworks";

/**
 * Framework registry contract — the ENGINE side.
 *
 * `contracts/frameworks.json` pins the registry metadata this module shares with
 * the Cloud pack (infraweaver-ui `src/features/crosswalk/pack.ts`). Before this
 * fixture the seam was pinned from ONE side only: the Cloud test restated the
 * engine's revision strings in a hardcoded map, so an engine-side edit failed
 * nothing in this repo and the drift only surfaced if someone happened to run the
 * Cloud suite.
 *
 * `revision` is the field that matters most. It is the auditor-facing provenance
 * string naming the instrument revision a mapping was authored against, so two
 * sides stating different values is a compliance defect rather than a cosmetic
 * one — and it has drifted before (the engine carried the subset it emits while
 * the pack carried the authored scope).
 *
 * `reviewed` is deliberately NOT pinned: the two layers are re-reviewed
 * independently and legitimately carry different dates.
 *
 * Both repos carry their own copy and each side's test reads its own, so the guard
 * is real in an isolated CI run. See `contracts/README.md`.
 */

const CONTRACT_PATH = fileURLToPath(new URL("../../contracts/frameworks.json", import.meta.url));

// The Cloud UI's copy, only when it's checked out as a sibling (local dev).
const SIBLING_CONTRACT = fileURLToPath(
  new URL("../../../infraweaver-ui/contracts/frameworks.json", import.meta.url),
);

/** The fields both sides carry. `reviewed` is absent by design — see above. */
type SharedFramework = Pick<
  FrameworkDef,
  "id" | "name" | "authority" | "jurisdiction" | "revision" | "licence" | "tier" | "hubAnchored"
>;

type FrameworksContract = {
  version: number;
  enums: { licence: string[]; tier: string[] };
  frameworks: SharedFramework[];
  engine_only: { ids: string[] };
};

const contract = JSON.parse(readFileSync(CONTRACT_PATH, "utf-8")) as FrameworksContract;

const SHARED_FIELDS = [
  "id",
  "name",
  "authority",
  "jurisdiction",
  "revision",
  "licence",
  "tier",
  "hubAnchored",
] as const;

describe("framework registry contract — engine side", () => {
  it("reads a contract with frameworks (an empty fixture would pass everything)", () => {
    expect(contract.version).toBe(1);
    expect(contract.frameworks.length).toBeGreaterThanOrEqual(9);
  });

  for (const expected of contract.frameworks) {
    describe(expected.id, () => {
      const actual = frameworkById(expected.id);

      it("is present in the engine registry", () => {
        expect(
          actual,
          `contracts/frameworks.json lists ${expected.id} but FRAMEWORKS does not carry it`,
        ).toBeDefined();
      });

      for (const field of SHARED_FIELDS) {
        it(`${field} matches the contract`, () => {
          expect(
            actual?.[field],
            `${expected.id}.${field} drifted from contracts/frameworks.json — reconcile the ` +
              "engine registry, the Cloud pack and both copies of the contract in one change.",
          ).toEqual(expected[field]);
        });
      }
    });
  }

  it("every shared framework is accounted for — no engine entry silently outside the contract", () => {
    const pinned = new Set(contract.frameworks.map((f) => f.id));
    const engineOnly = new Set(contract.engine_only.ids);
    for (const framework of FRAMEWORKS) {
      expect(
        pinned.has(framework.id) || engineOnly.has(framework.id),
        `${framework.id} is in FRAMEWORKS but in neither "frameworks" nor "engine_only" in ` +
          "contracts/frameworks.json — add it to whichever is true, so its absence from the " +
          "Cloud pack is a recorded decision.",
      ).toBe(true);
    }
  });

  it("the engine_only ids really are in the engine registry", () => {
    // Guards the list from rotting into a set of names that no longer exist,
    // which would let a genuinely-shared framework hide behind a stale entry.
    for (const id of contract.engine_only.ids) {
      expect(
        frameworkById(id),
        `engine_only lists ${id}, which FRAMEWORKS does not carry`,
      ).toBeDefined();
    }
  });

  it("registry ids are unique — they are the Cloud pack join key", () => {
    const ids = FRAMEWORKS.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("every licence and tier in use is one the contract's enums carry", () => {
    const licences = new Set(contract.enums.licence);
    const tiers = new Set(contract.enums.tier);
    for (const framework of FRAMEWORKS) {
      expect(licences.has(framework.licence), `unknown licence on ${framework.id}`).toBe(true);
      expect(tiers.has(framework.tier), `unknown tier on ${framework.id}`).toBe(true);
    }
  });

  it("only the free-to-reproduce licences may embed framework text", () => {
    // The licence field is what makes the free-only constraint machine-enforced,
    // so the classification and the predicate reading it must not drift apart.
    for (const licence of contract.enums.licence) {
      expect(canEmbedControlText(licence as FrameworkDef["licence"])).toBe(licence !== "ids-only");
    }
  });
});

// The fixture is committed in BOTH repos so each side's contract test is a real gate
// in its own isolated CI (see contracts/README.md). Two copies can diverge, so when
// the Cloud UI is checked out as a sibling — local dev, the only place this registry
// is actually edited — assert the copies are byte-identical. Skips in isolated CI,
// with the marker below so a skipped run isn't mistaken for a passing guarantee.
const siblingPresent = existsSync(SIBLING_CONTRACT);
const norm = (s: string) => s.replaceAll("\r\n", "\n").trimEnd();

describe.skipIf(!siblingPresent)("cross-repo contract copies", () => {
  it("this repo's contract is byte-identical to the Cloud UI's copy", () => {
    expect(
      norm(readFileSync(SIBLING_CONTRACT, "utf8")),
      "contracts/frameworks.json differs between infraweaver-action and infraweaver-ui — " +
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
