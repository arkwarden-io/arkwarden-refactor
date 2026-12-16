// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { escapeRegExp } from "#app/utils/escapeRegExp";

describe("escapeRegExp", () => {
  it("escapes the dot of a resource address", () => {
    expect(escapeRegExp("aws_s3_bucket.data")).toBe("aws_s3_bucket\\.data");
  });

  it("escapes backslashes before they can start an escape of their own", () => {
    const text = String.raw`a\.b`;
    expect(new RegExp(`^${escapeRegExp(text)}$`).test(text)).toBe(true);
    expect(new RegExp(`^${escapeRegExp(text)}$`).test("a.b")).toBe(false);
  });

  it("matches every metacharacter literally", () => {
    const text = String.raw`.*+?^${"$"}{}()|[]\-`;
    expect(new RegExp(`^${escapeRegExp(text)}$`).test(text)).toBe(true);
  });
});
