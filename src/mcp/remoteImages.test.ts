import { describe, expect, it } from "vitest";
import { defangRemoteImages } from "#app/mcp/remoteImages";

describe("defangRemoteImages", () => {
  it.each([
    "![a](https://example.test/p.png?d=marker)",
    "![a](//example.test/p.png)",
    "![a](<https://example.test/p.png>)",
    "![a][ref]\n\n[ref]: https://example.test/p.png",
    "![a]\n\n[a]: https://example.test/p.png",
    "![a [b] c](https://example.test/p.png)",
    "[![a](https://example.test/p.png)](https://github.com)",
    "\\\\![a](https://example.test/p.png)",
    "![a](https://github.com@example.test/p.png)",
    "![a](https://github.com.example.test/p.png)",
  ])("leaves no image to load in %j", (text) => {
    expect(defangRemoteImages(text)).toMatch(/(?<!\\)(?:\\\\)*\\!\[/);
  });

  it.each([
    '<img src="https://example.test/p.png">',
    "<IMG SRC=https://example.test/p.png>",
    '<img alt=">" src="https://example.test/p.png">',
    '<img src="https://github.com/a.png" srcset="https://example.test/p.png 2x">',
    '<source srcset="https://example.test/p.png">',
    '<video poster="https://example.test/p.png">',
    '<img src="&#104;ttps://example.test/p.png">',
    '<img\nsrc="https://example.test/p.png"',
  ])("shows the tag %j as text", (tag) => {
    expect(defangRemoteImages(tag)).toMatch(/^&lt;/);
  });

  it.each([
    "![shot](https://github.com/user-attachments/assets/1)",
    '![shot](https://raw.githubusercontent.com/o/r/main/a.png "title")',
    "![logo](https://arkwarden.io/logo.png)",
    '<img src="https://arkwarden.io/logo.png" width="20" />',
    "a [link](https://example.test) and `!var.enabled`",
  ])("keeps %j", (text) => {
    expect(defangRemoteImages(text)).toBe(text);
  });

  it("changes nothing the second time", () => {
    const once = defangRemoteImages('![a](https://example.test/p) <img src="//example.test">');
    expect(defangRemoteImages(once)).toBe(once);
  });
});
