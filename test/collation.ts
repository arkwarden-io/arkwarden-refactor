import { vi } from "vitest";

/**
 * Make `localeCompare` called without a locale collate as `locale` does, as it would on a
 * machine whose default locale is that one. A call that names its locale is left alone.
 * Returns the function that restores it.
 */
export function collateAs(locale: string): () => void {
  const original = String.prototype.localeCompare;
  const spy = vi.spyOn(String.prototype, "localeCompare").mockImplementation(function (
    this: string,
    that: string,
    locales?: Intl.LocalesArgument,
    options?: Intl.CollatorOptions,
  ) {
    return original.call(this, that, locales ?? locale, options);
  });
  return () => spy.mockRestore();
}
