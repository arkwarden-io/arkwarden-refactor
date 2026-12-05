import { afterEach, describe, expect, it, vi } from "vitest";
import { warning } from "#app/utils/github/ghaCore";

describe("warning", () => {
  afterEach(() => vi.restoreAllMocks());

  it("escapes a message so it cannot carry a second workflow command", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    warning("denied 100%\r\n::add-mask::value\n::stop-commands::x");
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      "::warning::denied 100%25%0D%0A::add-mask::value%0A::stop-commands::x",
    );
  });
});
